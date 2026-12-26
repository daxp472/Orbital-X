use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::Mutex as TokioMutex;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x08000000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommandResult {
    pub command: String,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u128,
    pub timed_out: bool,
    pub success: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InteractiveSessionInfo {
    pub id: String,
    pub name: String,
    pub shell: String,
    pub cwd: String,
    pub is_alive: bool,
}

pub struct ActiveSession {
    pub id: String,
    pub name: String,
    pub shell: String,
    pub cwd: String,
    pub stdin: Arc<TokioMutex<Option<ChildStdin>>>,
    pub output_buffer: Arc<TokioMutex<Vec<u8>>>,
    pub child: Arc<TokioMutex<Option<Child>>>,
    pub is_alive: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct InteractiveTerminalManager {
    sessions: TokioMutex<HashMap<String, ActiveSession>>,
}

impl InteractiveTerminalManager {
    pub fn new() -> Self {
        Self {
            sessions: TokioMutex::new(HashMap::new()),
        }
    }

    pub async fn create_session(
        &self,
        session_id_opt: Option<String>,
        name: Option<String>,
        cwd: Option<String>,
        shell_override: Option<String>,
    ) -> Result<InteractiveSessionInfo, String> {
        self.create_session_with_emitter(session_id_opt, name, cwd, shell_override, None).await
    }

    pub async fn create_session_with_emitter(
        &self,
        session_id_opt: Option<String>,
        name: Option<String>,
        cwd: Option<String>,
        shell_override: Option<String>,
        on_pty_data: Option<Arc<dyn Fn(&str, &str) + Send + Sync>>,
    ) -> Result<InteractiveSessionInfo, String> {
        let session_id = session_id_opt.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        #[cfg(target_os = "windows")]
        let default_shell_name = "cmd".to_string();
        #[cfg(not(target_os = "windows"))]
        let default_shell_name = "sh".to_string();
        let session_name = name.unwrap_or(default_shell_name);

        let effective_cwd = match cwd {
            Some(ref c) if !c.trim().is_empty() => c.clone(),
            _ => std::env::current_dir().unwrap_or_default().to_string_lossy().to_string(),
        };

        #[cfg(target_os = "windows")]
        let shell_cmd = shell_override.unwrap_or_else(|| "powershell.exe".to_string());
        #[cfg(not(target_os = "windows"))]
        let shell_cmd = shell_override.unwrap_or_else(|| "sh".to_string());

        let mut cmd = Command::new(&shell_cmd);
        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
            let lower_shell = shell_cmd.to_ascii_lowercase();
            if lower_shell.contains("powershell") || lower_shell.contains("pwsh") {
                cmd.args([
                    "-NoLogo",
                    "-NoProfile",
                    "-NoExit",
                    "-File",
                    "-",
                ]);
            } else if lower_shell.ends_with("cmd.exe") || lower_shell == "cmd" {
                cmd.args(["/Q", "/K", "chcp 65001 >nul"]);
            }
        }

        cmd.current_dir(&effective_cwd);
        cmd.stdin(Stdio::piped());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        let mut child = cmd
            .spawn()
            .map_err(|e| format!("Failed to spawn shell '{}': {}", shell_cmd, e))?;

        let stdin = child.stdin.take();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let output_buffer = Arc::new(TokioMutex::new(Vec::<u8>::new()));
        let is_alive = Arc::new(AtomicBool::new(true));

        if let Some(mut stream) = stdout {
            let buf = Arc::clone(&output_buffer);
            let alive = Arc::clone(&is_alive);
            let emit_opt = on_pty_data.clone();
            let sid = session_id.clone();
            tokio::spawn(async move {
                let mut temp = [0u8; 4096];
                while alive.load(Ordering::Relaxed) {
                    match stream.read(&mut temp).await {
                        Ok(n) if n > 0 => {
                            {
                                let mut lock = buf.lock().await;
                                lock.extend_from_slice(&temp[..n]);
                                if lock.len() > 128 * 1024 {
                                    let drain = lock.len() - 96 * 1024;
                                    lock.drain(..drain);
                                }
                            }
                            if let Some(ref emit_cb) = emit_opt {
                                let text = String::from_utf8_lossy(&temp[..n]).to_string();
                                emit_cb(&sid, &text);
                            }
                        }
                        _ => break,
                    }
                }
                alive.store(false, Ordering::Relaxed);
            });
        }

        if let Some(mut stream) = stderr {
            let buf = Arc::clone(&output_buffer);
            let alive = Arc::clone(&is_alive);
            let emit_opt = on_pty_data.clone();
            let sid = session_id.clone();
            tokio::spawn(async move {
                let mut temp = [0u8; 4096];
                while alive.load(Ordering::Relaxed) {
                    match stream.read(&mut temp).await {
                        Ok(n) if n > 0 => {
                            {
                                let mut lock = buf.lock().await;
                                lock.extend_from_slice(&temp[..n]);
                                if lock.len() > 128 * 1024 {
                                    let drain = lock.len() - 96 * 1024;
                                    lock.drain(..drain);
                                }
                            }
                            if let Some(ref emit_cb) = emit_opt {
                                let text = String::from_utf8_lossy(&temp[..n]).to_string();
                                emit_cb(&sid, &text);
                            }
                        }
                        _ => break,
                    }
                }
            });
        }

        let session = ActiveSession {
            id: session_id.clone(),
            name: session_name.clone(),
            shell: shell_cmd.clone(),
            cwd: effective_cwd.clone(),
            stdin: Arc::new(TokioMutex::new(stdin)),
            output_buffer,
            child: Arc::new(TokioMutex::new(Some(child))),
            is_alive,
        };

        let mut lock = self.sessions.lock().await;
        lock.insert(session_id.clone(), session);

        Ok(InteractiveSessionInfo {
            id: session_id,
            name: session_name,
            shell: shell_cmd,
            cwd: effective_cwd,
            is_alive: true,
        })
    }

    pub async fn write_input(&self, session_id: &str, input: &str) -> Result<(), String> {
        let lock = self.sessions.lock().await;
        let session = lock
            .get(session_id)
            .ok_or_else(|| format!("Session '{}' not found", session_id))?;

        let mut stdin_lock = session.stdin.lock().await;
        if let Some(stdin) = stdin_lock.as_mut() {
            #[cfg(target_os = "windows")]
            let payload: std::borrow::Cow<'_, str> = if input.ends_with('\n') && !input.ends_with("\r\n") {
                std::borrow::Cow::Owned(format!("{}\r\n", &input[..input.len() - 1]))
            } else {
                std::borrow::Cow::Borrowed(input)
            };
            #[cfg(not(target_os = "windows"))]
            let payload: std::borrow::Cow<'_, str> = std::borrow::Cow::Borrowed(input);

            stdin
                .write_all(payload.as_bytes())
                .await
                .map_err(|e| format!("Failed to write to terminal stdin: {}", e))?;
            stdin
                .flush()
                .await
                .map_err(|e| format!("Failed to flush terminal stdin: {}", e))?;
            Ok(())
        } else {
            Err("Terminal stdin is not open".into())
        }
    }

    pub async fn poll_output(&self, session_id: &str) -> Result<String, String> {
        let lock = self.sessions.lock().await;
        let session = lock
            .get(session_id)
            .ok_or_else(|| format!("Session '{}' not found", session_id))?;

        let mut buf_lock = session.output_buffer.lock().await;
        let bytes = std::mem::take(&mut *buf_lock);
        Ok(String::from_utf8_lossy(&bytes).to_string())
    }

    pub async fn close_session(&self, session_id: &str) -> Result<(), String> {
        let removed = {
            let mut lock = self.sessions.lock().await;
            lock.remove(session_id)
        };
        if let Some(session) = removed {
            session.is_alive.store(false, Ordering::SeqCst);
            // Drop stdin pipe first so shells blocked on stdin unstick immediately
            *session.stdin.lock().await = None;
            let mut child_lock = session.child.lock().await;
            if let Some(mut child) = child_lock.take() {
                Self::kill_child_tree(&mut child).await;
            }
        }
        Ok(())
    }

    async fn kill_child_tree(child: &mut Child) {
        #[cfg(target_os = "windows")]
        if let Some(pid) = child.id() {
            let mut tk = Command::new("taskkill");
            tk.creation_flags(CREATE_NO_WINDOW);
            tk.args(["/PID", &pid.to_string(), "/T", "/F"]);
            tk.stdin(Stdio::null());
            tk.stdout(Stdio::null());
            tk.stderr(Stdio::null());
            let _ = tokio::time::timeout(std::time::Duration::from_millis(800), tk.status()).await;
        }
        let _ = child.start_kill();
        let _ = tokio::time::timeout(std::time::Duration::from_millis(500), child.wait()).await;
    }

    /// Terminates all interactive terminal sessions for strict workspace isolation.
    pub async fn close_all_sessions(&self) -> Result<(), String> {
        let drained: Vec<ActiveSession> = {
            let mut lock = self.sessions.lock().await;
            lock.drain().map(|(_, s)| s).collect()
        };
        for session in drained {
            session.is_alive.store(false, Ordering::SeqCst);
            *session.stdin.lock().await = None;
            let mut child_lock = session.child.lock().await;
            if let Some(mut child) = child_lock.take() {
                Self::kill_child_tree(&mut child).await;
            }
        }
        Ok(())
    }

    pub async fn list_sessions(&self) -> Vec<InteractiveSessionInfo> {
        let lock = self.sessions.lock().await;
        lock.values()
            .map(|s| InteractiveSessionInfo {
                id: s.id.clone(),
                name: s.name.clone(),
                shell: s.shell.clone(),
                cwd: s.cwd.clone(),
                is_alive: s.is_alive.load(Ordering::Relaxed),
            })
            .collect()
    }
}

pub struct TerminalService;

impl TerminalService {
    /// Shared one-shot process execution with timeout. Callers prepare the
    /// Command; safety classification is the caller's responsibility.
    async fn execute_prepared(
        mut cmd: Command,
        display: &str,
        timeout_secs: u64,
    ) -> Result<CommandResult, String> {
        let start = Instant::now();
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::piped());

        let mut child = cmd.spawn().map_err(|e| format!("Failed to spawn process: {}", e))?;

        // Enterprise-grade isolation: bind child process to OS Job Object sandbox with resource caps
        let sandbox = crate::isolation::PlatformJobSandbox::new(crate::isolation::SandboxResourceLimits::default()).ok();
        if let Some(ref sb) = sandbox {
            let _ = sb.assign_tokio_child(&child);
        }

        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let timeout_duration = std::time::Duration::from_secs(timeout_secs);

        let execution = async {
            let mut out_str = String::new();
            let mut err_str = String::new();

            // Read both pipes concurrently to avoid the classic pipe-buffer
            // deadlock when a child writes heavily to stderr while stdout is open.
            let (out_res, err_res) = tokio::join!(
                async {
                    if let Some(mut stream) = stdout {
                        let mut buf = Vec::new();
                        let _ = stream.read_to_end(&mut buf).await;
                        Some(String::from_utf8_lossy(&buf).to_string())
                    } else {
                        None
                    }
                },
                async {
                    if let Some(mut stream) = stderr {
                        let mut buf = Vec::new();
                        let _ = stream.read_to_end(&mut buf).await;
                        Some(String::from_utf8_lossy(&buf).to_string())
                    } else {
                        None
                    }
                }
            );
            if let Some(o) = out_res {
                out_str = o;
            }
            if let Some(e) = err_res {
                err_str = e;
            }

            let status = child.wait().await;
            (status, out_str, err_str)
        };

        match tokio::time::timeout(timeout_duration, execution).await {
            Ok((status_res, stdout_text, stderr_text)) => {
                let duration_ms = start.elapsed().as_millis();
                let exit_code = match status_res {
                    Ok(s) => s.code(),
                    Err(_) => None,
                };
                let success = exit_code == Some(0);

                Ok(CommandResult {
                    command: display.to_string(),
                    exit_code,
                    stdout: stdout_text,
                    stderr: stderr_text,
                    duration_ms,
                    timed_out: false,
                    success,
                })
            }
            Err(_) => {
                let _ = child.kill().await;
                let duration_ms = start.elapsed().as_millis();

                Ok(CommandResult {
                    command: display.to_string(),
                    exit_code: None,
                    stdout: String::new(),
                    stderr: format!("Process timed out after {} seconds.", timeout_secs),
                    duration_ms,
                    timed_out: true,
                    success: false,
                })
            }
        }
    }

    /// Safe one-shot execution used by Agent tools (with policy inspection and timeouts)
    pub async fn run_command(
        command_str: &str,
        cwd: &str,
        timeout_secs: u64,
    ) -> Result<CommandResult, String> {
        // Safety check: block explicitly prohibited, elevated or system-destroying commands
        let classification = crate::policy::CommandClassifier::classify(command_str);
        if let crate::policy::CommandClassification::Prohibited(reason) = classification {
            return Err(format!("Execution Blocked: Destructive command detected by Orbital X safety policy ({}).", reason));
        }

        #[cfg(target_os = "windows")]
        let mut cmd = Command::new("powershell");
        #[cfg(target_os = "windows")]
        {
            cmd.creation_flags(CREATE_NO_WINDOW);
            cmd.args(["-NoProfile", "-NonInteractive", "-Command", command_str]);
        }

        #[cfg(not(target_os = "windows"))]
        let mut cmd = Command::new("sh");
        #[cfg(not(target_os = "windows"))]
        cmd.args(["-c", command_str]);

        cmd.current_dir(cwd);
        Self::execute_prepared(cmd, command_str, timeout_secs).await
    }

    /// Runs git with an argument array — never through a shell. Commit
    /// messages, branch names and paths are passed as single argv entries, so
    /// they can never inject shell syntax. The policy layer still gates the
    /// calling tool (git_commit requires approval); this removes the injection
    /// path that string interpolation used to have.
    pub async fn run_git(
        args: &[&str],
        cwd: &str,
        timeout_secs: u64,
    ) -> Result<CommandResult, String> {
        let mut cmd = Command::new("git");
        cmd.args(args);
        #[cfg(target_os = "windows")]
        cmd.creation_flags(CREATE_NO_WINDOW);
        cmd.current_dir(cwd);
        let display = format!("git {}", args.join(" "));
        Self::execute_prepared(cmd, &display, timeout_secs).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_terminal_close_all_sessions_clears_state() {
        let mgr = InteractiveTerminalManager::new();
        // Should succeed even when no sessions exist
        assert!(mgr.close_all_sessions().await.is_ok());
        assert!(mgr.list_sessions().await.is_empty());
    }

    #[test]
    fn test_agent_terminal_registry_enforces_3_slot_limit() {
        let reg = AgentTerminalRegistry::new();
        assert_eq!(reg.allocate_and_start(None, "c1", "npm test", "Test", 30).unwrap(), 1);
        assert_eq!(reg.allocate_and_start(None, "c2", "npm run lint", "Lint", 30).unwrap(), 2);
        assert_eq!(reg.allocate_and_start(None, "c3", "cargo check", "Build", 30).unwrap(), 3);
        let err = reg.allocate_and_start(None, "c4", "echo 4", "Extra", 30).unwrap_err();
        assert!(err.contains("3 AI terminal slots"));
        reg.finish_slot(2, "c2", "finished", Some(0));
        assert_eq!(reg.allocate_and_start(None, "c4", "echo 4", "Reuse", 30).unwrap(), 2);
    }
}

// ===========================================================================
// 3-Slot AI Agent Terminal Registry (Max 3 concurrent AI terminals)
// ===========================================================================

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTerminalSlotInfo {
    pub slot: u8,
    pub active: bool,
    pub status: String, // "idle" | "running" | "finished" | "timed_out" | "killed"
    pub command: String,
    pub purpose: String,
    pub call_id: String,
    pub timeout_secs: u64,
    pub elapsed_secs: u64,
    pub remaining_secs: u64,
    pub exit_code: Option<i32>,
    pub output_tail: String,
}

#[derive(Debug, Clone)]
struct AgentSlotState {
    slot: u8,
    active: bool,
    status: String,
    command: String,
    purpose: String,
    call_id: String,
    started_at: Option<Instant>,
    timeout_secs: u64,
    exit_code: Option<i32>,
    output_buf: String,
}

impl AgentSlotState {
    fn new(slot: u8) -> Self {
        Self {
            slot,
            active: false,
            status: "idle".to_string(),
            command: String::new(),
            purpose: String::new(),
            call_id: String::new(),
            started_at: None,
            timeout_secs: 0,
            exit_code: None,
            output_buf: String::new(),
        }
    }

    fn to_info(&self) -> AgentTerminalSlotInfo {
        let elapsed_secs = if self.active {
            self.started_at.map(|s| s.elapsed().as_secs()).unwrap_or(0)
        } else {
            0
        };
        let remaining_secs = if self.active && self.timeout_secs > elapsed_secs {
            self.timeout_secs - elapsed_secs
        } else {
            0
        };
        let tail_start = self.output_buf.len().saturating_sub(4096);
        let tail = if tail_start > 0 {
            let mut idx = tail_start;
            while idx < self.output_buf.len() && !self.output_buf.is_char_boundary(idx) {
                idx += 1;
            }
            self.output_buf[idx..].to_string()
        } else {
            self.output_buf.clone()
        };
        AgentTerminalSlotInfo {
            slot: self.slot,
            active: self.active,
            status: self.status.clone(),
            command: self.command.clone(),
            purpose: self.purpose.clone(),
            call_id: self.call_id.clone(),
            timeout_secs: self.timeout_secs,
            elapsed_secs,
            remaining_secs,
            exit_code: self.exit_code,
            output_tail: tail,
        }
    }
}

pub struct AgentTerminalRegistry {
    slots: std::sync::Mutex<Vec<AgentSlotState>>,
}

impl Default for AgentTerminalRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl AgentTerminalRegistry {
    pub fn new() -> Self {
        Self {
            slots: std::sync::Mutex::new(vec![
                AgentSlotState::new(1),
                AgentSlotState::new(2),
                AgentSlotState::new(3),
            ]),
        }
    }

    pub fn allocate_and_start(
        &self,
        requested_slot: Option<u8>,
        call_id: &str,
        command: &str,
        purpose: &str,
        timeout_secs: u64,
    ) -> Result<u8, String> {
        let mut guard = self.slots.lock().map_err(|_| "AgentTerminalRegistry poisoned".to_string())?;
        let target_idx = if let Some(s) = requested_slot {
            if !(1..=3).contains(&s) {
                return Err(format!("AI terminals are capped at 3 slots (1..=3); requested slot {}.", s));
            }
            let idx = (s - 1) as usize;
            if guard[idx].active {
                // Fallback to any free slot if requested slot is busy
                match guard.iter().position(|st| !st.active) {
                    Some(free) => free,
                    None => {
                        return Err("All 3 AI terminal slots (1, 2, 3) are currently running. Call kill_agent_terminal or wait for an active slot to finish.".into());
                    }
                }
            } else {
                idx
            }
        } else {
            match guard.iter().position(|st| !st.active) {
                Some(free) => free,
                None => {
                    return Err("All 3 AI terminal slots (1, 2, 3) are currently running. Call kill_agent_terminal or wait for an active slot to finish.".into());
                }
            }
        };

        let st = &mut guard[target_idx];
        st.active = true;
        st.status = "running".to_string();
        st.call_id = call_id.to_string();
        st.command = command.to_string();
        st.purpose = if purpose.trim().is_empty() {
            format!("Slot {}", st.slot)
        } else {
            purpose.to_string()
        };
        st.started_at = Some(Instant::now());
        st.timeout_secs = timeout_secs;
        st.exit_code = None;
        st.output_buf.clear();
        Ok(st.slot)
    }

    pub fn append_output(&self, slot: u8, chunk: &str) {
        if !(1..=3).contains(&slot) || chunk.is_empty() {
            return;
        }
        if let Ok(mut guard) = self.slots.lock() {
            let st = &mut guard[(slot - 1) as usize];
            st.output_buf.push_str(chunk);
            if st.output_buf.len() > 24 * 1024 {
                let mut cut = st.output_buf.len() - 16 * 1024;
                while cut < st.output_buf.len() && !st.output_buf.is_char_boundary(cut) {
                    cut += 1;
                }
                st.output_buf.drain(..cut);
            }
        }
    }

    pub fn finish_slot(&self, slot: u8, call_id: &str, status: &str, exit_code: Option<i32>) {
        if !(1..=3).contains(&slot) {
            return;
        }
        if let Ok(mut guard) = self.slots.lock() {
            let st = &mut guard[(slot - 1) as usize];
            if st.call_id == call_id || call_id.is_empty() {
                st.active = false;
                st.status = status.to_string();
                st.exit_code = exit_code;
            }
        }
    }

    pub fn list_slots(&self) -> Vec<AgentTerminalSlotInfo> {
        self.slots
            .lock()
            .map(|guard| guard.iter().map(|s| s.to_info()).collect())
            .unwrap_or_default()
    }

    pub fn mark_killed(&self, slot: u8) -> Option<AgentTerminalSlotInfo> {
        if !(1..=3).contains(&slot) {
            return None;
        }
        if let Ok(mut guard) = self.slots.lock() {
            let st = &mut guard[(slot - 1) as usize];
            st.active = false;
            st.status = "killed".to_string();
            return Some(st.to_info());
        }
        None
    }
}
