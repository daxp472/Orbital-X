use super::types::{
    file_uri_to_path, normalize_rel_path, path_to_file_uri, LspDiagnosticItem,
    LspDiagnosticsEvent, LspLanguage, LspRange,
};
use crate::isolation::{EnvironmentScrubber, PlatformJobSandbox, SandboxResourceLimits};
use crate::mcp::transport_stdio::resolve_command_for_platform;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, RwLock};
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin};
use tokio::sync::{oneshot, Mutex};

pub fn encode_lsp_message(json_body: &str) -> Vec<u8> {
    let bytes = json_body.as_bytes();
    let header = format!("Content-Length: {}\r\n\r\n", bytes.len());
    let mut frame = Vec::with_capacity(header.len() + bytes.len());
    frame.extend_from_slice(header.as_bytes());
    frame.extend_from_slice(bytes);
    frame
}

pub fn try_decode_lsp_frame(buf: &mut Vec<u8>) -> Result<Option<Value>, String> {
    let header_end = buf
        .windows(4)
        .position(|w| w == b"\r\n\r\n");
    let Some(hdr_idx) = header_end else {
        return Ok(None);
    };

    let header_str = std::str::from_utf8(&buf[..hdr_idx])
        .map_err(|e| format!("Invalid UTF-8 in LSP header: {}", e))?;

    let mut content_length: Option<usize> = None;
    for line in header_str.split("\r\n") {
        let lower = line.to_ascii_lowercase();
        if let Some(rest) = lower.strip_prefix("content-length:") {
            content_length = rest.trim().parse::<usize>().ok();
        }
    }

    let len = content_length.ok_or_else(|| "Missing Content-Length header in LSP frame".to_string())?;
    let body_start = hdr_idx + 4;
    let total_len = body_start + len;
    if buf.len() < total_len {
        return Ok(None);
    }

    let body_bytes = buf[body_start..total_len].to_vec();
    buf.drain(..total_len);

    let val: Value = serde_json::from_slice(&body_bytes)
        .map_err(|e| format!("Invalid JSON in LSP body: {}", e))?;
    Ok(Some(val))
}

pub struct LspClient {
    pub language: LspLanguage,
    stdin: Arc<Mutex<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>,
    next_id: AtomicU64,
    alive: Arc<AtomicBool>,
    _job_sandbox: Option<PlatformJobSandbox>,
}

impl LspClient {
    pub async fn spawn_and_initialize(
        language: LspLanguage,
        workspace_root: Option<PathBuf>,
        diagnostics_cache: Arc<RwLock<HashMap<String, Vec<LspDiagnosticItem>>>>,
        app_handle: Arc<RwLock<Option<AppHandle>>>,
    ) -> Result<Arc<Self>, String> {
        let (raw_cmd, args) = language.server_command();
        let mut resolved_cmd = resolve_command_for_platform(raw_cmd);
        let mut extra_args: Vec<&str> = args.to_vec();

        // Opt-in Rust Intelligence: only when enabled and the binary resolves right now.
        if language.server_family() == LspLanguage::Rust {
            if let Some(exe) = super::ridx::active_executable() {
                resolved_cmd = exe.to_string_lossy().to_string();
                extra_args = vec!["lsp"];
            }
        }

        // For Node/React TS/JS, also check workspace-local node_modules/.bin and npx.cmd fallback
        if matches!(language.server_family(), LspLanguage::TypeScript | LspLanguage::JavaScript) {
            let bin_name = if cfg!(windows) {
                "typescript-language-server.cmd"
            } else {
                "typescript-language-server"
            };
            let local_bin = workspace_root
                .as_ref()
                .map(|r| r.join("node_modules").join(".bin").join(bin_name));
            if let Some(ref lb) = local_bin {
                if lb.is_file() {
                    resolved_cmd = lb.to_string_lossy().to_string();
                }
            }
            // If still bare name (not found on PATH or local node_modules), try npx fallback
            if resolved_cmd == raw_cmd {
                let npx_resolved = resolve_command_for_platform("npx");
                let npx_exists = std::path::Path::new(&npx_resolved).is_file()
                    || std::env::var("PATH")
                        .ok()
                        .map(|p| std::env::split_paths(&p).any(|d| d.join(&npx_resolved).is_file()))
                        .unwrap_or(false);
                if npx_exists {
                    resolved_cmd = npx_resolved;
                    extra_args = vec!["--no-install", "typescript-language-server", "--stdio"];
                } else {
                    return Err("typescript-language-server not found. Install: npm i -g typescript-language-server typescript".to_string());
                }
            }
        }

        let mut cmd = tokio::process::Command::new(&resolved_cmd);
        cmd.args(&extra_args)
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped());

        if let Some(ref root) = workspace_root {
            cmd.current_dir(root);
        }

        let scrubber = EnvironmentScrubber::new();
        let clean_env = scrubber.sanitize_host_environment();
        cmd.env_clear().envs(clean_env);

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "{} is not installed or failed to start ({}): {}",
                language.server_name(),
                resolved_cmd,
                e
            )
        })?;

        let job_sandbox = PlatformJobSandbox::new(SandboxResourceLimits::default()).ok();
        #[cfg(windows)]
        if let Some(sb) = &job_sandbox {
            let _ = sb.assign_tokio_child(&child);
        }

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| format!("Failed to capture stdin for {}", language.server_name()))?;
        let mut stdout = child
            .stdout
            .take()
            .ok_or_else(|| format!("Failed to capture stdout for {}", language.server_name()))?;

        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));

        let pending_reader = pending.clone();
        let alive_reader = alive.clone();
        let ws_root_clone = workspace_root.clone();

        tokio::spawn(async move {
            let mut buffer: Vec<u8> = Vec::with_capacity(8192);
            let mut chunk = [0u8; 4096];
            loop {
                match stdout.read(&mut chunk).await {
                    Ok(0) => break,
                    Ok(n) => {
                        buffer.extend_from_slice(&chunk[..n]);
                        while let Ok(Some(msg)) = try_decode_lsp_frame(&mut buffer) {
                            if let Some(id) = msg.get("id").and_then(|v| v.as_u64()) {
                                let res = if let Some(err) = msg.get("error") {
                                    Err(err
                                        .get("message")
                                        .and_then(|m| m.as_str())
                                        .unwrap_or("LSP error")
                                        .to_string())
                                } else {
                                    Ok(msg.get("result").cloned().unwrap_or(Value::Null))
                                };
                                if let Some(tx) = pending_reader.lock().await.remove(&id) {
                                    let _ = tx.send(res);
                                }
                            } else if msg.get("method").and_then(|m| m.as_str())
                                == Some("textDocument/publishDiagnostics")
                            {
                                if let Some(params) = msg.get("params") {
                                    handle_publish_diagnostics(
                                        params,
                                        ws_root_clone.as_deref(),
                                        &diagnostics_cache,
                                        &app_handle,
                                    );
                                }
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
            alive_reader.store(false, Ordering::SeqCst);
            let mut map = pending_reader.lock().await;
            for (_, tx) in map.drain() {
                let _ = tx.send(Err("LSP server stdout closed".into()));
            }
        });

        let client = Arc::new(Self {
            language,
            stdin: Arc::new(Mutex::new(stdin)),
            child: Arc::new(Mutex::new(child)),
            pending,
            next_id: AtomicU64::new(1),
            alive,
            _job_sandbox: job_sandbox,
        });

        let root_uri = workspace_root
            .as_deref()
            .map(path_to_file_uri)
            .unwrap_or_else(|| "file:///".to_string());

        let init_params = serde_json::json!({
            "processId": std::process::id(),
            "rootUri": root_uri,
            "capabilities": {
                "textDocument": {
                    "synchronization": {
                        "didSave": true,
                        "dynamicRegistration": false
                    },
                    "publishDiagnostics": {
                        "relatedInformation": true
                    },
                    "completion": {
                        "completionItem": {
                            "snippetSupport": false,
                            "documentationFormat": ["markdown", "plaintext"]
                        }
                    },
                    "hover": {
                        "contentFormat": ["markdown", "plaintext"]
                    },
                    "definition": { "linkSupport": false },
                    "references": {}
                },
                "workspace": {
                    "workspaceFolders": true
                }
            }
        });

        client.request("initialize", init_params, 20).await?;
        client.notify("initialized", serde_json::json!({})).await?;

        Ok(client)
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let payload = serde_json::json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params
        });
        let raw = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        let frame = encode_lsp_message(&raw);
        let mut stdin = self.stdin.lock().await;
        stdin
            .write_all(&frame)
            .await
            .map_err(|e| format!("LSP write failed: {}", e))?;
        stdin.flush().await.map_err(|e| format!("LSP flush failed: {}", e))
    }

    pub async fn request(&self, method: &str, params: Value, timeout_secs: u64) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let payload = serde_json::json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        let raw = serde_json::to_string(&payload).map_err(|e| e.to_string())?;
        let frame = encode_lsp_message(&raw);

        {
            let mut stdin = self.stdin.lock().await;
            if let Err(e) = stdin.write_all(&frame).await {
                self.pending.lock().await.remove(&id);
                return Err(format!("LSP write failed: {}", e));
            }
            let _ = stdin.flush().await;
        }

        match tokio::time::timeout(std::time::Duration::from_secs(timeout_secs), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("LSP response channel dropped".into()),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!("LSP request '{}' timed out", method))
            }
        }
    }

    pub async fn shutdown(&self) {
        self.alive.store(false, Ordering::SeqCst);
        let _ = self.request("shutdown", Value::Null, 2).await;
        let _ = self.notify("exit", Value::Null).await;
        if let Ok(mut child) = self.child.try_lock() {
            let _ = child.kill().await;
        }
    }
}

fn handle_publish_diagnostics(
    params: &Value,
    workspace_root: Option<&Path>,
    cache: &Arc<RwLock<HashMap<String, Vec<LspDiagnosticItem>>>>,
    app_handle: &Arc<RwLock<Option<AppHandle>>>,
) {
    let Some(uri) = params.get("uri").and_then(|v| v.as_str()) else {
        return;
    };
    let raw_path = file_uri_to_path(uri);
    let rel_path = normalize_rel_path(workspace_root, &raw_path);

    let items: Vec<LspDiagnosticItem> = params
        .get("diagnostics")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|d| {
                    let range = d.get("range");
                    let start = range.and_then(|r| r.get("start"));
                    let end = range.and_then(|r| r.get("end"));
                    let sev_num = d.get("severity").and_then(|s| s.as_u64()).unwrap_or(1);
                    let severity = match sev_num {
                        1 => "error",
                        2 => "warning",
                        3 => "info",
                        _ => "hint",
                    }
                    .to_string();

                    LspDiagnosticItem {
                        uri: uri.to_string(),
                        path: rel_path.clone(),
                        range: LspRange {
                            start_line: start.and_then(|s| s.get("line")).and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                            start_char: start.and_then(|s| s.get("character")).and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                            end_line: end.and_then(|s| s.get("line")).and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                            end_char: end.and_then(|s| s.get("character")).and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                        },
                        severity,
                        code: d.get("code").map(|c| {
                            c.as_str()
                                .map(|s| s.to_string())
                                .unwrap_or_else(|| c.to_string())
                        }),
                        source: d.get("source").and_then(|s| s.as_str()).map(|s| s.to_string()),
                        message: d
                            .get("message")
                            .and_then(|m| m.as_str())
                            .unwrap_or("")
                            .to_string(),
                    }
                })
                .collect()
        })
        .unwrap_or_default();

    if let Ok(mut guard) = cache.write() {
        if items.is_empty() {
            guard.remove(&rel_path);
        } else {
            guard.insert(rel_path.clone(), items.clone());
        }
    }

    if let Ok(app_guard) = app_handle.read() {
        if let Some(ref app) = *app_guard {
            let _ = app.emit(
                "lsp-diagnostics",
                LspDiagnosticsEvent {
                    path: rel_path,
                    uri: uri.to_string(),
                    diagnostics: items,
                },
            );
        }
    }
}
