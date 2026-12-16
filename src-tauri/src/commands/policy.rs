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
    CommandResult, InteractiveSessionInfo, TerminalService,
};
use crate::usage::{TokenUsageRecord, TokenUsageStats, UsageService};
use crate::workspace::{FileDiff, FileReadResult, FileTreeNode, WorkspaceMeta};
use std::path::{Path, PathBuf};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio_util::sync::CancellationToken;


#[tauri::command(rename_all = "camelCase")]
pub fn set_active_agent_mode(
    mode: AgentMode,
    state: State<'_, AppState>,
) -> Result<String, String> {
    if let Ok(mut guard) = state.active_mode.write() {
        *guard = mode;
    }
    Ok(format!("{:?}", mode))
}

#[tauri::command(rename_all = "camelCase")]
pub fn evaluate_tool_policy(
    tool_name: String,
    target: String,
    mode: AgentMode,
    is_subagent: Option<bool>,
    state: State<'_, AppState>,
) -> PolicyDecision {
    let mut decision = PolicyEngine::evaluate_with_subagent(mode, &tool_name, &target, false, is_subagent.unwrap_or(false));
    if decision.allowed
        && decision.requires_approval
        && tool_name.starts_with("mcp__")
        && state.mcp_manager.is_tool_auto_approved(&tool_name)
    {
        decision.requires_approval = false;
        decision.reason = "Auto-approved by MCP server allowlist".into();
    }
    decision
}

#[tauri::command]
pub fn get_available_tools(state: State<'_, AppState>) -> serde_json::Value {
    state.tool_registry.list_schemas()
}

#[tauri::command(rename_all = "camelCase")]
pub async fn execute_tool(
    name: String,
    arguments: serde_json::Value,
    mode: AgentMode,
    is_subagent: Option<bool>,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    if is_subagent.unwrap_or(false) {
        let target = arguments
            .get("path")
            .or_else(|| arguments.get("file_path"))
            .or_else(|| arguments.get("command"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let decision = PolicyEngine::evaluate_with_subagent(mode, &name, target, false, true);
        if !decision.allowed {
            return Err(format!("Policy Blocked (Subagent): {}", decision.reason));
        }
    }
    let ctx = state.tool_context(app, mode);
    state
        .tool_registry
        .dispatch(&name, arguments, Some(mode), &ctx)
        .await
}
