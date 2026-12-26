#![allow(unused_imports)]
use crate::{
    boilerplate, diagnostics, extensions, isolation, memory, persona, portable, providers,
    semantic_graph, skills, telemetry, terminal, tools, usage, vfs, workspace, AppState,
};
use crate::memory::MemoryService;
use crate::policy::{AgentMode, PolicyDecision, PolicyEngine};
use crate::providers::{
    stream_ollama_turn, ChatMessage, ConnectionTestResult, DispatchOptions, ProviderResponse,
    ProviderService,
};
use crate::terminal::{
    AgentTerminalSlotInfo, CommandResult, InteractiveSessionInfo, TerminalService,
};
use crate::usage::{TokenUsageRecord, TokenUsageStats, UsageService};
use crate::workspace::{FileDiff, FileReadResult, FileTreeNode, WorkspaceMeta};
use std::path::{Path, PathBuf};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio_util::sync::CancellationToken;

#[tauri::command]
pub async fn run_command(
    command: String,
    timeout_seconds: Option<u64>,
    state: State<'_, AppState>,
) -> Result<CommandResult, String> {
    let cwd = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        match ws.get_root() {
            Some(r) => r.to_string_lossy().to_string(),
            None => std::env::current_dir().unwrap_or_default().to_string_lossy().to_string(),
        }
    };

    TerminalService::run_command(&command, &cwd, timeout_seconds.unwrap_or(30)).await
}


#[tauri::command]
pub async fn create_interactive_terminal(
    session_id: Option<String>,
    name: Option<String>,
    cwd: Option<String>,
    shell: Option<String>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<InteractiveSessionInfo, String> {
    let effective_cwd = match cwd {
        Some(ref c) if !c.trim().is_empty() => c.clone(),
        _ => {
            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            match ws.get_root() {
                Some(r) => r.to_string_lossy().to_string(),
                None => std::env::current_dir().unwrap_or_default().to_string_lossy().to_string(),
            }
        }
    };
    let app_cb = app.clone();
    let emit_fn: std::sync::Arc<dyn Fn(&str, &str) + Send + Sync> = std::sync::Arc::new(move |sid: &str, text: &str| {
        let _ = app_cb.emit("pty-data", serde_json::json!({
            "sessionId": sid,
            "data": text,
        }));
    });
    state.terminal_mgr.create_session_with_emitter(session_id, name, Some(effective_cwd), shell, Some(emit_fn)).await
}

#[tauri::command]
pub async fn send_terminal_input(
    session_id: String,
    input: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.terminal_mgr.write_input(&session_id, &input).await
}

#[tauri::command]
pub async fn poll_terminal_output(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    state.terminal_mgr.poll_output(&session_id).await
}

#[tauri::command]
pub async fn close_interactive_terminal(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.terminal_mgr.close_session(&session_id).await
}

#[tauri::command]
pub async fn list_terminal_sessions(
    state: State<'_, AppState>,
) -> Result<Vec<InteractiveSessionInfo>, String> {
    Ok(state.terminal_mgr.list_sessions().await)
}


#[tauri::command]
pub fn kill_bash_command(call_id: String, state: State<'_, AppState>) -> Result<bool, String> {
    let op_key = format!("bash:{}", call_id.trim());
    if let Ok(ops) = state.active_ops.lock() {
        if let Some(tok) = ops.get(&op_key) {
            tok.cancel();
            return Ok(true);
        }
    }
    Ok(false)
}

#[tauri::command]
pub fn get_agent_terminal_slots(state: State<'_, AppState>) -> Result<Vec<AgentTerminalSlotInfo>, String> {
    Ok(state.agent_terminals.list_slots())
}

#[tauri::command]
pub fn kill_agent_terminal_slot(slot: u8, state: State<'_, AppState>) -> Result<Option<AgentTerminalSlotInfo>, String> {
    let slots = state.agent_terminals.list_slots();
    if let Some(found) = slots.into_iter().find(|s| s.slot == slot) {
        if !found.call_id.is_empty() {
            let op_key = format!("bash:{}", found.call_id);
            if let Ok(ops) = state.active_ops.lock() {
                if let Some(tok) = ops.get(&op_key) {
                    tok.cancel();
                }
            }
        }
        return Ok(state.agent_terminals.mark_killed(slot));
    }
    Ok(None)
}

