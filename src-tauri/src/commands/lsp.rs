use crate::lsp::types::{LspDiagnosticItem, LspLanguage, LspServerStatusDto};
use crate::AppState;
use serde_json::Value;
use tauri::State;

#[tauri::command]
pub async fn lsp_did_open(
    path: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.lsp_manager.sync_document_open(&path, &content).await
}

#[tauri::command]
pub async fn lsp_did_change(
    path: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.lsp_manager.sync_document_change(&path, &content).await
}

#[tauri::command]
pub async fn lsp_did_save(path: String, state: State<'_, AppState>) -> Result<(), String> {
    state.lsp_manager.sync_document_save(&path).await
}

#[tauri::command]
pub async fn lsp_did_close(path: String, state: State<'_, AppState>) -> Result<(), String> {
    state.lsp_manager.sync_document_close(&path).await
}

#[tauri::command]
pub async fn lsp_completion(
    path: String,
    line: u32,
    character: u32,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    state.lsp_manager.completion(&path, line, character).await
}

#[tauri::command]
pub async fn lsp_hover(
    path: String,
    line: u32,
    character: u32,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    state.lsp_manager.hover(&path, line, character).await
}

#[tauri::command]
pub async fn lsp_goto_definition(
    path: String,
    line: u32,
    character: u32,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    state.lsp_manager.goto_definition(&path, line, character).await
}

#[tauri::command]
pub async fn lsp_references(
    path: String,
    line: u32,
    character: u32,
    state: State<'_, AppState>,
) -> Result<Value, String> {
    state.lsp_manager.references(&path, line, character).await
}

#[tauri::command]
pub fn lsp_get_status(state: State<'_, AppState>) -> Vec<LspServerStatusDto> {
    state.lsp_manager.list_statuses()
}

#[tauri::command]
pub fn lsp_get_diagnostics(
    path: Option<String>,
    state: State<'_, AppState>,
) -> Vec<LspDiagnosticItem> {
    state.lsp_manager.get_diagnostics(path.as_deref())
}

/// Detects Rust Intelligence (`ridx`) only; no arguments, so the frontend cannot pick a command.
#[tauri::command]
pub async fn detect_ridx() -> crate::lsp::ridx::RidxDetection {
    crate::lsp::ridx::detect().await
}

/// Persists the opt-in; applies on the next Rust server start/restart.
#[tauri::command]
pub fn set_ridx_preference(enabled: bool) -> Result<(), String> {
    crate::lsp::ridx::set_pref(enabled)
}

#[tauri::command]
pub async fn lsp_restart_server(
    language: LspLanguage,
    state: State<'_, AppState>,
) -> Result<Vec<LspServerStatusDto>, String> {
    state.lsp_manager.restart_language(language).await?;
    Ok(state.lsp_manager.list_statuses())
}
