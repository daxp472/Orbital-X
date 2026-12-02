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


#[tauri::command]
pub fn evaluate_tool_policy(
    tool_name: String,
    target: String,
    mode: AgentMode,
) -> PolicyDecision {
    PolicyEngine::evaluate(mode, &tool_name, &target, false)
}

#[tauri::command]
pub fn get_available_tools(state: State<'_, AppState>) -> serde_json::Value {
    state.tool_registry.list_schemas()
}

#[tauri::command]
pub async fn execute_tool(
    name: String,
    arguments: serde_json::Value,
    mode: AgentMode,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let ctx = state.tool_context(app, mode);
    state
        .tool_registry
        .dispatch(&name, arguments, Some(mode), &ctx)
        .await
}
