use super::types::{JsonRpcNotification, JsonRpcRequest, JsonRpcResponse, McpServerConfig};
use crate::isolation::{EnvironmentScrubber, PlatformJobSandbox};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex as AsyncMutex};

const MAX_STDERR_LOGS: usize = 200;

/// Resolves Windows `.cmd` / `.bat` shims (`npx.cmd`, `uvx.cmd`, `pnpm.cmd`, etc.)
/// so `tokio::process::Command` never fails with `os error 2` when launching
/// Node/Python MCP CLI servers on Windows.
pub fn resolve_command_for_platform(raw_cmd: &str) -> String {
    let trimmed = raw_cmd.trim();
    #[cfg(windows)]
    {
        let lower = trimmed.to_ascii_lowercase();
        let has_ext = lower.ends_with(".exe") || lower.ends_with(".cmd") || lower.ends_with(".bat") || lower.ends_with(".com");
        if !has_ext {
            // Check known shim-based CLI launchers or probe PATH for .cmd / .bat / .exe
            if let Ok(path_var) = std::env::var("PATH") {
                for dir in std::env::split_paths(&path_var) {
                    for ext in [".exe", ".cmd", ".bat"] {
                        let candidate = dir.join(format!("{}{}", trimmed, ext));
                        if candidate.is_file() {
                            return candidate.to_string_lossy().to_string();
                        }
                    }
                }
            }
            if matches!(lower.as_str(), "npx" | "npm" | "pnpm" | "yarn" | "uvx" | "bunx") {
                return format!("{}.cmd", trimmed);
            }
        }
    }
    trimmed.to_string()
}

pub struct StdioTransport {
    server_name: String,
    stdin: AsyncMutex<ChildStdin>,
    child: AsyncMutex<Child>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<JsonRpcResponse>>>>,
    logs: Arc<Mutex<VecDeque<String>>>,
    next_id: AtomicU64,
    alive: Arc<AtomicBool>,
    _job_sandbox: Option<PlatformJobSandbox>,
}

impl StdioTransport {
    pub async fn spawn(
        server_name: &str,
        config: &McpServerConfig,
        workspace_root: Option<&Path>,
    ) -> Result<Arc<Self>, String> {
        let raw_cmd = config
            .command
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("MCP server '{}' is missing 'command' for stdio transport", server_name))?;

        let resolved_cmd = resolve_command_for_platform(raw_cmd);
        let mut cmd = Command::new(&resolved_cmd);
        cmd.args(&config.args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        if let Some(ref cwd) = config.cwd {
            let p = PathBuf::from(cwd);
            if p.is_dir() {
                cmd.current_dir(p);
            }
        } else if let Some(root) = workspace_root {
            if root.is_dir() {
                cmd.current_dir(root);
            }
        }

        // Zero-Trust Environment Scrubbing:
        // Inherit ONLY safe OS/toolchain variables + explicit per-server `env` from mcp.json.
        let scrubber = EnvironmentScrubber::new();
        let mut clean_env = scrubber.sanitize_host_environment();
        for (k, v) in &config.env {
            clean_env.insert(k.clone(), v.clone());
        }
        cmd.env_clear().envs(clean_env);

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn MCP server '{}' ({}): {}", server_name, resolved_cmd, e))?;

        let job_sandbox = PlatformJobSandbox::new(
            crate::isolation::job_object::SandboxResourceLimits::default(),
        )
        .ok();
        #[cfg(windows)]
        if let Some(sb) = &job_sandbox {
            let _ = sb.assign_tokio_child(&child);
        }

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| format!("Failed to capture stdin for MCP server '{}'", server_name))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| format!("Failed to capture stdout for MCP server '{}'", server_name))?;
        let stderr = child.stderr.take();

        let pending: Arc<Mutex<HashMap<String, oneshot::Sender<JsonRpcResponse>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let logs: Arc<Mutex<VecDeque<String>>> = Arc::new(Mutex::new(VecDeque::with_capacity(MAX_STDERR_LOGS)));
        let alive = Arc::new(AtomicBool::new(true));

        // Background stdout JSON-RPC 2.0 line reader
        let pending_reader = pending.clone();
        let alive_reader = alive.clone();
        let logs_reader = logs.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                if let Ok(resp) = serde_json::from_str::<JsonRpcResponse>(trimmed) {
                    if let Some(id_val) = &resp.id {
                        let key = id_val.to_string();
                        if let Ok(mut map) = pending_reader.lock() {
                            if let Some(tx) = map.remove(&key) {
                                let _ = tx.send(resp);
                                continue;
                            }
                        }
                    }
                } else if let Ok(mut l) = logs_reader.lock() {
                    if l.len() >= MAX_STDERR_LOGS {
                        l.pop_front();
                    }
                    l.push_back(format!("[stdout] {}", trimmed));
                }
            }
            alive_reader.store(false, Ordering::SeqCst);
            if let Ok(mut map) = pending_reader.lock() {
                map.clear();
            }
        });

        // Background stderr logger
        if let Some(err_stream) = stderr {
            let logs_err = logs.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(err_stream).lines();
                while let Ok(Some(line)) = reader.next_line().await {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    if let Ok(mut l) = logs_err.lock() {
                        if l.len() >= MAX_STDERR_LOGS {
                            l.pop_front();
                        }
                        l.push_back(format!("[stderr] {}", trimmed));
                    }
                }
            });
        }

        Ok(Arc::new(Self {
            server_name: server_name.to_string(),
            stdin: AsyncMutex::new(stdin),
            child: AsyncMutex::new(child),
            pending,
            logs,
            next_id: AtomicU64::new(1),
            alive,
            _job_sandbox: job_sandbox,
        }))
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    pub fn recent_logs(&self) -> Vec<String> {
        self.logs
            .lock()
            .map(|l| l.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub async fn request(
        &self,
        method: &str,
        params: Option<serde_json::Value>,
        timeout_secs: u64,
    ) -> Result<serde_json::Value, String> {
        if !self.is_alive() {
            return Err(format!("MCP server '{}' stdio process is not running", self.server_name));
        }

        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let req = JsonRpcRequest::new(id, method, params);
        let key = req.id.to_string();
        let mut payload = serde_json::to_string(&req).map_err(|e| e.to_string())?;
        payload.push('\n');

        let (tx, rx) = oneshot::channel();
        {
            let mut map = self.pending.lock().map_err(|e| e.to_string())?;
            map.insert(key.clone(), tx);
        }

        {
            let mut stdin = self.stdin.lock().await;
            if let Err(e) = stdin.write_all(payload.as_bytes()).await {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&key);
                }
                self.alive.store(false, Ordering::SeqCst);
                return Err(format!("Failed writing to MCP server '{}': {}", self.server_name, e));
            }
            let _ = stdin.flush().await;
        }

        let resp = tokio::time::timeout(std::time::Duration::from_secs(timeout_secs), rx)
            .await
            .map_err(|_| {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&key);
                }
                format!("MCP request '{}' on '{}' timed out after {}s", method, self.server_name, timeout_secs)
            })?
            .map_err(|_| format!("MCP server '{}' closed connection before responding to '{}'", self.server_name, method))?;

        if let Some(err) = resp.error {
            return Err(format!("MCP error {} ({}): {}", err.code, method, err.message));
        }
        Ok(resp.result.unwrap_or(serde_json::Value::Null))
    }

    pub async fn notify(&self, method: &str, params: Option<serde_json::Value>) -> Result<(), String> {
        let notif = JsonRpcNotification::new(method, params);
        let mut payload = serde_json::to_string(&notif).map_err(|e| e.to_string())?;
        payload.push('\n');
        let mut stdin = self.stdin.lock().await;
        stdin
            .write_all(payload.as_bytes())
            .await
            .map_err(|e| format!("Failed sending notification '{}' to '{}': {}", method, self.server_name, e))?;
        let _ = stdin.flush().await;
        Ok(())
    }

    pub async fn shutdown(&self) {
        self.alive.store(false, Ordering::SeqCst);
        let mut child = self.child.lock().await;
        let _ = child.kill().await;
    }
}
