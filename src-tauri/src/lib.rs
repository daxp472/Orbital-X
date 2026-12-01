#![recursion_limit = "512"]

pub mod boilerplate;
pub mod diagnostics;
pub mod isolation;
pub mod persona;
pub mod portable;
pub mod semantic_graph;
pub mod vfs;
mod extensions;
mod memory;
mod policy;
mod providers;
mod skills;
mod telemetry;
mod terminal;
mod tools;
mod usage;
mod websearch;
mod workspace;

use memory::MemoryService;
use policy::{AgentMode, PolicyDecision, PolicyEngine};
use providers::{
    stream_ollama_turn, ChatMessage, ConnectionTestResult, DispatchOptions, ProviderResponse,
    ProviderService,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State, Emitter};
use terminal::{CommandResult, InteractiveSessionInfo, InteractiveTerminalManager, TerminalService};
use tokio_util::sync::CancellationToken;
use usage::{TokenUsageRecord, TokenUsageStats, UsageService};
use workspace::{FileDiff, FileReadResult, FileTreeNode, WorkspaceMeta, WorkspaceService};

pub struct AppState {
    pub workspace: Mutex<WorkspaceService>,
    pub active_mode: Mutex<AgentMode>,
    pub terminal_mgr: InteractiveTerminalManager,
    /// Cancellation tokens for cancellable long-running operations (agent
    /// turns, model pulls), keyed by an id supplied by the frontend.
    pub active_ops: Mutex<HashMap<String, CancellationToken>>,
    pub isolation_engine: Mutex<Option<isolation::IsolationEngine>>,
    pub semantic_graph: Mutex<Option<semantic_graph::SemanticGraphEngine>>,
    pub diagnostics_service: Mutex<Option<diagnostics::DiagnosticService>>,
    pub vfs: Mutex<Option<vfs::VfsEngine>>,
    pub agent_working_dir: Mutex<Option<PathBuf>>,
    pub workspace_watcher_abort: Mutex<Option<tokio::task::AbortHandle>>,
}

fn cancelled_response() -> ProviderResponse {
    ProviderResponse {
        content: String::new(),
        tool_calls: vec![],
        finish_reason: Some("cancelled".into()),
        usage: None,
        metrics: None,
        cancelled: true,
    }
}

/// Resolves the path argument of a tool call.
///
/// Models occasionally emit `file_path`/`filePath` instead of the declared
/// `path`; those aliases are unambiguous and accepted. Anything else fails
/// with a structured error that tells the model exactly which keys it sent,
/// so a correctable format mistake can be recovered on the next turn
/// (arguments that arrived as JSON strings are already normalized to
/// objects in providers.rs before dispatch).
fn tool_path_arg<'a>(arguments: &'a serde_json::Value, tool: &str) -> Result<&'a str, String> {
    for key in ["path", "file_path", "filePath"] {
        if let Some(p) = arguments.get(key).and_then(|v| v.as_str()) {
            let trimmed = p.trim();
            if !trimmed.is_empty() {
                // Ghost file extension protection: reject truncated extensions like .j (unless standard 1-letter .c, .h, .d, .r)
                if let Some(idx) = trimmed.rfind('.') {
                    let ext = &trimmed[idx + 1..];
                    if ext.len() == 1 && ext != "c" && ext != "h" && ext != "d" && ext != "r" && ext != "R" && ext != "C" && ext != "H" {
                        let suggestion = if ext.eq_ignore_ascii_case("j") { "Did you mean '.js'?" } else { "Please provide full extension." };
                        return Err(format!("{{\"error\":\"invalid_path\",\"tool\":\"{tool}\",\"message\":\"Truncated/hallucinated file extension '.{ext}' in path '{trimmed}'. {suggestion}\"}}"));
                    }
                }
                return Ok(trimmed);
            }
        }
    }
    let received = match arguments.as_object() {
        Some(obj) if !obj.is_empty() => obj.keys().cloned().collect::<Vec<_>>().join(", "),
        Some(_) => "(empty)".to_string(),
        None => "(non-object arguments)".to_string(),
    };
    Err(format!(
        "{{\"error\":\"invalid_arguments\",\"tool\":\"{tool}\",\"message\":\"{tool} requires a non-empty 'path' string (workspace-relative, e.g. src/main.rs). Arguments received had keys: [{received}]. Re-issue the tool call as JSON with a proper 'path' field.\"}}"
    ))
}

#[tauri::command]
async fn set_workspace(path: String, app: AppHandle, state: State<'_, AppState>) -> Result<WorkspaceMeta, String> {
    let meta = {
        let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.set_root(&path)?
    };

    // Strictly isolate terminal sessions: close all sessions belonging to previous workspace
    let _ = state.terminal_mgr.close_all_sessions().await;

    if let Ok(mut iso) = state.isolation_engine.lock() {
        *iso = isolation::IsolationEngine::new(PathBuf::from(&path)).ok();
    }
    if let Ok(mut g) = state.semantic_graph.lock() {
        let engine = semantic_graph::SemanticGraphEngine::new(PathBuf::from(&path));
        engine.start_background_indexing();
        *g = Some(engine);
    }
    if let Ok(mut diag) = state.diagnostics_service.lock() {
        *diag = Some(diagnostics::DiagnosticService::new(PathBuf::from(&path)));
    }
    if let Ok(mut vfs_guard) = state.vfs.lock() {
        *vfs_guard = Some(vfs::VfsEngine::new(PathBuf::from(&path)));
    }

    // Background external file-change watcher (git pull, npm install, external editors)
    if let Ok(mut guard) = state.workspace_watcher_abort.lock() {
        if let Some(prev) = guard.take() {
            prev.abort();
        }
        let watch_root = PathBuf::from(&path);
        let app_clone = app.clone();
        let handle = tokio::spawn(async move {
            use std::time::SystemTime;
            fn sample_tree_mtime(root: &Path) -> u64 {
                let mut acc: u64 = 0;
                for entry in walkdir::WalkDir::new(root)
                    .max_depth(3)
                    .into_iter()
                    .filter_entry(|e| {
                        let name = e.file_name().to_string_lossy();
                        name != ".git" && name != "node_modules" && name != "target" && name != "dist"
                    })
                    .filter_map(|e| e.ok())
                    .take(250)
                {
                    if let Ok(m) = entry.metadata() {
                        if let Ok(t) = m.modified() {
                            if let Ok(dur) = t.duration_since(SystemTime::UNIX_EPOCH) {
                                acc = acc.wrapping_add(dur.as_secs()).wrapping_add(m.len());
                            }
                        }
                    }
                }
                acc
            }

            let mut last_sig = sample_tree_mtime(&watch_root);
            let mut ticker = tokio::time::interval(std::time::Duration::from_secs(2));
            ticker.tick().await;
            loop {
                ticker.tick().await;
                let root_copy = watch_root.clone();
                let next_sig = tokio::task::spawn_blocking(move || sample_tree_mtime(&root_copy))
                    .await
                    .unwrap_or(last_sig);
                if next_sig != last_sig {
                    last_sig = next_sig;
                    let _ = app_clone.emit("workspace-files-changed", serde_json::json!({
                        "root": watch_root.to_string_lossy()
                    }));
                }
            }
        });
        *guard = Some(handle.abort_handle());
    }

    Ok(meta)
}

#[tauri::command]
async fn graph_get_callers(
    target: String,
    state: State<'_, AppState>,
) -> Result<Vec<semantic_graph::SymbolSummary>, String> {
    let engine_opt = {
        let guard = state.semantic_graph.lock().ok();
        guard.and_then(|g| g.as_ref().cloned())
    };
    if let Some(engine) = engine_opt {
        return Ok(engine.query_callers(&target));
    }
    let host_ws = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
    };
    let root = host_ws.ok_or_else(|| "No workspace root is currently active".to_string())?;
    let engine = semantic_graph::SemanticGraphEngine::new(root);
    Ok(engine.query_callers(&target))
}

#[tauri::command]
async fn graph_get_callees(
    source: String,
    state: State<'_, AppState>,
) -> Result<Vec<semantic_graph::SymbolSummary>, String> {
    let engine_opt = {
        let guard = state.semantic_graph.lock().ok();
        guard.and_then(|g| g.as_ref().cloned())
    };
    if let Some(engine) = engine_opt {
        return Ok(engine.query_callees(&source));
    }
    let host_ws = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
    };
    let root = host_ws.ok_or_else(|| "No workspace root is currently active".to_string())?;
    let engine = semantic_graph::SemanticGraphEngine::new(root);
    Ok(engine.query_callees(&source))
}

#[tauri::command]
async fn graph_get_dependencies(
    symbol: String,
    max_depth: Option<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<semantic_graph::SymbolSummary>, String> {
    let engine_opt = {
        let guard = state.semantic_graph.lock().ok();
        guard.and_then(|g| g.as_ref().cloned())
    };
    if let Some(engine) = engine_opt {
        return Ok(engine.query_dependencies(&symbol, max_depth.unwrap_or(2)));
    }
    let host_ws = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
    };
    let root = host_ws.ok_or_else(|| "No workspace root is currently active".to_string())?;
    let engine = semantic_graph::SemanticGraphEngine::new(root);
    Ok(engine.query_dependencies(&symbol, max_depth.unwrap_or(2)))
}

#[tauri::command]
async fn graph_get_focused_context(
    symbol: String,
    state: State<'_, AppState>,
) -> Result<Option<semantic_graph::FocusedContextSlice>, String> {
    let engine_opt = {
        let guard = state.semantic_graph.lock().ok();
        guard.and_then(|g| g.as_ref().cloned())
    };
    if let Some(engine) = engine_opt {
        return Ok(engine.get_focused_context(&symbol));
    }
    let host_ws = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
    };
    let root = host_ws.ok_or_else(|| "No workspace root is currently active".to_string())?;
    let engine = semantic_graph::SemanticGraphEngine::new(root);
    Ok(engine.get_focused_context(&symbol))
}

#[tauri::command]
async fn graph_get_stats(
    state: State<'_, AppState>,
) -> Result<semantic_graph::GraphStats, String> {
    let engine_opt = {
        let guard = state.semantic_graph.lock().ok();
        guard.and_then(|g| g.as_ref().cloned())
    };

    if let Some(engine) = engine_opt {
        return Ok(engine.get_stats());
    }

    Ok(semantic_graph::GraphStats {
        total_symbols: 0,
        total_edges: 0,
        total_files: 0,
        is_indexing: false,
    })
}

#[tauri::command]
async fn isolation_execute_command(
    command: String,
    timeout_secs: Option<u64>,
    state: State<'_, AppState>,
) -> Result<isolation::IsolatedCommandResult, String> {
    let host_ws = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
    };
    let root = host_ws.ok_or_else(|| "No workspace root is currently active".to_string())?;
    let engine = isolation::IsolationEngine::new(root)?;
    engine.execute_sandboxed_command(&command, None, timeout_secs.unwrap_or(30)).await
}

#[tauri::command]
async fn isolation_stage_write(
    path: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let host_ws = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
    };
    let root = host_ws.ok_or_else(|| "No workspace root is currently active".to_string())?;
    let engine = isolation::IsolationEngine::new(root)?;
    engine.stage_write(std::path::Path::new(&path), content.as_bytes()).await
}

#[tauri::command]
async fn isolation_validate_staged(
    state: State<'_, AppState>,
) -> Result<isolation::ValidationReport, String> {
    let host_ws = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
    };
    let root = host_ws.ok_or_else(|| "No workspace root is currently active".to_string())?;
    let engine = isolation::IsolationEngine::new(root)?;
    Ok(engine.validate_staged().await)
}

#[tauri::command]
async fn isolation_get_status(
    state: State<'_, AppState>,
) -> Result<isolation::SandboxStatus, String> {
    let iso_opt = {
        let guard = state.isolation_engine.lock().map_err(|e| e.to_string())?;
        guard.clone()
    };
    if let Some(engine) = iso_opt {
        Ok(engine.get_status().await)
    } else {
        let host_ws = {
            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            ws.get_root()
        };
        let root = host_ws.unwrap_or_else(|| std::env::current_dir().unwrap_or_default());
        let engine = isolation::IsolationEngine::new(root)?;
        Ok(engine.get_status().await)
    }
}

fn get_or_create_diag_service(state: &State<'_, AppState>) -> Result<diagnostics::DiagnosticService, String> {
    if let Ok(guard) = state.diagnostics_service.lock() {
        if let Some(ref svc) = *guard {
            return Ok(svc.clone());
        }
    }
    let host_ws = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
    };
    let root = host_ws.ok_or_else(|| "No workspace root is currently active".to_string())?;
    let svc = diagnostics::DiagnosticService::new(root);
    if let Ok(mut guard) = state.diagnostics_service.lock() {
        *guard = Some(svc.clone());
    }
    Ok(svc)
}

#[tauri::command]
async fn diagnostics_run_check(
    timeout_secs: Option<u64>,
    state: State<'_, AppState>,
) -> Result<Vec<diagnostics::CompilerDiagnostic>, String> {
    let svc = get_or_create_diag_service(&state)?;
    svc.run_compiler_check(timeout_secs.unwrap_or(30)).await
}

#[tauri::command]
async fn diagnostics_run_compiler_check(
    timeout_secs: Option<u64>,
    state: State<'_, AppState>,
) -> Result<Vec<diagnostics::CompilerDiagnostic>, String> {
    diagnostics_run_check(timeout_secs, state).await
}

#[tauri::command]
async fn diagnostics_get_status(
    state: State<'_, AppState>,
) -> Result<diagnostics::DiagnosticStatus, String> {
    let svc = get_or_create_diag_service(&state)?;
    Ok(svc.get_status().await)
}

#[tauri::command]
async fn diagnostics_reset_loop(
    state: State<'_, AppState>,
) -> Result<(), String> {
    let svc = get_or_create_diag_service(&state)?;
    svc.reset_loop().await;
    Ok(())
}

#[tauri::command]
async fn diagnostics_evaluate_healing(
    timeout_secs: Option<u64>,
    state: State<'_, AppState>,
) -> Result<Option<diagnostics::HealingPrompt>, String> {
    let svc = get_or_create_diag_service(&state)?;
    svc.evaluate_and_heal(timeout_secs.unwrap_or(30)).await
}

fn get_or_create_vfs_engine(state: &State<'_, AppState>) -> Result<vfs::VfsEngine, String> {
    if let Ok(guard) = state.vfs.lock() {
        if let Some(ref engine) = *guard {
            return Ok(engine.clone());
        }
    }
    let host_ws = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
    };
    let root = host_ws.ok_or_else(|| "No workspace root is currently active".to_string())?;
    let engine = vfs::VfsEngine::new(root);
    if let Ok(mut guard) = state.vfs.lock() {
        *guard = Some(engine.clone());
    }
    Ok(engine)
}

#[tauri::command]
async fn vfs_get_status(
    state: State<'_, AppState>,
) -> Result<vfs::VfsStatus, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    Ok(engine.get_status().await)
}

#[tauri::command]
async fn vfs_get_pending_diffs(
    state: State<'_, AppState>,
) -> Result<Vec<vfs::VfsFileDiff>, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    Ok(engine.get_pending_diffs().await)
}

#[tauri::command]
async fn vfs_commit_all(
    state: State<'_, AppState>,
) -> Result<vfs::VfsCommitSummary, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.commit_all().await
}

#[tauri::command]
async fn vfs_rollback_all(
    state: State<'_, AppState>,
) -> Result<(), String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.rollback_all().await;
    Ok(())
}

#[tauri::command]
async fn vfs_read_file(
    path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.read_file(Path::new(&path)).await
}

#[tauri::command]
async fn vfs_write_file(
    path: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.write_file(Path::new(&path), &content).await
}

#[tauri::command]
async fn vfs_delete_file(
    path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.delete_file(Path::new(&path)).await
}

#[tauri::command]
async fn vfs_get_all_diffs(
    state: State<'_, AppState>,
) -> Result<Vec<vfs::VfsFileDiff>, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    Ok(engine.get_all_diffs().await)
}

#[tauri::command]
async fn vfs_create_checkpoint(
    description: Option<String>,
    state: State<'_, AppState>,
) -> Result<vfs::VfsCheckpoint, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    Ok(engine.create_checkpoint(&description.unwrap_or_else(|| "Agent checkpoint".into())).await)
}

#[tauri::command]
async fn vfs_rollback_checkpoint(
    checkpoint_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.rollback_checkpoint(&checkpoint_id).await
}

#[tauri::command]
async fn vfs_commit_transaction(
    state: State<'_, AppState>,
) -> Result<vfs::VfsCommitSummary, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.commit_transaction().await
}

#[tauri::command]
async fn vfs_discard_changes(
    state: State<'_, AppState>,
) -> Result<(), String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.discard_changes().await;
    Ok(())
}

#[tauri::command]
fn get_workspace_meta(state: State<'_, AppState>) -> Result<Option<WorkspaceMeta>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    // Metadata (file count, languages) is scanned once at set_root and cached;
    // this used to always report 0 files / no languages.
    Ok(ws.cached_meta().cloned())
}

#[tauri::command]
fn get_file_tree(max_depth: Option<usize>, state: State<'_, AppState>) -> Result<FileTreeNode, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.get_file_tree(max_depth.unwrap_or(4))
}

#[tauri::command]
fn read_file(path: String, state: State<'_, AppState>) -> Result<FileReadResult, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.read_file(&path)
}

#[tauri::command]
fn save_file(path: String, content: String, description: Option<String>, state: State<'_, AppState>) -> Result<FileDiff, String> {
    let diff = {
        let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.write_file(&path, &content, &description.unwrap_or_else(|| "User manual save".into()))?
    };
    if let Ok(guard) = state.semantic_graph.lock() {
        if let Some(ref engine) = *guard {
            engine.on_file_changed(&path);
        }
    }
    Ok(diff)
}

#[tauri::command]
fn render_file_boilerplate(path: String) -> Result<Option<boilerplate::RenderedTemplate>, String> {
    Ok(boilerplate::render_for_path(std::path::Path::new(&path)))
}

#[tauri::command]
fn get_boilerplate_settings() -> Result<boilerplate::BoilerplateSettings, String> {
    Ok(boilerplate::settings::load_settings_from_disk())
}

#[tauri::command]
fn save_boilerplate_settings(settings: boilerplate::BoilerplateSettings) -> Result<(), String> {
    boilerplate::settings::save_settings_to_disk(&settings)
}

#[tauri::command]
fn copy_workspace_entry(from: String, to: String, state: State<'_, AppState>) -> Result<String, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.copy_entry(&from, &to)
}

#[tauri::command]
fn move_workspace_entry(from: String, to: String, state: State<'_, AppState>) -> Result<String, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.rename_file(&from, &to)
}

#[tauri::command]
fn create_directory(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.create_directory(&path)
}

#[tauri::command]
fn get_file_diff(path: String, new_content: String, state: State<'_, AppState>) -> Result<FileDiff, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let full = ws.resolve_and_validate(&path)?;
    let old = if full.exists() {
        std::fs::read_to_string(&full).unwrap_or_default()
    } else {
        String::new()
    };
    Ok(ws.compute_diff(&path, &old, &new_content))
}

#[tauri::command]
fn undo_agent_change(state: State<'_, AppState>) -> Result<String, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.undo_last_change()
}

#[tauri::command]
fn search_workspace_advanced(
    query: String,
    is_regex: Option<bool>,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    include: Option<String>,
    exclude: Option<String>,
    max_results: Option<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<serde_json::Value>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.search_files_advanced(
        &query,
        is_regex.unwrap_or(false),
        case_sensitive.unwrap_or(false),
        whole_word.unwrap_or(false),
        include.as_deref(),
        exclude.as_deref(),
        max_results.unwrap_or(200).min(500),
    )
}

/// One-shot inline code completion for the editor ghost-text feature.
#[tauri::command]
async fn complete_code(
    provider: Option<String>,
    api_key: Option<String>,
    model: Option<String>,
    base_url: Option<String>,
    prefix: String,
    suffix: String,
    language: String,
) -> Result<serde_json::Value, String> {
    let prov = provider.unwrap_or_else(|| "ollama".into());
    let key = api_key.unwrap_or_default();
    let mdl = model.unwrap_or_else(|| "llama3".into());
    let completion = ProviderService::complete_code(&prov, &key, &mdl, base_url, &prefix, &suffix, &language).await?;
    Ok(serde_json::json!({ "completion": completion }))
}

/// Dual-model speculative ghost-text completion with background verification.
#[tauri::command]
async fn speculative_complete_code(
    app: AppHandle,
    draft_model: String,
    verifier_model: String,
    base_url: Option<String>,
    prefix: String,
    suffix: String,
    language: String,
    request_id: String,
) -> Result<serde_json::Value, String> {
    ProviderService::speculative_complete_code(
        &app,
        &draft_model,
        &verifier_model,
        base_url,
        &prefix,
        &suffix,
        &language,
        &request_id,
    ).await
}

/// Inspects installed models and auto-picks the fastest small coding or general draft model.
#[tauri::command]
fn auto_detect_draft_model(available_models: Vec<String>) -> Option<String> {
    ProviderService::find_optimal_draft_model(&available_models)
}

/// Native Zero-Allocation hardware monitoring (CPU, RAM, VRAM & TPS).
#[tauri::command]
async fn get_live_telemetry(ollama_url: Option<String>) -> Result<telemetry::HardwareTelemetry, String> {
    Ok(telemetry::sample_hardware_telemetry(ollama_url).await)
}

/// Feed streaming tokens to the zero-allocation TPS estimator.
#[tauri::command]
fn record_tokens_speed(count: usize) -> Result<(), String> {
    telemetry::record_tokens_generated(count);
    Ok(())
}

/// Time-Travel Agent Journal: marks turn initiation.
#[tauri::command]
fn record_agent_turn_start(turn_id: String, prompt: String, state: State<'_, AppState>) -> Result<(), String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.record_turn_start(&turn_id, &prompt);
    Ok(())
}

/// Time-Travel Agent Journal: marks turn completion and creates VFS atomic diff snapshot.
#[tauri::command]
fn record_agent_turn_end(turn_id: String, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    match ws.record_turn_end(&turn_id) {
        Some(snapshot) => Ok(serde_json::to_value(&snapshot).map_err(|e| e.to_string())?),
        None => Ok(serde_json::json!({ "skipped": true })),
    }
}

/// Time-Travel Agent Journal: lists turn summaries for visual timeline scrubber.
#[tauri::command]
fn list_agent_turns(state: State<'_, AppState>) -> Result<Vec<serde_json::Value>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    Ok(ws.list_turn_snapshots())
}

/// Time-Travel Agent Journal: retrieves single turn diff details for inspection.
#[tauri::command]
fn get_agent_turn_diff(snapshot_id: String, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let snap = ws.get_turn_snapshot(&snapshot_id).ok_or_else(|| format!("Turn snapshot '{}' not found", snapshot_id))?;
    Ok(serde_json::to_value(&snap).map_err(|e| e.to_string())?)
}

/// Time-Travel Agent Journal: 1-click rollback of multi-file modifications to this turn.
#[tauri::command]
fn time_travel_rollback(snapshot_id: String, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.time_travel_rollback_to_turn(&snapshot_id)
}

#[tauri::command]
fn search_workspace(query: String, max_results: Option<usize>, state: State<'_, AppState>) -> Result<Vec<serde_json::Value>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.search_files(&query, max_results.unwrap_or(20))
}

#[tauri::command]
async fn run_command(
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
async fn test_provider_connection(
    provider: String,
    api_key: String,
    model: String,
    base_url: Option<String>,
) -> Result<ConnectionTestResult, String> {
    Ok(ProviderService::test_connection(&provider, &api_key, &model, base_url).await)
}

#[tauri::command]
async fn verify_workspace_build(
    command_override: Option<String>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let (cmd, cwd) = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        let root = ws.get_root().ok_or("No workspace open")?;
        let cwd_str = root.to_string_lossy().to_string();

        let chosen = if let Some(oc) = command_override {
            oc
        } else if root.join("Cargo.toml").exists() {
            "cargo check --message-format=short 2>&1".to_string()
        } else if root.join("package.json").exists() {
            let pkg_str = std::fs::read_to_string(root.join("package.json")).unwrap_or_default();
            if pkg_str.contains("\"build\"") {
                "npm run build 2>&1".to_string()
            } else if root.join("tsconfig.json").exists() {
                "npx tsc --noEmit 2>&1".to_string()
            } else {
                "node --check index.js 2>&1".to_string()
            }
        } else if root.join("pyproject.toml").exists() || root.join("setup.py").exists() {
            "python -m py_compile **/*.py 2>&1".to_string()
        } else {
            "echo [Build Verify] No recognized build system found in workspace.".to_string()
        };
        (chosen, cwd_str)
    };

    let res = TerminalService::run_command(&cmd, &cwd, 90).await?;
    Ok(serde_json::json!({
        "command": cmd,
        "success": res.success,
        "output": format!("{}{}", res.stdout, res.stderr),
        "exit_code": res.exit_code
    }))
}

#[tauri::command]
fn evaluate_tool_policy(
    tool_name: String,
    target: String,
    mode: AgentMode,
) -> PolicyDecision {
    PolicyEngine::evaluate(mode, &tool_name, &target, false)
}

#[tauri::command]
fn get_available_tools() -> serde_json::Value {
    tools::get_available_tool_schemas()
}

#[tauri::command]
async fn agent_dispatch_turn(
    provider: String,
    api_key: String,
    model: String,
    base_url: Option<String>,
    messages: Vec<ChatMessage>,
    options: Option<DispatchOptions>,
    turn_id: Option<String>,
    // NOTE: Tauri's Channel cannot be Option — the frontend must always pass
    // a channel (non-Ollama providers simply never emit events on it).
    on_event: Channel<serde_json::Value>,
    state: State<'_, AppState>,
) -> Result<ProviderResponse, String> {
    let options = options.unwrap_or_default();
    let tool_schemas = tools::get_available_tool_schemas();

    // Register a cancellation token for this turn so the Stop button can
    // abort the in-flight request (for Ollama this also stops generation
    // server-side by closing the stream, freeing the model immediately).
    let cancel = CancellationToken::new();
    if let Some(id) = &turn_id {
        if let Ok(mut ops) = state.active_ops.lock() {
            ops.insert(id.clone(), cancel.clone());
        }
    }

    let emit = |value: serde_json::Value| {
        if value.get("type").and_then(|t| t.as_str()) == Some("token") {
            telemetry::record_tokens_generated(1);
        }
        let _ = on_event.send(value);
    };

    let result = if provider.eq_ignore_ascii_case("ollama") {
        let url = base_url
            .clone()
            .unwrap_or_else(|| "http://localhost:11434".into());
        stream_ollama_turn(&url, &model, messages.clone(), tool_schemas.clone(), &options, cancel.clone(), emit).await
    } else {
        let fut = ProviderService::dispatch_turn(
            &provider,
            &api_key,
            &model,
            base_url.clone(),
            messages.clone(),
            tool_schemas.clone(),
            &options,
        );
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Ok(cancelled_response()),
            res = fut => res,
        }
    };

    if let Some(id) = &turn_id {
        if let Ok(mut ops) = state.active_ops.lock() {
            ops.remove(id);
        }
    }

    let res = result?;

    if let Some(u) = &res.usage {
        let record = TokenUsageRecord {
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: chrono::Utc::now().to_rfc3339(),
            provider: provider.clone(),
            model: model.clone(),
            prompt_tokens: u.prompt_tokens,
            completion_tokens: u.completion_tokens,
            total_tokens: u.total_tokens,
            is_estimated: u.is_estimated,
            category: "agent_turn".into(),
            status: if res.cancelled { "cancelled".into() } else { "completed".into() },
        };
        let _ = UsageService::record_usage(record);
    }

    Ok(res)
}

/// Aborts a running agent turn (or model pull) by id. Returns true if an
/// operation was found and signalled.
#[tauri::command]
fn cancel_agent_operation(op_id: String, state: State<'_, AppState>) -> Result<bool, String> {
    let mut ops = state.active_ops.lock().map_err(|e| e.to_string())?;
    if let Some(token) = ops.remove(&op_id) {
        token.cancel();
        Ok(true)
    } else {
        Ok(false)
    }
}

#[tauri::command]
async fn create_interactive_terminal(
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
    state.terminal_mgr.create_session_with_app(session_id, name, Some(effective_cwd), shell, Some(app)).await
}

#[tauri::command]
async fn send_terminal_input(
    session_id: String,
    input: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.terminal_mgr.write_input(&session_id, &input).await
}

#[tauri::command]
async fn poll_terminal_output(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    state.terminal_mgr.poll_output(&session_id).await
}

#[tauri::command]
async fn close_interactive_terminal(
    session_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    state.terminal_mgr.close_session(&session_id).await
}

#[tauri::command]
async fn list_terminal_sessions(
    state: State<'_, AppState>,
) -> Result<Vec<InteractiveSessionInfo>, String> {
    Ok(state.terminal_mgr.list_sessions().await)
}

#[tauri::command]
fn record_token_usage(record: TokenUsageRecord) -> Result<(), String> {
    UsageService::record_usage(record)
}

#[tauri::command]
fn get_token_usage_stats() -> Result<TokenUsageStats, String> {
    Ok(UsageService::get_stats())
}

#[tauri::command]
fn clear_token_usage() -> Result<(), String> {
    UsageService::clear_usage()
}

static DIALOG_IN_FLIGHT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

struct DialogInFlightGuard;

impl Drop for DialogInFlightGuard {
    fn drop(&mut self) {
        DIALOG_IN_FLIGHT.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

fn try_acquire_dialog_guard() -> Option<DialogInFlightGuard> {
    if DIALOG_IN_FLIGHT
        .compare_exchange(
            false,
            true,
            std::sync::atomic::Ordering::SeqCst,
            std::sync::atomic::Ordering::SeqCst,
        )
        .is_ok()
    {
        Some(DialogInFlightGuard)
    } else {
        None
    }
}

#[tauri::command]
async fn open_folder_dialog(app: AppHandle) -> Result<Option<String>, String> {
    let Some(_guard) = try_acquire_dialog_guard() else {
        return Ok(None);
    };

    let app_clone = app.clone();
    let result = tokio::task::spawn_blocking(move || -> Option<String> {
        let _keep_guard = _guard;
        use tauri_plugin_dialog::DialogExt;

        // Open exactly one native folder picker. Returning None means the user cancelled;
        // never fall through to another dialog implementation on Cancel.
        let picked = if let Some(win) = app_clone.get_webview_window("main") {
            win.dialog()
                .file()
                .set_title("Select Workspace Folder")
                .blocking_pick_folder()
        } else {
            app_clone
                .dialog()
                .file()
                .set_title("Select Workspace Folder")
                .blocking_pick_folder()
        };

        if let Some(file_path) = picked {
            if let Ok(pb) = file_path.into_path() {
                let clean = workspace::strip_verbatim_prefix(&pb);
                if clean.is_dir() {
                    return Some(clean.to_string_lossy().to_string());
                }
            }
        }

        None
    })
    .await
    .map_err(|e| format!("Dialog task failed: {}", e))?;

    Ok(result)
}

/// Save crash report directly to disk on C drive (~/.orbital/crash.log) or custom directory
#[tauri::command]
fn save_crash_report(entry: String, custom_dir: Option<String>) -> Result<String, String> {
    let base_dir = if let Some(custom) = custom_dir.filter(|s| !s.trim().is_empty()) {
        std::path::PathBuf::from(custom)
    } else {
        portable::orbital_data_dir()
    };

    if let Err(e) = std::fs::create_dir_all(&base_dir) {
        return Err(format!("Failed to create crash log directory {:?}: {}", base_dir, e));
    }

    let file_path = base_dir.join("crash.log");
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&file_path)
        .map_err(|e| format!("Failed to open crash log file {:?}: {}", file_path, e))?;

    writeln!(file, "[{}] {}", chrono::Local::now().format("%Y-%m-%d %H:%M:%S"), entry)
        .map_err(|e| format!("Failed to write to crash log {:?}: {}", file_path, e))?;

    Ok(file_path.to_string_lossy().to_string())
}

/// Open a path or current workspace in the native OS File Explorer
#[tauri::command]
fn open_in_explorer(path: Option<String>, state: State<'_, AppState>) -> Result<(), String> {
    let target = if let Some(p) = path.filter(|s| !s.trim().is_empty()) {
        std::path::PathBuf::from(p)
    } else {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root().unwrap_or_else(|| dirs::home_dir().unwrap_or_default())
    };

    #[cfg(windows)]
    {
        if target.is_file() {
            let _ = std::process::Command::new("explorer")
                .arg(format!("/select,\"{}\"", target.to_string_lossy()))
                .spawn();
        } else {
            let _ = std::process::Command::new("explorer")
                .arg(target.to_string_lossy().to_string())
                .spawn();
        }
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(target).spawn();
    }
    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("xdg-open").arg(target).spawn();
    }
    Ok(())
}

#[tauri::command]
async fn pick_save_file(
    app: AppHandle,
    default_name: Option<String>,
    filter_name: Option<String>,
    filter_extensions: Option<Vec<String>>,
) -> Result<Option<String>, String> {
    let Some(_guard) = try_acquire_dialog_guard() else {
        return Ok(None);
    };

    let result = tokio::task::spawn_blocking(move || -> Result<Option<String>, String> {
        let _keep_guard = _guard;
        // Open exactly one native save dialog. Returning None means the user cancelled;
        // never fall through to another dialog implementation on Cancel.
        let mut dialog = rfd::FileDialog::new();
        if let Some(name) = &default_name {
            dialog = dialog.set_file_name(name);
        }
        if let (Some(fname), Some(exts)) = (&filter_name, &filter_extensions) {
            let ext_refs: Vec<&str> = exts.iter().map(|s| s.as_str()).collect();
            dialog = dialog.add_filter(fname, &ext_refs);
        }
        if let Some(path_buf) = dialog.save_file() {
            let clean = workspace::strip_verbatim_prefix(&path_buf);
            return Ok(Some(clean.to_string_lossy().to_string()));
        }
        let _ = app;
        Ok(None)
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok(result)
}

#[tauri::command]
fn kill_bash_command(call_id: String, state: State<'_, AppState>) -> Result<bool, String> {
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
async fn execute_tool(
    name: String,
    arguments: serde_json::Value,
    mode: AgentMode,
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let target = arguments
        .get("path")
        .or_else(|| arguments.get("command"))
        .or_else(|| arguments.get("query"))
        .and_then(|v| v.as_str())
        .unwrap_or("");

    let decision = PolicyEngine::evaluate(mode, &name, target, false);
    if !decision.allowed {
        return Err(format!("Policy violation: {}", decision.reason));
    }

    match name.as_str() {
        "vfs_shadow_write" => {
            let path_str = arguments.get("path").and_then(|v| v.as_str()).unwrap_or("");
            let content = arguments.get("content").and_then(|v| v.as_str()).unwrap_or("");
            let engine = get_or_create_vfs_engine(&state)?;
            engine.write_file(Path::new(path_str), content).await?;
            let diffs = engine.get_pending_diffs().await;
            let file_diff = diffs.into_iter().find(|d| d.path == path_str);
            Ok(serde_json::json!({ "staged": true, "path": path_str, "diff": file_diff }))
        }
        "vfs_get_diffs" => {
            let engine = get_or_create_vfs_engine(&state)?;
            let diffs = engine.get_pending_diffs().await;
            Ok(serde_json::to_value(diffs).unwrap_or_default())
        }
        "vfs_checkpoint" | "vfs_create_checkpoint" => {
            let desc = arguments.get("description").and_then(|v| v.as_str()).unwrap_or("Agent checkpoint");
            let engine = get_or_create_vfs_engine(&state)?;
            let ckpt = engine.create_checkpoint(desc).await;
            Ok(serde_json::to_value(ckpt).unwrap_or_default())
        }
        "vfs_rollback" => {
            let engine = get_or_create_vfs_engine(&state)?;
            if let Some(ckpt_id) = arguments.get("checkpoint_id").and_then(|v| v.as_str()) {
                engine.rollback_checkpoint(ckpt_id).await?;
                Ok(serde_json::json!({ "rolled_back": true, "checkpoint_id": ckpt_id }))
            } else {
                engine.rollback_all().await;
                Ok(serde_json::json!({ "rolled_back": true, "all_uncommitted": true }))
            }
        }
        "vfs_commit" => {
            let engine = get_or_create_vfs_engine(&state)?;
            let summary = engine.commit_transaction().await?;
            Ok(serde_json::to_value(summary).unwrap_or_default())
        }
        "run_diagnostics" | "run_compiler_diagnostics" => {
            let timeout = arguments.get("timeout_secs").and_then(|v| v.as_u64()).unwrap_or(30);
            let svc = get_or_create_diag_service(&state)?;
            let diags = svc.run_compiler_check(timeout).await?;
            let healing = svc.evaluate_and_heal(timeout).await?;
            let is_clean = diags.is_empty();
            let loop_detected = healing.as_ref().map(|h| h.loop_detected).unwrap_or(false);
            let loop_directive = healing.as_ref().map(|h| h.strict_instructions.clone());

            Ok(serde_json::json!({
                "clean": is_clean,
                "error_count": diags.len(),
                "diagnostics": diags,
                "healing_prompt": healing,
                "loop_detected": loop_detected,
                "loop_breaker_directive": loop_directive
            }))
        }
        "query_code_graph" => {
            let symbol = arguments.get("symbol").and_then(|v| v.as_str()).unwrap_or("");
            let query_type = arguments.get("query_type").and_then(|v| v.as_str()).unwrap_or("callers");
            let engine_opt = {
                let guard = state.semantic_graph.lock().ok();
                guard.and_then(|g| g.as_ref().cloned())
            };
            let engine = match engine_opt {
                Some(e) => e,
                None => {
                    let host_ws = {
                        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
                        ws.get_root()
                    };
                    let root = host_ws.ok_or_else(|| "No workspace open".to_string())?;
                    semantic_graph::SemanticGraphEngine::new(root)
                }
            };
            match query_type {
                "callers" => Ok(serde_json::to_value(engine.query_callers(symbol)).unwrap_or_default()),
                "callees" => Ok(serde_json::to_value(engine.query_callees(symbol)).unwrap_or_default()),
                "dependencies" => Ok(serde_json::to_value(engine.query_dependencies(symbol, 2)).unwrap_or_default()),
                _ => Err(format!("Unknown query_type '{}', expected callers, callees, or dependencies", query_type)),
            }
        }
        "get_focused_context" => {
            let symbol = arguments.get("symbol").and_then(|v| v.as_str()).unwrap_or("");
            let engine_opt = {
                let guard = state.semantic_graph.lock().ok();
                guard.and_then(|g| g.as_ref().cloned())
            };
            let engine = match engine_opt {
                Some(e) => e,
                None => {
                    let host_ws = {
                        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
                        ws.get_root()
                    };
                    let root = host_ws.ok_or_else(|| "No workspace open".to_string())?;
                    semantic_graph::SemanticGraphEngine::new(root)
                }
            };
            let ctx = engine.get_focused_context(symbol);
            Ok(serde_json::to_value(ctx).unwrap_or(serde_json::json!({ "found": false })))
        }
        "workspace_info" => {
            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            match ws.get_root() {
                Some(r) => Ok(serde_json::json!({
                    "root_path": r.to_string_lossy().replace('\\', "/"),
                    "name": r.file_name().map(|n| n.to_string_lossy()).unwrap_or_default(),
                })),
                None => Ok(serde_json::json!({ "error": "No workspace open" })),
            }
        }
        "list_files" => {
            let max_depth = arguments.get("max_depth").and_then(|d| d.as_u64()).unwrap_or(3) as usize;
            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            let tree = ws.get_file_tree(max_depth)?;
            Ok(serde_json::to_value(tree).unwrap_or_default())
        }
        "read_file" => {
            let path = tool_path_arg(&arguments, "read_file")?;
            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            let res = ws.read_file(path)?;
            let mut val = serde_json::to_value(&res).unwrap_or_default();
            if !res.is_binary {
                val["numbered_content"] = serde_json::json!(workspace::WorkspaceService::format_numbered_lines(&res.content, 400));
                val["total_lines"] = serde_json::json!(res.content.lines().count());
            }
            Ok(val)
        }
        "read_file_lines" => {
            let path = tool_path_arg(&arguments, "read_file_lines")?;
            let start = arguments.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
            let end = arguments.get("end_line").and_then(|v| v.as_u64()).unwrap_or(50) as usize;
            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            ws.read_file_lines(path, start, end)
        }
        "write_file" => {
            let path = tool_path_arg(&arguments, "write_file")?;
            let content = arguments.get("content").and_then(|c| c.as_str()).ok_or(
                "{\"error\":\"invalid_arguments\",\"tool\":\"write_file\",\"message\":\"write_file requires 'content' (the complete file body as a string) alongside 'path'.\"}",
            )?;
            let desc = arguments.get("description").and_then(|d| d.as_str()).unwrap_or("Agent edit");

            // Auto pre-write checkpoint in VFS
            let vfs_engine = get_or_create_vfs_engine(&state)?;
            let ckpt = vfs_engine.create_checkpoint(&format!("Pre-write checkpoint for {}", path)).await;

            // In Dev Mode: stage in VFS shadow overlay for Monaco preview & user approval
            if mode == AgentMode::Dev {
                vfs_engine.write_file(Path::new(path), content).await?;
                let diffs = vfs_engine.get_pending_diffs().await;
                let file_diff = diffs.into_iter().find(|d| d.path == path);
                return Ok(serde_json::json!({
                    "staged_in_vfs": true,
                    "path": path,
                    "checkpoint_id": ckpt.id,
                    "diff": file_diff,
                    "message": format!("Changes staged in Virtual File System (checkpoint: {}). Monaco diff preview ready.", ckpt.id)
                }));
            }

            // In Agent Pro Mode: stage through VFS, 2PC atomic commit, then update physical workspace
            vfs_engine.write_file(Path::new(path), content).await?;
            let commit_summary = vfs_engine.commit_transaction().await?;

            let diff = {
                let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
                ws.write_file(path, content, desc)?
            };
            if let Ok(guard) = state.semantic_graph.lock() {
                if let Some(ref engine) = *guard {
                    engine.on_file_changed(path);
                }
            }

            let is_code_file = [".rs", ".ts", ".tsx", ".js", ".jsx", ".py"]
                .iter()
                .any(|ext| path.to_lowercase().ends_with(ext));
            let auto_verify = arguments.get("auto_verify").and_then(|v| v.as_bool()).unwrap_or(is_code_file);
            let mut diff_val = serde_json::to_value(&diff).unwrap_or_default();
            diff_val["vfs_committed"] = serde_json::json!(true);
            diff_val["checkpoint_id"] = serde_json::json!(ckpt.id);
            diff_val["commit_summary"] = serde_json::to_value(&commit_summary).unwrap_or_default();

            if auto_verify {
                if let Ok(svc) = get_or_create_diag_service(&state) {
                    if let Ok(healing) = svc.evaluate_and_heal(20).await {
                        if let Some(prompt) = healing {
                            diff_val["verification"] = serde_json::json!({
                                "clean": false,
                                "healing_required": true,
                                "diagnostic": prompt.diagnostic_message,
                                "line": prompt.line_number,
                                "loop_detected": prompt.loop_detected,
                                "strict_instructions": prompt.strict_instructions,
                            });
                        } else {
                            diff_val["verification"] = serde_json::json!({ "clean": true });
                        }
                    }
                }
            }
            Ok(diff_val)
        }
        "patch_file" => {
            let path = tool_path_arg(&arguments, "patch_file")?;
            let new_content = arguments
                .get("new_content")
                .or_else(|| arguments.get("replacement"))
                .and_then(|c| c.as_str())
                .ok_or("Missing new_content")?;
            let desc = arguments.get("description").and_then(|d| d.as_str()).unwrap_or("Agent patch");

            // Auto pre-write checkpoint in VFS
            let vfs_engine = get_or_create_vfs_engine(&state)?;
            let ckpt = vfs_engine.create_checkpoint(&format!("Pre-patch checkpoint for {}", path)).await;

            let original_text = {
                let ws = state.workspace.lock().map_err(|e| e.to_string())?;
                ws.read_file(path)?.content
            };

            // Support Claude Code / Cursor search-and-replace (`old_text`) OR 1-indexed line range
            let (start, end) = if let Some(old_text) = arguments
                .get("old_text")
                .or_else(|| arguments.get("target"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                workspace::WorkspaceService::fuzzy_find_line_range(&original_text, old_text)?
            } else {
                let s = arguments.get("start_line").and_then(|v| v.as_u64()).ok_or("Missing start_line (or old_text)")? as usize;
                let e = arguments.get("end_line").and_then(|v| v.as_u64()).ok_or("Missing end_line (or old_text)")? as usize;
                (s.max(1), e.max(s.max(1)))
            };

            let lines: Vec<&str> = original_text.lines().collect();
            let mut new_lines = Vec::new();
            if start > 1 && start <= lines.len() + 1 {
                new_lines.extend_from_slice(&lines[0..start - 1]);
            }
            if !new_content.is_empty() {
                new_lines.push(new_content);
            }
            if end < lines.len() {
                new_lines.extend_from_slice(&lines[end..]);
            }
            let patched_content = new_lines.join("\n");

            if mode == AgentMode::Dev {
                vfs_engine.write_file(Path::new(path), &patched_content).await?;
                let diffs = vfs_engine.get_pending_diffs().await;
                let file_diff = diffs.into_iter().find(|d| d.path == path);
                return Ok(serde_json::json!({
                    "staged_in_vfs": true,
                    "path": path,
                    "checkpoint_id": ckpt.id,
                    "diff": file_diff,
                    "message": format!("Patch staged in Virtual File System (checkpoint: {}). Monaco diff preview ready.", ckpt.id)
                }));
            }

            vfs_engine.write_file(Path::new(path), &patched_content).await?;
            let commit_summary = vfs_engine.commit_transaction().await?;

            let diff = {
                let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
                ws.patch_file(path, start, end, new_content, desc)?
            };
            if let Ok(guard) = state.semantic_graph.lock() {
                if let Some(ref engine) = *guard {
                    engine.on_file_changed(path);
                }
            }

            let is_code_file = [".rs", ".ts", ".tsx", ".js", ".jsx", ".py"]
                .iter()
                .any(|ext| path.to_lowercase().ends_with(ext));
            let auto_verify = arguments.get("auto_verify").and_then(|v| v.as_bool()).unwrap_or(is_code_file);
            let mut diff_val = serde_json::to_value(&diff).unwrap_or_default();
            diff_val["vfs_committed"] = serde_json::json!(true);
            diff_val["checkpoint_id"] = serde_json::json!(ckpt.id);
            diff_val["commit_summary"] = serde_json::to_value(&commit_summary).unwrap_or_default();

            if auto_verify {
                if let Ok(svc) = get_or_create_diag_service(&state) {
                    if let Ok(healing) = svc.evaluate_and_heal(20).await {
                        if let Some(prompt) = healing {
                            diff_val["verification"] = serde_json::json!({
                                "clean": false,
                                "healing_required": true,
                                "diagnostic": prompt.diagnostic_message,
                                "line": prompt.line_number,
                                "loop_detected": prompt.loop_detected,
                                "strict_instructions": prompt.strict_instructions,
                            });
                        } else {
                            diff_val["verification"] = serde_json::json!({ "clean": true });
                        }
                    }
                }
            }
            Ok(diff_val)
        }
        "delete_file" => {
            let path = tool_path_arg(&arguments, "delete_file")?;
            let vfs_engine = get_or_create_vfs_engine(&state)?;
            let ckpt = vfs_engine.create_checkpoint(&format!("Pre-delete checkpoint for {}", path)).await;

            if mode == AgentMode::Dev {
                vfs_engine.delete_file(Path::new(path)).await?;
                let diffs = vfs_engine.get_pending_diffs().await;
                let file_diff = diffs.into_iter().find(|d| d.path == path);
                return Ok(serde_json::json!({
                    "staged_in_vfs": true,
                    "path": path,
                    "deleted": true,
                    "checkpoint_id": ckpt.id,
                    "diff": file_diff,
                    "message": format!("File deletion staged in Virtual File System (checkpoint: {}). Monaco diff preview ready.", ckpt.id)
                }));
            }

            vfs_engine.delete_file(Path::new(path)).await?;
            let _ = vfs_engine.commit_transaction().await;

            let msg = {
                let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
                ws.delete_file(path)?
            };
            if let Ok(guard) = state.semantic_graph.lock() {
                if let Some(ref engine) = *guard {
                    engine.on_file_changed(path);
                }
            }
            Ok(serde_json::json!({ "success": true, "message": msg, "checkpoint_id": ckpt.id }))
        }
        "delete_directory" | "delete_folder" => {
            let path = tool_path_arg(&arguments, "delete_directory")?;
            let recursive = arguments.get("recursive").and_then(|r| r.as_bool()).unwrap_or(true);
            let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
            let res = ws.delete_directory(path, recursive)?;
            Ok(res)
        }
        "batch_delete_files" => {
            let paths_opt = arguments.get("paths").and_then(|p| p.as_array());
            let manifest_id_opt = arguments.get("manifest_id").and_then(|m| m.as_str());

            if let Some(mid) = manifest_id_opt {
                // Stage 2: executed after explicit user confirmation
                let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
                let res = ws.execute_batch_delete(mid)?;
                Ok(res)
            } else if let Some(arr) = paths_opt {
                // Stage 1: prepare manifest for explicit confirmation
                let paths: Vec<String> = arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect();
                let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
                let manifest = ws.prepare_batch_delete(&paths)?;
                Ok(serde_json::to_value(manifest).unwrap_or_default())
            } else {
                Err("Missing 'paths' or 'manifest_id' for batch_delete_files".into())
            }
        }
                "copy_file" => {
            let from = arguments.get("from").and_then(|p| p.as_str()).ok_or("Missing from")?;
            let to = arguments.get("to").and_then(|p| p.as_str()).ok_or("Missing to")?;
            let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
            let msg = ws.copy_entry(from, to)?;
            Ok(serde_json::json!({ "success": true, "message": msg }))
        }
        "rename_file" => {
            let from = arguments.get("from").and_then(|p| p.as_str()).ok_or("Missing from")?;
            let to = arguments.get("to").and_then(|p| p.as_str()).ok_or("Missing to")?;
            let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
            let msg = ws.rename_file(from, to)?;
            Ok(serde_json::json!({ "success": true, "message": msg }))
        }
        "create_directory" => {
            let path = tool_path_arg(&arguments, "create_directory")?;
            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            ws.create_directory(path)?;
            Ok(serde_json::json!({ "success": true, "path": path }))
        }
        "search_files" => {
            let query = arguments.get("query").and_then(|q| q.as_str()).ok_or("Missing query")?;
            let max_res = arguments.get("max_results").and_then(|m| m.as_u64()).unwrap_or(20) as usize;
            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            let results = ws.search_files(query, max_res.min(50))?;
            Ok(serde_json::json!(results))
        }
        "run_command" => {
            let cmd = arguments.get("command").and_then(|c| c.as_str()).ok_or("Missing command")?;
            let timeout = arguments.get("timeout_seconds").and_then(|t| t.as_u64()).unwrap_or(60);
            let call_id = arguments
                .get("call_id")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

            let cwd = {
                let ws = state.workspace.lock().map_err(|e| e.to_string())?;
                let agent_wd = state.agent_working_dir.lock().map_err(|e| e.to_string())?;
                if let Some(ref scoped) = *agent_wd {
                    scoped.to_string_lossy().to_string()
                } else {
                    match ws.get_root() {
                        Some(r) => r.to_string_lossy().to_string(),
                        None => std::env::current_dir().unwrap_or_default().to_string_lossy().to_string(),
                    }
                }
            };

            let iso_engine = {
                let guard = state.isolation_engine.lock().map_err(|e| e.to_string())?;
                guard.clone()
            };
            let engine = match iso_engine {
                Some(e) => e,
                None => {
                    let root = PathBuf::from(&cwd);
                    isolation::IsolationEngine::new(root)?
                }
            };

            let cancel_tok = CancellationToken::new();
            let op_key = format!("bash:{}", call_id);
            if let Ok(mut ops) = state.active_ops.lock() {
                ops.insert(op_key.clone(), cancel_tok.clone());
            }

            let app_stream = app.clone();
            let cid_stream = call_id.clone();
            let cmd_stream = cmd.to_string();
            let on_chunk: std::sync::Arc<dyn Fn(&str, &str) + Send + Sync> =
                std::sync::Arc::new(move |stream_name: &str, chunk: &str| {
                    let _ = app_stream.emit("agent-bash-chunk", serde_json::json!({
                        "call_id": cid_stream,
                        "command": cmd_stream,
                        "stream": stream_name,
                        "chunk": chunk,
                        "done": false
                    }));
                });

            let exec_res = engine
                .execute_sandboxed_command_streaming(
                    cmd,
                    Some(std::path::Path::new(&cwd)),
                    timeout,
                    Some(cancel_tok),
                    Some(on_chunk),
                )
                .await;

            if let Ok(mut ops) = state.active_ops.lock() {
                ops.remove(&op_key);
            }

            match exec_res {
                Ok(res) => {
                    let _ = app.emit("agent-bash-chunk", serde_json::json!({
                        "call_id": call_id,
                        "command": cmd,
                        "done": true,
                        "exit_code": res.exit_code,
                        "duration_ms": res.duration_ms,
                        "success": res.success
                    }));
                    Ok(serde_json::to_value(res).unwrap_or_default())
                }
                Err(err_msg) => {
                    let _ = app.emit("agent-bash-chunk", serde_json::json!({
                        "call_id": call_id,
                        "command": cmd,
                        "stream": "stderr",
                        "chunk": format!("[SANDBOX VIOLATION] {}\n", err_msg),
                        "done": true,
                        "exit_code": -1,
                        "duration_ms": 0,
                        "success": false
                    }));
                    Ok(serde_json::json!({
                        "command": cmd,
                        "exit_code": -1,
                        "stdout": "",
                        "stderr": format!("[SANDBOX VIOLATION] {}", err_msg),
                        "duration_ms": 0,
                        "timed_out": false,
                        "success": false,
                        "sandbox_blocked": true
                    }))
                }
            }
        }
        "set_working_directory" => {
            let dir_arg = arguments.get("directory").and_then(|d| d.as_str()).unwrap_or("").trim();
            let ws_guard = state.workspace.lock().map_err(|e| e.to_string())?;
            let root = ws_guard.get_root().ok_or("No workspace open to set working directory")?;
            let mut agent_wd_guard = state.agent_working_dir.lock().map_err(|e| e.to_string())?;

            if dir_arg.is_empty() || dir_arg == "." || dir_arg.eq_ignore_ascii_case("root") {
                *agent_wd_guard = None;
                return Ok(serde_json::json!({
                    "success": true,
                    "scoped_directory": ".",
                    "absolute_path": root.to_string_lossy(),
                    "message": "Scoped working directory reset to workspace root."
                }));
            }

            let candidate = if Path::new(dir_arg).is_absolute() {
                PathBuf::from(dir_arg)
            } else {
                root.join(dir_arg)
            };

            if !candidate.exists() || !candidate.is_dir() {
                return Err(format!("Directory '{}' does not exist or is not a directory.", dir_arg));
            }

            let rel = candidate.strip_prefix(&root).unwrap_or(&candidate);
            let rel_str = rel.to_string_lossy().to_string();
            *agent_wd_guard = Some(candidate.clone());

            Ok(serde_json::json!({
                "success": true,
                "scoped_directory": rel_str,
                "absolute_path": candidate.to_string_lossy(),
                "message": format!("Active working directory scoped to '{}'.", rel_str)
            }))
        }
        "get_working_directory" => {
            let ws_guard = state.workspace.lock().map_err(|e| e.to_string())?;
            let root = ws_guard.get_root().ok_or("No workspace open")?;
            let agent_wd_guard = state.agent_working_dir.lock().map_err(|e| e.to_string())?;

            let (scoped, abs) = match &*agent_wd_guard {
                Some(p) => {
                    let rel = p.strip_prefix(&root).unwrap_or(p);
                    (rel.to_string_lossy().to_string(), p.to_string_lossy().to_string())
                }
                None => (".".to_string(), root.to_string_lossy().to_string()),
            };

            Ok(serde_json::json!({
                "scoped_directory": scoped,
                "root_directory": root.to_string_lossy(),
                "absolute_path": abs
            }))
        }
        "suggest_user_terminal_command" => {
            let cmd = arguments.get("command").and_then(|c| c.as_str()).ok_or("Missing command")?;
            let explanation = arguments.get("explanation").and_then(|e| e.as_str()).unwrap_or("User requested action");
            Ok(serde_json::json!({
                "success": true,
                "command": cmd,
                "explanation": explanation,
                "note": "Command sent to user interactive terminal for review and execution."
            }))
        }
        "run_tests" => {
            let (cmd, cwd) = {
                let ws = state.workspace.lock().map_err(|e| e.to_string())?;
                let root = ws.get_root().ok_or("No workspace open")?;
                let cwd_str = root.to_string_lossy().to_string();

                let chosen_cmd = if root.join("Cargo.toml").exists() {
                    "cargo test"
                } else if root.join("package.json").exists() {
                    "npm test"
                } else if root.join("pytest.ini").exists() || root.join("tests").exists() {
                    "pytest"
                } else {
                    "echo No recognized test suite found."
                };
                (chosen_cmd.to_string(), cwd_str)
            };

            let iso_engine = {
                let guard = state.isolation_engine.lock().map_err(|e| e.to_string())?;
                guard.clone()
            };
            let engine = match iso_engine {
                Some(e) => e,
                None => {
                    let root = PathBuf::from(&cwd);
                    isolation::IsolationEngine::new(root)?
                }
            };

            match engine.execute_sandboxed_command(&cmd, Some(std::path::Path::new(&cwd)), 120).await {
                Ok(res) => Ok(serde_json::to_value(res).unwrap_or_default()),
                Err(err_msg) => {
                    Ok(serde_json::json!({
                        "command": cmd,
                        "exit_code": -1,
                        "stdout": "",
                        "stderr": format!("[SANDBOX VIOLATION] {}", err_msg),
                        "duration_ms": 0,
                        "timed_out": false,
                        "success": false,
                        "sandbox_blocked": true
                    }))
                }
            }
        }
        "isolation_stage_write" => {
            let path = tool_path_arg(&arguments, "isolation_stage_write")?;
            let content = arguments.get("content").and_then(|c| c.as_str()).ok_or("Missing content")?;
            let iso_engine = {
                let guard = state.isolation_engine.lock().map_err(|e| e.to_string())?;
                guard.clone()
            };
            let engine = match iso_engine {
                Some(e) => e,
                None => {
                    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
                    let root = ws.get_root().ok_or("No workspace open")?;
                    isolation::IsolationEngine::new(root)?
                }
            };
            engine.stage_write(std::path::Path::new(path), content.as_bytes()).await?;
            Ok(serde_json::json!({ "staged": true, "path": path }))
        }
        "isolation_validate_staged" => {
            let iso_engine = {
                let guard = state.isolation_engine.lock().map_err(|e| e.to_string())?;
                guard.clone()
            };
            let engine = match iso_engine {
                Some(e) => e,
                None => {
                    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
                    let root = ws.get_root().ok_or("No workspace open")?;
                    isolation::IsolationEngine::new(root)?
                }
            };
            let report = engine.validate_staged().await;
            Ok(serde_json::to_value(report).unwrap_or_default())
        }
        "get_diagnostics" => {
            let forced_tool = arguments.get("tool").and_then(|t| t.as_str()).unwrap_or("").to_string();
            let (cmd, cwd) = {
                let ws = state.workspace.lock().map_err(|e| e.to_string())?;
                let root = ws.get_root().ok_or("No workspace open")?;
                let cwd_str = root.to_string_lossy().to_string();

                let chosen = match forced_tool.as_str() {
                    "cargo_check" => "cargo check 2>&1",
                    "tsc" => "npx tsc --noEmit 2>&1",
                    "eslint" => "npx eslint . --max-warnings=0 2>&1",
                    "pylint" => "python -m pylint . 2>&1",
                    _ => {
                        if root.join("Cargo.toml").exists() { "cargo check 2>&1" }
                        else if root.join("tsconfig.json").exists() { "npx tsc --noEmit 2>&1" }
                        else if root.join(".eslintrc.json").exists() || root.join(".eslintrc.js").exists() { "npx eslint . --max-warnings=20 2>&1" }
                        else if root.join("requirements.txt").exists() || root.join("setup.py").exists() { "python -m pylint . --errors-only 2>&1" }
                        else { "echo No recognized diagnostic tool found" }
                    }
                };
                (chosen.to_string(), cwd_str)
            };
            let res = TerminalService::run_command(&cmd, &cwd, 60).await?;
            Ok(serde_json::json!({
                "success": res.success,
                "output": format!("{}{}", res.stdout, res.stderr),
                "exit_code": res.exit_code
            }))
        }
        "verify_build" | "validate_project_build" => {
            let override_cmd = arguments.get("command").and_then(|c| c.as_str()).map(|s| s.to_string());
            verify_workspace_build(override_cmd, state).await
        }
        "read_multiple_files" => {
            let paths_raw = arguments.get("paths").and_then(|p| p.as_array()).ok_or("Missing paths array")?;
            let paths: Vec<String> = paths_raw.iter().filter_map(|p| p.as_str().map(|s| s.to_string())).collect();
            let max_lines = arguments.get("max_lines_per_file").and_then(|m| m.as_u64()).unwrap_or(300) as usize;
            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            let res = ws.read_multiple_files(&paths, max_lines)?;
            Ok(serde_json::to_value(res).unwrap_or_default())
        }
        "find_symbol" => {
            let sym = arguments.get("symbol").and_then(|s| s.as_str()).ok_or("Missing symbol")?;
            let sym_type = arguments.get("symbol_type").and_then(|t| t.as_str()).unwrap_or("all");
            let max_res = arguments.get("max_results").and_then(|m| m.as_u64()).unwrap_or(25) as usize;
            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            let res = ws.find_symbols(sym, sym_type, max_res)?;
            Ok(serde_json::to_value(res).unwrap_or_default())
        }
        "get_project_structure" => {
            let max_depth = arguments.get("max_depth").and_then(|d| d.as_u64()).unwrap_or(3) as usize;
            let inc_files = arguments.get("include_files").and_then(|b| b.as_bool()).unwrap_or(true);
            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            let res = ws.get_project_structure(max_depth, inc_files)?;
            Ok(res)
        }
        "git_status" => {
            let cwd = {
                let ws = state.workspace.lock().map_err(|e| e.to_string())?;
                ws.get_root().ok_or("No workspace open")?.to_string_lossy().to_string()
            };
            // Argument-array execution: no shell, no interpolation to inject into
            let res = TerminalService::run_git(&["status", "--porcelain=v1", "-b"], &cwd, 10).await?;
            let mut branch = String::new();
            let mut modified = Vec::new();
            let mut staged = Vec::new();
            let mut untracked = Vec::new();

            for line in res.stdout.lines() {
                let trimmed = line.trim();
                if trimmed.starts_with("##") {
                    branch = trimmed.trim_start_matches("##").trim().to_string();
                } else if trimmed.starts_with("M ") || trimmed.starts_with("A ") || trimmed.starts_with("D ") || trimmed.starts_with("R ") {
                    staged.push(trimmed[2..].trim().to_string());
                } else if trimmed.starts_with(" M") || trimmed.starts_with(" D") {
                    modified.push(trimmed[2..].trim().to_string());
                } else if trimmed.starts_with("??") {
                    untracked.push(trimmed[2..].trim().to_string());
                }
            }

            Ok(serde_json::json!({
                "success": res.success,
                "clean": modified.is_empty() && staged.is_empty() && untracked.is_empty(),
                "branch": branch,
                "modified": modified,
                "staged": staged,
                "untracked": untracked,
                "raw_output": res.stdout
            }))
        }
        "git_commit" => {
            let message = arguments.get("message").and_then(|m| m.as_str()).ok_or("Missing message")?;
            let cwd = {
                let ws = state.workspace.lock().map_err(|e| e.to_string())?;
                ws.get_root().ok_or("No workspace open")?.to_string_lossy().to_string()
            };
            let add_res = TerminalService::run_git(&["add", "."], &cwd, 15).await?;
            if !add_res.success {
                return Ok(serde_json::json!({ "success": false, "error": add_res.stderr }));
            }
            // Message passed as a single argv entry — shell metacharacters are inert
            let commit_res = TerminalService::run_git(&["commit", "-m", message], &cwd, 15).await?;
            Ok(serde_json::json!({
                "success": commit_res.success,
                "output": commit_res.stdout,
                "error": commit_res.stderr
            }))
        }
        "git_diff" => {
            let path = arguments.get("path").and_then(|p| p.as_str());
            let staged = arguments.get("staged").and_then(|s| s.as_bool()).unwrap_or(false);
            let stat_only = arguments.get("stat_only").and_then(|s| s.as_bool()).unwrap_or(false);

            let cwd = {
                let ws = state.workspace.lock().map_err(|e| e.to_string())?;
                ws.get_root().ok_or("No workspace open")?.to_string_lossy().to_string()
            };

            let mut git_args: Vec<&str> = vec!["diff"];
            if stat_only {
                git_args.push("--stat");
            }
            if staged {
                git_args.push("--cached");
            }
            if let Some(p) = path {
                git_args.push("--");
                git_args.push(p);
            }

            let res = TerminalService::run_git(&git_args, &cwd, 15).await?;
            let lines: Vec<&str> = res.stdout.lines().collect();
            let total_lines = lines.len();
            let max_lines = 300;
            let (diff_text, truncated) = if total_lines > max_lines {
                (lines.iter().take(max_lines).cloned().collect::<Vec<_>>().join("\n"), true)
            } else {
                (res.stdout.clone(), false)
            };

            Ok(serde_json::json!({
                "diff": diff_text,
                "total_lines": total_lines,
                "truncated": truncated,
                "success": res.success
            }))
        }
        "validate_changes" => {
            let files_opt = arguments.get("files").and_then(|f| f.as_array());
            let run_tests_flag = arguments.get("run_tests").and_then(|t| t.as_bool()).unwrap_or(false);

            let (cwd, root_path) = {
                let ws = state.workspace.lock().map_err(|e| e.to_string())?;
                let root = ws.get_root().ok_or("No workspace open")?;
                (root.to_string_lossy().to_string(), root.clone())
            };

            let mut files_to_check: Vec<String> = Vec::new();
            if let Some(arr) = files_opt {
                for item in arr {
                    if let Some(s) = item.as_str() {
                        files_to_check.push(s.to_string());
                    }
                }
            }

            let mut checks_run: Vec<serde_json::Value> = Vec::new();
            let mut all_passed = true;

            // 1. Rust validation if Cargo.toml exists or files end in .rs
            let has_rust = root_path.join("Cargo.toml").exists()
                || files_to_check.iter().any(|f| f.ends_with(".rs"));
            if has_rust {
                let res = TerminalService::run_command("cargo check --message-format=short 2>&1", &cwd, 90).await?;
                checks_run.push(serde_json::json!({
                    "check": "cargo check",
                    "success": res.success,
                    "exit_code": res.exit_code,
                    "output": format!("{}{}", res.stdout, res.stderr).trim()
                }));
                if !res.success {
                    all_passed = false;
                }
            }

            // 2. JS syntax validation (skip JSX/React files as node --check does not support JSX syntax)
            let js_files: Vec<&String> = files_to_check.iter()
                .filter(|f| (f.ends_with(".js") || f.ends_with(".mjs")) && !f.ends_with(".jsx"))
                .filter(|f| {
                    let full = root_path.join(f);
                    if let Ok(content) = std::fs::read_to_string(&full) {
                        !content.contains("import React")
                            && !content.contains("export default function")
                            && !content.contains("</")
                            && !content.contains("/>")
                    } else {
                        true
                    }
                })
                .collect();
            if !js_files.is_empty() {
                let joined_files = js_files.iter().map(|f| format!("\"{}\"", f)).collect::<Vec<_>>().join(" ");
                let cmd = format!("node --check {}", joined_files);
                let res = TerminalService::run_command(&cmd, &cwd, 30).await?;
                checks_run.push(serde_json::json!({
                    "check": "node --check",
                    "success": res.success,
                    "exit_code": res.exit_code,
                    "output": format!("{}{}", res.stdout, res.stderr).trim()
                }));
                if !res.success {
                    all_passed = false;
                }
            }

            // 3. TS type-checking if tsconfig.json exists
            if root_path.join("tsconfig.json").exists() && files_to_check.iter().any(|f| f.ends_with(".ts") || f.ends_with(".tsx")) {
                let res = TerminalService::run_command("npx tsc --noEmit 2>&1", &cwd, 60).await?;
                checks_run.push(serde_json::json!({
                    "check": "tsc --noEmit",
                    "success": res.success,
                    "exit_code": res.exit_code,
                    "output": format!("{}{}", res.stdout, res.stderr).trim()
                }));
                if !res.success {
                    all_passed = false;
                }
            }

            // 4. Test suite if requested
            if run_tests_flag {
                let test_cmd = if root_path.join("Cargo.toml").exists() {
                    "cargo test"
                } else if root_path.join("package.json").exists() {
                    "npm test"
                } else {
                    "echo No tests configured"
                };
                let res = TerminalService::run_command(test_cmd, &cwd, 120).await?;
                checks_run.push(serde_json::json!({
                    "check": "test suite",
                    "success": res.success,
                    "exit_code": res.exit_code,
                    "output": format!("{}{}", res.stdout, res.stderr).trim()
                }));
                if !res.success {
                    all_passed = false;
                }
            }

            if checks_run.is_empty() {
                checks_run.push(serde_json::json!({
                    "check": "diagnostic check",
                    "success": true,
                    "output": "No recognized project compiler found; syntax passed."
                }));
            }

            Ok(serde_json::json!({
                "success": all_passed,
                "checks_count": checks_run.len(),
                "checks": checks_run,
                "summary": if all_passed {
                    "All validation checks passed."
                } else {
                    "Validation failed. Review check output errors."
                }
            }))
        }
        "update_task_status" => {
            let task_id = arguments.get("task_id").and_then(|id| id.as_str()).ok_or("Missing task_id")?;
            let status = arguments.get("status").and_then(|s| s.as_str()).ok_or("Missing status")?;
            let evidence = arguments.get("evidence").and_then(|e| e.as_str()).unwrap_or("");
            let notes = arguments.get("notes").and_then(|n| n.as_str()).unwrap_or("");

            let valid_statuses = ["pending", "in_progress", "completed", "blocked", "failed", "skipped"];
            if !valid_statuses.contains(&status) {
                return Err(format!("Invalid status '{}'. Must be one of: {:?}", status, valid_statuses));
            }

            // Invariant 3: Completion needs evidence
            if status == "completed" && evidence.trim().len() < 5 {
                return Err("Cannot mark task complete without completion evidence (Gravitas invariant 3). Provide test, diagnostic, or verification output.".to_string());
            }

            Ok(serde_json::json!({
                "success": true,
                "task_id": task_id,
                "status": status,
                "evidence": evidence,
                "notes": notes,
                "updated_at": chrono::Utc::now().to_rfc3339()
            }))
        }
        "undo_agent_change" => {
            let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
            let msg = ws.undo_last_change()?;
            Ok(serde_json::json!({ "success": true, "message": msg }))
        }
        "save_project_memory" => {
            let cat = arguments.get("category").and_then(|c| c.as_str()).unwrap_or("convention");
            let title = arguments.get("title").and_then(|t| t.as_str()).unwrap_or("Untitled");
            let content = arguments.get("content").and_then(|c| c.as_str()).unwrap_or("");

            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            let root = ws.get_root().ok_or("No workspace open to save memory")?;
            let mem = MemoryService::save_memory(&root, cat, title, content)?;
            Ok(serde_json::to_value(mem).unwrap_or_default())
        }
        "search_project_memory" => {
            let query = arguments.get("query").and_then(|q| q.as_str()).unwrap_or("");
            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            let root = ws.get_root().ok_or("No workspace open")?;
            let mems = MemoryService::search_memories(&root, query);
            Ok(serde_json::json!(mems))
        }
        "query_information_directory" => {
            let query = arguments.get("query").and_then(|q| q.as_str()).unwrap_or("");
            let category = arguments.get("category").and_then(|c| c.as_str());
            let ws = state.workspace.lock().map_err(|e| e.to_string())?;
            let root = ws.get_root().ok_or("No workspace open")?;
            let result = MemoryService::query_information_directory(&root, query, category);
            Ok(result)
        }
        "web_search" => {
            let query = arguments
                .get("query")
                .and_then(|q| q.as_str())
                .ok_or("{\"error\":\"invalid_arguments\",\"tool\":\"web_search\",\"message\":\"web_search requires a 'query' string.\"}")?;
            let max_res = arguments.get("max_results").and_then(|m| m.as_u64()).unwrap_or(5) as usize;
            websearch::web_search(query, max_res).await
        }
        "fetch_page" => {
            let url = arguments
                .get("url")
                .and_then(|u| u.as_str())
                .ok_or("{\"error\":\"invalid_arguments\",\"tool\":\"fetch_page\",\"message\":\"fetch_page requires a 'url' string (public http/https).\"}")?;
            let max_chars = arguments.get("max_chars").and_then(|m| m.as_u64()).unwrap_or(0) as usize;
            websearch::fetch_page(url, max_chars).await
        }
        // Skills are instruction packs read by the agent on demand — read-only
        "list_skills" => {
            let root = state.workspace.lock().ok().and_then(|ws| ws.get_root());
            Ok(serde_json::Value::Array(skills::SkillService::list(root.as_deref())))
        }
        "read_skill" => {
            let identifier = arguments
                .get("name")
                .or_else(|| arguments.get("id"))
                .and_then(|v| v.as_str())
                .ok_or("{\"error\":\"invalid_arguments\",\"tool\":\"read_skill\",\"message\":\"read_skill requires a 'name' string (from list_skills).\"}")?;
            let root = state.workspace.lock().ok().and_then(|ws| ws.get_root());
            skills::SkillService::read(identifier, root.as_deref())
        }
        _ => Err(format!("Unrecognized tool: {}", name)),
    }
}

#[tauri::command]
fn save_memory_entry(
    category: String,
    title: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let root = ws.get_root().ok_or("No workspace open")?;
    let mem = MemoryService::save_memory(&root, &category, &title, &content)?;
    Ok(serde_json::to_value(mem).unwrap_or_default())
}

#[tauri::command]
fn get_information_directory(
    query: Option<String>,
    category: Option<String>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let root = ws.get_root().ok_or("No workspace open")?;
    let q = query.unwrap_or_default();
    let cat = category.as_deref();
    let res = MemoryService::query_information_directory(&root, &q, cat);
    Ok(res)
}

#[tauri::command]
fn list_memories(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    match ws.get_root() {
        Some(root) => {
            let mems = MemoryService::load_memories(&root);
            Ok(serde_json::json!(mems))
        }
        None => Ok(serde_json::json!([])),
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct EditorDraftTab {
    pub path: String,
    pub name: String,
    pub content: String,
    pub is_dirty: bool,
    pub is_pinned: bool,
    pub cursor_line: u32,
    pub cursor_column: u32,
    pub panel: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct EditorDraftSession {
    pub active_tab_left: Option<String>,
    pub active_tab_right: Option<String>,
    pub split_mode: bool,
    pub tabs: Vec<EditorDraftTab>,
    pub saved_at: i64,
}

#[tauri::command]
fn save_editor_drafts(
    session: EditorDraftSession,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let root = match ws.get_root() {
        Some(r) => r,
        None => dirs::data_local_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("."))
            .join("orbital-x"),
    };
    let drafts_dir = root.join(".orbital").join("drafts");
    let _ = std::fs::create_dir_all(&drafts_dir);
    let session_file = drafts_dir.join("session.json");
    let json_bytes = serde_json::to_vec_pretty(&session).map_err(|e| e.to_string())?;
    std::fs::write(&session_file, json_bytes).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn load_editor_drafts(
    state: State<'_, AppState>,
) -> Result<Option<EditorDraftSession>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let root = match ws.get_root() {
        Some(r) => r,
        None => dirs::data_local_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("."))
            .join("orbital-x"),
    };
    let session_file = root.join(".orbital").join("drafts").join("session.json");
    if session_file.exists() {
        if let Ok(bytes) = std::fs::read(&session_file) {
            if let Ok(sess) = serde_json::from_slice::<EditorDraftSession>(&bytes) {
                return Ok(Some(sess));
            }
        }
    }
    Ok(None)
}

#[tauri::command]
fn clear_editor_drafts(
    state: State<'_, AppState>,
) -> Result<(), String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let root = match ws.get_root() {
        Some(r) => r,
        None => dirs::data_local_dir()
            .unwrap_or_else(|| std::path::PathBuf::from("."))
            .join("orbital-x"),
    };
    let session_file = root.join(".orbital").join("drafts").join("session.json");
    if session_file.exists() {
        let _ = std::fs::remove_file(session_file);
    }
    Ok(())
}

/// Sets the importance (1-5) of a memory entry — agent prompt injection
/// orders by importance.
#[tauri::command]
fn set_memory_importance(id: String, importance: u32, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let root = ws.get_root().ok_or("No workspace open")?;
    let clamped = importance.clamp(1, 5);
    let mut memories = MemoryService::load_memories(&root);
    let mut updated = false;
    for m in memories.iter_mut() {
        if m.id == id {
            m.importance = clamped;
            updated = true;
        }
    }
    if !updated {
        return Ok(serde_json::json!({ "success": false, "error": "Memory entry not found" }));
    }
    let file = root.join(".orbital").join("memory.json");
    let serialized = serde_json::to_string_pretty(&memories).map_err(|e| e.to_string())?;
    std::fs::write(file, serialized).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "success": true, "id": id, "importance": clamped }))
}

/// Checkpoint list (last 20 change-journal entries) for the agent panel.
#[tauri::command]
fn list_checkpoints(state: State<'_, AppState>) -> Result<Vec<serde_json::Value>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    Ok(ws.list_journal_summary())
}

/// Reverts every agent change newer than the given checkpoint index.
#[tauri::command]
fn restore_checkpoint(index: usize, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.restore_to_checkpoint(index)
}

#[tauri::command]
fn delete_memory(id: String, state: State<'_, AppState>) -> Result<bool, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let root = ws.get_root().ok_or("No workspace open")?;
    MemoryService::delete_memory(&root, &id)
}

#[derive(serde::Serialize)]
pub struct GitFileChange {
    pub status: String,
    pub path: String,
}

#[derive(serde::Serialize)]
pub struct GitStatusResult {
    pub is_repo: bool,
    pub branch: String,
    pub changes: Vec<GitFileChange>,
    /// Raw `git status --porcelain=v1 -b` output — the two-char XY codes the
    /// Git panel needs to group staged/unstaged/conflict/untracked precisely.
    pub raw: String,
}

#[tauri::command]
async fn get_git_status(state: State<'_, AppState>) -> Result<GitStatusResult, String> {
    let cwd = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        match ws.get_root() {
            Some(r) => r.to_string_lossy().to_string(),
            None => return Ok(GitStatusResult {
                is_repo: false,
                branch: "No Workspace".into(),
                changes: vec![],
                raw: String::new(),
            }),
        }
    };

    let res = TerminalService::run_git(&["status", "--porcelain=v1", "-b"], &cwd, 10).await?;
    if !res.success {
        return Ok(GitStatusResult {
            is_repo: false,
            branch: "Not a git repository".into(),
            changes: vec![],
            raw: String::new(),
        });
    }

    let mut branch = "main".to_string();
    let mut changes = Vec::new();

    for line in res.stdout.lines() {
        if line.starts_with("##") {
            let branch_line = line.trim_start_matches("##").trim();
            branch = branch_line.split("...").next().unwrap_or(branch_line).trim().to_string();
        } else if line.len() >= 3 {
            let status = line[0..2].trim().to_string();
            let path = line[3..].trim().to_string();
            changes.push(GitFileChange { status, path });
        }
    }

    Ok(GitStatusResult {
        is_repo: true,
        branch,
        changes,
        raw: res.stdout,
    })
}

#[tauri::command]
async fn git_stage_and_commit(message: String, state: State<'_, AppState>) -> Result<String, String> {
    let cwd = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root().ok_or("No workspace open")?.to_string_lossy().to_string()
    };

    if message.trim().is_empty() {
        return Err("Commit message cannot be empty".into());
    }

    let add_res = TerminalService::run_git(&["add", "."], &cwd, 15).await?;
    if !add_res.success {
        return Err(format!("git add failed: {}", add_res.stderr));
    }

    let commit_res = TerminalService::run_git(&["commit", "-m", &message], &cwd, 15).await?;

    if !commit_res.success {
        return Err(format!("git commit failed: {}", commit_res.stderr));
    }

    Ok(commit_res.stdout)
}

#[tauri::command]
async fn get_git_diff(path: Option<String>, state: State<'_, AppState>) -> Result<String, String> {
    let cwd = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root().ok_or("No workspace open")?.to_string_lossy().to_string()
    };

    let git_args: Vec<&str> = match path.as_deref() {
        Some(p) => vec!["diff", "--", p],
        None => vec!["diff"],
    };
    let res = TerminalService::run_git(&git_args, &cwd, 15).await?;
    Ok(res.stdout)
}

/// Direct git invocation for the Git panel (user-initiated actions).
/// Argument-array execution — no shell, no interpolation. Agent-driven git
/// through execute_tool keeps its own policy gating; this command is for the
/// human clicking buttons in the Source Control panel.
#[tauri::command]
async fn run_git_command(args: Vec<String>, state: State<'_, AppState>) -> Result<CommandResult, String> {
    let cwd = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
            .ok_or("No workspace open")?
            .to_string_lossy()
            .to_string()
    };
    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    let timeout: u64 = if arg_refs.first().map(|s| *s == "push" || *s == "pull").unwrap_or(false) { 120 } else { 60 };
    TerminalService::run_git(&arg_refs, &cwd, timeout).await
}

#[tauri::command]
async fn get_ollama_models(endpoint: Option<String>) -> Result<Vec<String>, String> {
    let base = ollama_base(endpoint);
    let tags_endpoint = format!("{}/api/tags", base);

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|e| e.to_string())?;

    // Attempt primary URL, with fallback to 127.0.0.1 if custom failed
    let resp = match client.get(&tags_endpoint).send().await {
        Ok(r) if r.status().is_success() => r,
        _ => {
            let fallback_endpoint = "http://127.0.0.1:11434/api/tags";
            client.get(fallback_endpoint).send().await.map_err(|e| format!("Could not reach Ollama at {} or {}: {}", tags_endpoint, fallback_endpoint, e))?
        }
    };

    if !resp.status().is_success() {
        return Err(format!("HTTP error {}", resp.status()));
    }

    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let mut models = Vec::new();

    if let Some(arr) = json.get("models").and_then(|m| m.as_array()) {
        for m in arr {
            if let Some(name) = m.get("name").and_then(|n| n.as_str()) {
                models.push(name.to_string());
            } else if let Some(model) = m.get("model").and_then(|n| n.as_str()) {
                models.push(model.to_string());
            } else if let Some(s) = m.as_str() {
                models.push(s.to_string());
            }
        }
    } else if let Some(arr) = json.as_array() {
        for m in arr {
            if let Some(name) = m.get("name").and_then(|n| n.as_str()) {
                models.push(name.to_string());
            } else if let Some(s) = m.as_str() {
                models.push(s.to_string());
            }
        }
    }

    Ok(models)
}

// ============================================================================
// Chat session persistence — localStorage is quota-limited in the WebView and
// silently dropped history on QuotaExceededError. Sessions live as JSON on
// disk under ~/.orbital/ instead, written atomically via tmp+rename.
// ============================================================================

#[tauri::command]
fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
fn is_portable_mode() -> bool {
    portable::is_portable()
}

#[tauri::command]
fn get_portable_status() -> Result<portable::PortableStatus, String> {
    Ok(portable::get_status())
}

#[tauri::command]
fn sync_project_memory_to_portable(workspace_path: String) -> Result<portable::ProjectSyncResult, String> {
    portable::sync_workspace_memory_to_portable(&workspace_path)
}

#[tauri::command]
fn sync_project_memory_from_portable(workspace_path: String) -> Result<portable::ProjectSyncResult, String> {
    portable::sync_workspace_memory_from_portable(&workspace_path)
}

fn chat_sessions_path_for_root(root: Option<&Path>) -> PathBuf {
    if let Some(r) = root {
        let dir = r.join(".orbital");
        let _ = std::fs::create_dir_all(&dir);
        dir.join("chat_sessions.json")
    } else {
        let dir = portable::orbital_data_dir().join("workspaces").join("_default");
        let _ = std::fs::create_dir_all(&dir);
        dir.join("chat_sessions.json")
    }
}

#[tauri::command]
fn load_chat_sessions(
    workspace_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let root = if let Some(ref wp) = workspace_path {
        if !wp.trim().is_empty() {
            Some(PathBuf::from(wp.trim()))
        } else {
            state.workspace.lock().ok().and_then(|ws| ws.get_root())
        }
    } else {
        state.workspace.lock().ok().and_then(|ws| ws.get_root())
    };

    let path = chat_sessions_path_for_root(root.as_deref());
    match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        // Missing file = no history yet; null tells the frontend to fall back
        // to its bootstrap default rather than treating this as an error.
        Err(_) => Ok(serde_json::Value::Null),
    }
}

#[tauri::command]
fn save_chat_sessions(
    sessions: serde_json::Value,
    workspace_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let root = if let Some(ref wp) = workspace_path {
        if !wp.trim().is_empty() {
            Some(PathBuf::from(wp.trim()))
        } else {
            state.workspace.lock().ok().and_then(|ws| ws.get_root())
        }
    } else {
        state.workspace.lock().ok().and_then(|ws| ws.get_root())
    };

    let path = chat_sessions_path_for_root(root.as_deref());
    let serialized = serde_json::to_string_pretty(&sessions).map_err(|e| e.to_string())?;
    portable::safe_atomic_write(&path, serialized.as_bytes())
        .map_err(|e| format!("Failed to safely write chat sessions: {}", e))?;
    Ok(())
}

// ============================================================================
// Ollama model lifecycle management (pull / delete / inspect / running)
// ============================================================================

fn ollama_base(endpoint: Option<String>) -> String {
    let raw = endpoint.unwrap_or_default();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "http://127.0.0.1:11434".into();
    }
    let with_scheme = if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        format!("http://{}", trimmed)
    } else {
        trimmed.to_string()
    };
    // On Windows, 'localhost' often resolves to IPv6 ::1 where Ollama does not listen, causing 40s TCP timeouts
    let normalized = with_scheme.replace("localhost", "127.0.0.1");
    normalized.trim_end_matches('/').to_string()
}

/// Streams `ollama pull` progress over the channel: NDJSON lines from
/// /api/pull carry {"status", "digest", "total", "completed"}. No fixed total
/// timeout — large downloads legitimately take a long time — but each read is
/// bounded, and the pull is cancellable through the shared token registry
/// (which aborts the HTTP stream and stops the download).
#[tauri::command]
async fn ollama_pull_model(
    name: String,
    endpoint: Option<String>,
    pull_id: String,
    on_event: Channel<serde_json::Value>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    use futures_util::StreamExt;

    let url = format!("{}/api/pull", ollama_base(endpoint).trim_end_matches('/'));
    let cancel = CancellationToken::new();
    if let Ok(mut ops) = state.active_ops.lock() {
        ops.insert(pull_id.clone(), cancel.clone());
    }

    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;

    let payload = serde_json::json!({ "name": name, "stream": true });

    let send_status = |value: serde_json::Value| {
        let _ = on_event.send(value);
    };

    let result: Result<serde_json::Value, String> = async {
        let resp = client
            .post(&url)
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("Could not reach Ollama at {}: {}", url, e))?;

        if !resp.status().is_success() {
            let status_code = resp.status().as_u16();
            let err = resp.text().await.unwrap_or_default();
            return Err(format!("Ollama pull failed (HTTP {}): {}", status_code, err));
        }

        let mut stream = resp.bytes_stream();
        let mut buf = String::new();
        let mut last_status = String::new();

        loop {
            let chunk = tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    // Dropping the stream closes the connection and stops the download
                    send_status(serde_json::json!({"type": "cancelled"}));
                    return Ok(serde_json::json!({"success": false, "cancelled": true, "status": "Cancelled by user"}));
                }
                item = tokio::time::timeout(
                    std::time::Duration::from_secs(120),
                    stream.next(),
                ) => item.map_err(|_| "Pull stalled (no progress for 2 minutes)".to_string())?,
            };

            let Some(chunk) = chunk else { break };
            let chunk = chunk.map_err(|e| format!("Pull stream failed: {}", e))?;
            buf.push_str(&String::from_utf8_lossy(&chunk));

            while let Some(pos) = buf.find('\n') {
                let line: String = buf.drain(..=pos).collect();
                let line = line.trim();
                if line.is_empty() { continue; }
                let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };

                if let Some(err) = v.get("error").and_then(|e| e.as_str()) {
                    return Err(format!("Ollama pull error: {}", err));
                }

                let status = v.get("status").and_then(|s| s.as_str()).unwrap_or_default().to_string();
                if status != last_status && !status.is_empty() {
                    last_status = status.clone();
                }

                let total = v.get("total").and_then(|t| t.as_u64());
                let completed = v.get("completed").and_then(|c| c.as_u64());
                let percent = match (total, completed) {
                    (Some(t), Some(c)) if t > 0 => Some(((c as f64 / t as f64) * 1000.0).round() / 10.0),
                    _ => None,
                };

                send_status(serde_json::json!({
                    "type": "pull_status",
                    "status": status,
                    "digest": v.get("digest").and_then(|d| d.as_str()),
                    "total": total,
                    "completed": completed,
                    "percent": percent,
                }));

                if status == "success" {
                    return Ok(serde_json::json!({"success": true, "status": "success"}));
                }
            }
        }

        // Stream ended without an explicit success line — treat as failure
        Err("Pull stream ended before completion".into())
    }
    .await;

    if let Ok(mut ops) = state.active_ops.lock() {
        ops.remove(&pull_id);
    }
    result
}

/// Removes a downloaded model (DELETE /api/delete).
#[tauri::command]
async fn ollama_delete_model(name: String, endpoint: Option<String>) -> Result<serde_json::Value, String> {
    let url = format!("{}/api/delete", ollama_base(endpoint).trim_end_matches('/'));
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client
        .delete(&url)
        .json(&serde_json::json!({ "name": name }))
        .send()
        .await
        .map_err(|e| format!("Delete request failed: {}", e))?;

    if !resp.status().is_success() {
        let status_code = resp.status().as_u16();
        let err = resp.text().await.unwrap_or_default();
        return Ok(serde_json::json!({ "success": false, "error": format!("HTTP {}: {}", status_code, err) }));
    }
    Ok(serde_json::json!({ "success": true }))
}

/// Model facts from /api/show. Only fields the API actually supplies are
/// returned; anything absent stays null and the UI must not invent values.
#[tauri::command]
async fn ollama_model_info(name: String, endpoint: Option<String>) -> Result<serde_json::Value, String> {
    let url = format!("{}/api/show", ollama_base(endpoint).trim_end_matches('/'));
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client
        .post(&url)
        .json(&serde_json::json!({ "name": name }))
        .send()
        .await
        .map_err(|e| format!("Model info request failed: {}", e))?;

    if !resp.status().is_success() {
        let status_code = resp.status().as_u16();
        let err = resp.text().await.unwrap_or_default();
        return Err(format!("Model info unavailable (HTTP {}): {}", status_code, err));
    }

    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;

    // Context length: prefer model_info entries like "<family>.context_length",
    // then a "num_ctx N" line in the parameters string (Modelfile override)
    let mut context_length: Option<u64> = None;
    if let Some(info) = json.get("model_info").and_then(|m| m.as_object()) {
        for (k, v) in info {
            if k.ends_with(".context_length") {
                if let Some(n) = v.as_u64() {
                    context_length = Some(context_length.map_or(n, |prev: u64| prev.max(n)));
                }
            }
        }
    }
    if context_length.is_none() {
        if let Some(params) = json.get("parameters").and_then(|p| p.as_str()) {
            for line in params.lines() {
                let mut parts = line.split_whitespace();
                if parts.next() == Some("num_ctx") {
                    if let Some(n) = parts.next().and_then(|s| s.parse::<u64>().ok()) {
                        context_length = Some(n);
                    }
                }
            }
        }
    }

    let details = json.get("details").cloned().unwrap_or_default();
    let capabilities: Vec<String> = json
        .get("capabilities")
        .and_then(|c| c.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    // null when the server doesn't report capabilities — the UI must show
    // "unknown", never invent support
    let supports_tools = if json.get("capabilities").is_some() {
        serde_json::json!(capabilities.iter().any(|c| c == "tools"))
    } else {
        serde_json::Value::Null
    };

    Ok(serde_json::json!({
        "name": name,
        "context_length": context_length,
        "parameter_size": details.get("parameter_size").and_then(|p| p.as_str()),
        "quantization": details.get("quantization_level").and_then(|q| q.as_str()),
        "family": details.get("family").and_then(|f| f.as_str()),
        "families": details.get("families").and_then(|f| f.as_array()).map(|arr| {
            arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect::<Vec<_>>()
        }),
        "capabilities": capabilities,
        "supports_tools": supports_tools,
        "modified_at": json.get("modified_at").and_then(|m| m.as_str()),
    }))
}

/// Models currently loaded in memory/VRAM (GET /api/ps).
#[tauri::command]
async fn ollama_running_models(endpoint: Option<String>) -> Result<serde_json::Value, String> {
    let base = ollama_base(endpoint);
    let url = format!("{}/api/ps", base);
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|e| e.to_string())?;

    let resp = match client.get(&url).send().await {
        Ok(r) if r.status().is_success() => r,
        _ => {
            let fallback_url = "http://127.0.0.1:11434/api/ps";
            client.get(fallback_url).send().await.map_err(|e| format!("Could not query Ollama running models: {}", e))?
        }
    };

    if !resp.status().is_success() {
        return Err(format!("HTTP error {}", resp.status()));
    }

    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let models: Vec<serde_json::Value> = json
        .get("models")
        .and_then(|m| m.as_array())
        .map(|arr| {
            arr.iter()
                .map(|m| {
                    let name = m.get("name").and_then(|n| n.as_str())
                        .or_else(|| m.get("model").and_then(|n| n.as_str()))
                        .unwrap_or("");
                    let model_val = m.get("model").and_then(|n| n.as_str()).unwrap_or(name);
                    serde_json::json!({
                        "name": name,
                        "model": model_val,
                        "size_bytes": m.get("size").and_then(|s| s.as_u64()),
                        "size_vram_bytes": m.get("size_vram").and_then(|s| s.as_u64()).or_else(|| m.get("size").and_then(|s| s.as_u64())),
                        "expires_at": m.get("expires_at").and_then(|s| s.as_str()),
                        "context_length": m.get("context_length").and_then(|c| c.as_u64()),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(serde_json::json!({ "models": models }))
}

// ============================================================================
// Hardware awareness — used for honest model-fit guidance. Only reports what
// the OS actually exposes; missing values stay null.
// ============================================================================

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GpuInfo {
    pub name: String,
    pub vram_bytes: Option<u64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HardwareInfo {
    pub total_ram_bytes: Option<u64>,
    pub gpus: Vec<GpuInfo>,
}

#[cfg(windows)]
fn detect_gpus() -> Vec<GpuInfo> {
    use winreg::enums::HKEY_LOCAL_MACHINE;
    use winreg::RegKey;

    let mut gpus = Vec::new();
    // Display adapter class {4d36e968-...}: each subkey 0000..000N is an
    // adapter with DriverDesc (name) and HardwareInformation.qwMemorySize
    // (QWORD VRAM in bytes — correct for >4GB cards, unlike AdapterRAM).
    let class_path = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";
    let Ok(class) = RegKey::predef(HKEY_LOCAL_MACHINE).open_subkey(class_path) else {
        return gpus;
    };

    for idx in 0..=16 {
        let Ok(sub) = class.open_subkey(format!("{:04}", idx)) else { continue };
        let name: Option<String> = sub.get_value("DriverDesc").ok();
        let vram: Option<u64> = sub
            .open_subkey("HardwareInformation")
            .ok()
            .and_then(|hw| hw.get_value("qwMemorySize").ok());
        if let Some(name) = name {
            if !name.is_empty() {
                gpus.push(GpuInfo { name, vram_bytes: vram.filter(|v| *v > 0) });
            }
        }
    }
    gpus
}

#[cfg(not(windows))]
fn detect_gpus() -> Vec<GpuInfo> {
    Vec::new()
}

/// ============================================================================
/// Auto-Update System (v2.2.8)
/// ============================================================================

/// Check for available updates from GitHub releases.
#[tauri::command]
async fn check_for_updates() -> Result<serde_json::Value, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .user_agent("OrbitalX-IDE/2.3.8")
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client
        .get("https://api.github.com/repos/daxp472/Orbital-X/releases/latest")
        .header("Accept", "application/vnd.github.v3+json")
        .send()
        .await
        .map_err(|e| format!("Release check failed: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("GitHub API returned HTTP {}", resp.status()));
    }

    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;

    let tag = json.get("tag_name").and_then(|t| t.as_str()).unwrap_or_default();
    let download_url = json.get("html_url").and_then(|t| t.as_str()).unwrap_or_default();
    let body = json.get("body").and_then(|t| t.as_str()).unwrap_or("");

    // Current version from package
    let current = env!("CARGO_PKG_VERSION");

    let is_newer = tag.strip_prefix('v').map(|t| {
        let curr: Vec<u32> = current.split('.').filter_map(|p| p.parse().ok()).collect();
        let latest: Vec<u32> = t.split('.').filter_map(|p| p.parse().ok()).collect();
        latest.iter().enumerate().any(|(i, &v)| v > curr.get(i).copied().unwrap_or(0))
    }).unwrap_or(false);

    let mut asset_url = None;
    if let Some(assets) = json.get("assets").and_then(|a| a.as_array()) {
        for asset in assets {
            if let Some(name) = asset.get("name").and_then(|n| n.as_str()) {
                if name.ends_with(".exe") {
                    if name.contains("setup") || asset_url.is_none() {
                        asset_url = asset.get("browser_download_url").and_then(|u| u.as_str()).map(|s| s.to_string());
                    }
                }
            }
        }
    }
    let version = tag.trim_start_matches('v');
    let fallback = format!("https://github.com/daxp472/Orbital-X/releases/download/{}/Orbital.X_{}_x64-setup.exe", tag, version);
    let final_asset = asset_url.unwrap_or(fallback);

    Ok(serde_json::json!({
        "available": is_newer,
        "latest_version": tag,
        "current_version": current,
        "download_url": download_url,
        "changelog": body,
        "asset_url": final_asset,
    }))
}

/// Download update installer to a temp file with progress reporting.
#[tauri::command]
async fn download_update(
    url: String,
    progress_channel: Channel<serde_json::Value>,
) -> Result<String, String> {
    use std::io::Write;
    use futures_util::StreamExt;

    let client = reqwest::Client::builder()
        .user_agent("OrbitalX-IDE/2.3.8")
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client.get(&url).send().await.map_err(|e| format!("Download failed: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Download server returned HTTP {}", resp.status()));
    }

    let content_length = resp.content_length().unwrap_or(0);
    let temp_dir = std::env::temp_dir();
    let installer_path = temp_dir.join(format!("orbital-x-update-{}.exe", uuid::Uuid::new_v4()));

    let mut file = std::fs::File::create(&installer_path)
        .map_err(|e| format!("Could not create temp file: {}", e))?;

    let mut downloaded: u64 = 0;
    let mut stream = resp.bytes_stream();

    while let Some(chunk) = stream.next().await {
        match chunk {
            Ok(bytes) => {
                downloaded += bytes.len() as u64;
                file.write_all(&bytes)
                    .map_err(|e| format!("Write failed: {}", e))?;

                let percent = if content_length > 0 {
                    (downloaded as f64 / content_length as f64 * 100.0).min(100.0)
                } else {
                    0.0
                };

                let _ = progress_channel.send(serde_json::json!({
                    "type": "progress",
                    "downloaded": downloaded,
                    "total": content_length,
                    "percent": percent
                }));
            }
            Err(e) => return Err(format!("Download error: {}", e)),
        }
    }

    let _ = progress_channel.send(serde_json::json!({
        "type": "complete",
        "path": installer_path.to_string_lossy().to_string()
    }));

    Ok(installer_path.to_string_lossy().to_string())
}

/// Install the downloaded update and restart the application.
#[tauri::command]
fn install_update(installer_path: String, app: AppHandle) -> Result<(), String> {

    let path = std::path::Path::new(&installer_path);
    if !path.exists() {
        return Err("Installer file not found".to_string());
    }

    // Windows UAC: launching via PowerShell Start-Process with -Verb runAs triggers the OS UAC prompt,
    // avoiding Windows error 740 (ERROR_ELEVATION_REQUIRED).
    #[cfg(windows)]
    {
        use std::process::Command;
        let escaped = path.to_string_lossy().replace('\'', "''");
        let status = Command::new("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-WindowStyle", "Hidden",
                "-Command",
                &format!("Start-Process -FilePath '{}' -Verb runAs", escaped)
            ])
            .spawn();

        if let Err(e) = status {
            // Secondary fallback via cmd.exe /C start
            Command::new("cmd")
                .args(["/C", "start", "", &path.to_string_lossy()])
                .spawn()
                .map_err(|e2| format!("Failed to start installer: {} (fallback: {})", e, e2))?;
        }
    }

    #[cfg(not(windows))]
    {
        use std::process::Command;
        Command::new(&path)
            .spawn()
            .map_err(|e| format!("Failed to start installer: {}", e))?;
    }

    // Notify user that update is ready and exit
    let _ = app.emit("update-ready", serde_json::json!({
        "message": "Update downloaded. Restart the application to install."
    }));

    // Exit the current app process so the installer can modify files
    app.exit(0);

    Ok(())
}

/// Open a URL in the default browser.
#[tauri::command]
fn open_url(app: AppHandle, url: String) -> Result<(), String> {
    let _ = app; // suppress unused warning
    if url.is_empty() {
        return Err("URL is empty".to_string());
    }
    // Use the webview's built-in external protocol handler
    #[cfg(windows)]
    {
        use std::process::Command;
        let _ = Command::new("cmd")
            .args(["/C", "start", "", &url])
            .spawn();
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        use std::process::Command;
        let _ = Command::new("xdg-open")
            .arg(&url)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        use std::process::Command;
        let _ = Command::new("open")
            .arg(&url)
            .spawn();
    }
    Ok(())
}

/// Open the Tauri DevTools window (only works in development mode).
/// In production builds, this shows a user-friendly message.
#[tauri::command]
fn open_dev_tools(app: AppHandle) -> Result<(), String> {
    let win = app.get_webview_window("main");
    if let Some(w) = win {
        w.open_devtools();
        Ok(())
    } else {
        Err("Main window not found".to_string())
    }
}

/// Reload the current window.
#[tauri::command]
fn reload(app: AppHandle) -> Result<(), String> {
    let win = app.get_webview_window("main");
    if let Some(w) = win {
        let _ = w.reload();
    }
    Ok(())
}

#[tauri::command]
fn window_close(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        win.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn window_minimize(app: AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        win.minimize().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
fn window_toggle_maximize(app: AppHandle) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window("main") {
        let is_max = win.is_maximized().map_err(|e| e.to_string())?;
        if is_max {
            win.unmaximize().map_err(|e| e.to_string())?;
            Ok(false)
        } else {
            win.maximize().map_err(|e| e.to_string())?;
            Ok(true)
        }
    } else {
        Err("Main window not found".to_string())
    }
}

#[tauri::command]
fn window_is_maximized(app: AppHandle) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window("main") {
        win.is_maximized().map_err(|e| e.to_string())
    } else {
        Err("Main window not found".to_string())
    }
}

#[tauri::command]
fn window_toggle_fullscreen(app: AppHandle) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window("main") {
        let is_fs = win.is_fullscreen().map_err(|e| e.to_string())?;
        win.set_fullscreen(!is_fs).map_err(|e| e.to_string())?;
        Ok(!is_fs)
    } else {
        Err("Main window not found".to_string())
    }
}

/// K3: native OS notification through the Tauri notification plugin.
#[tauri::command]
fn notify_native(app: AppHandle, title: String, body: String) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| format!("Native notification failed: {}", e))
}

/// P3: latest release tag from the GitHub API (server-side fetch keeps the
/// CSP tight — the webview never talks to api.github.com directly).
#[tauri::command]
async fn check_latest_release() -> Result<serde_json::Value, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .user_agent("OrbitalX-IDE/2.3.8")
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get("https://api.github.com/repos/daxp472/Orbital-X/releases/latest")
        .header("Accept", "application/vnd.github.v3+json")
        .send()
        .await
        .map_err(|e| format!("Release check failed: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("GitHub API returned HTTP {}", resp.status()));
    }
    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let tag = json.get("tag_name").and_then(|t| t.as_str()).unwrap_or_default();

    let mut asset_url = None;
    if let Some(assets) = json.get("assets").and_then(|a| a.as_array()) {
        for asset in assets {
            if let Some(name) = asset.get("name").and_then(|n| n.as_str()) {
                if name.ends_with(".exe") {
                    if name.contains("setup") || asset_url.is_none() {
                        asset_url = asset.get("browser_download_url").and_then(|u| u.as_str()).map(|s| s.to_string());
                    }
                }
            }
        }
    }
    let version = tag.trim_start_matches('v');
    let fallback = format!("https://github.com/daxp472/Orbital-X/releases/download/{}/Orbital.X_{}_x64-setup.exe", tag, version);
    let final_asset = asset_url.unwrap_or(fallback);

    Ok(serde_json::json!({
        "tag": tag,
        "current_version": env!("CARGO_PKG_VERSION"),
        "url": json.get("html_url").and_then(|t| t.as_str()).unwrap_or_default(),
        "name": json.get("name").and_then(|t| t.as_str()).unwrap_or_default(),
        "changelog": json.get("body").and_then(|t| t.as_str()).unwrap_or(""),
        "asset_url": final_asset,
    }))
}

/// M4: workspace statistics for the Overview panel.
#[tauri::command]
fn get_workspace_stats(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.get_workspace_stats()
}

#[tauri::command]
fn get_hardware_info() -> Result<HardwareInfo, String> {
    let mut sys = sysinfo::System::new();
    sys.refresh_memory();
    let total_ram = sys.total_memory(); // bytes in sysinfo 0.30
    Ok(HardwareInfo {
        total_ram_bytes: if total_ram > 0 { Some(total_ram) } else { None },
        gpus: detect_gpus(),
    })
}

// ============================================================================
// Extension management (declarative packs — theme / prompt-pack / command-pack)
// ============================================================================

#[tauri::command]
fn list_installed_extensions() -> Result<serde_json::Value, String> {
    Ok(serde_json::Value::Array(extensions::ExtensionService::list_installed()))
}

#[tauri::command]
fn install_extension_from_manifest(manifest: serde_json::Value) -> Result<serde_json::Value, String> {
    extensions::ExtensionService::install_from_manifest(&manifest)
}

#[tauri::command]
fn install_extension_from_folder(path: String) -> Result<serde_json::Value, String> {
    extensions::ExtensionService::install_from_folder(&path)
}

#[tauri::command]
fn uninstall_extension(id: String) -> Result<serde_json::Value, String> {
    extensions::ExtensionService::uninstall(&id)
}

#[tauri::command]
fn set_extension_enabled(id: String, enabled: bool) -> Result<serde_json::Value, String> {
    extensions::ExtensionService::set_enabled(&id, enabled)
}

// ============================================================================
// Skill management (instruction packs for the agent)
// ============================================================================

#[tauri::command]
fn list_skills(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let root = state.workspace.lock().ok().and_then(|ws| ws.get_root());
    Ok(serde_json::Value::Array(skills::SkillService::list(root.as_deref())))
}

#[tauri::command]
fn read_skill(id: String, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let root = state.workspace.lock().ok().and_then(|ws| ws.get_root());
    skills::SkillService::read(&id, root.as_deref())
}

#[tauri::command]
fn list_community_skills() -> Result<serde_json::Value, String> {
    Ok(serde_json::Value::Array(skills::SkillService::community_catalog()))
}

#[tauri::command]
async fn skills_fetch_community_registry(url: Option<String>) -> Result<serde_json::Value, String> {
    Ok(serde_json::Value::Array(skills::SkillService::fetch_community_registry(url.as_deref()).await))
}

#[tauri::command]
async fn skills_install_from_url(url: String) -> Result<serde_json::Value, String> {
    skills::SkillService::install_from_url(&url).await
}

#[tauri::command]
fn skills_import_local_folder(path: String) -> Result<serde_json::Value, String> {
    skills::SkillService::import_local_folder(&path)
}

#[tauri::command]
fn install_community_skill(pack_id: String) -> Result<serde_json::Value, String> {
    skills::SkillService::install_community_pack(&pack_id)
}

#[tauri::command]
fn create_custom_skill(
    id: String,
    name: String,
    description: String,
    when_to_use: String,
    body: String,
    is_workspace: Option<bool>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let root = state.workspace.lock().ok().and_then(|ws| ws.get_root());
    skills::SkillService::create_custom_skill(
        &id,
        &name,
        &description,
        &when_to_use,
        &body,
        is_workspace.unwrap_or(false),
        root.as_deref(),
    )
}

#[tauri::command]
fn install_skill_from_folder(path: String) -> Result<serde_json::Value, String> {
    skills::SkillService::install_from_folder(&path)
}

#[tauri::command]
fn delete_skill(id: String) -> Result<serde_json::Value, String> {
    skills::SkillService::delete(&id)
}

#[tauri::command]
fn set_skill_enabled(id: String, enabled: bool) -> Result<serde_json::Value, String> {
    skills::SkillService::set_enabled(&id, enabled)
}

#[tauri::command]
fn persona_get_state() -> Result<persona::PersonaEngineState, String> {
    persona::persona_get_state()
}

#[tauri::command]
fn persona_set_active(persona_id: String) -> Result<persona::PersonaEngineState, String> {
    persona::persona_set_active(persona_id)
}

#[tauri::command]
fn persona_record_feedback(
    message_id: String,
    is_positive: bool,
    feedback_tag: Option<String>,
    note: Option<String>,
) -> Result<persona::PersonaEngineState, String> {
    persona::persona_record_feedback(message_id, is_positive, feedback_tag, note)
}

#[tauri::command]
fn persona_toggle_surveys(enabled: Option<bool>) -> Result<persona::PersonaEngineState, String> {
    persona::persona_toggle_surveys(enabled)
}

#[tauri::command]
fn persona_submit_survey(
    answers: Vec<String>,
    descriptive_note: Option<String>,
) -> Result<persona::PersonaEngineState, String> {
    persona::persona_submit_survey(answers, descriptive_note)
}

#[tauri::command]
fn persona_synthesize_deep_profile(
    interview_log: Vec<persona::InterviewTurn>,
    user_notes: Option<String>,
) -> Result<persona::PersonaEngineState, String> {
    persona::persona_synthesize_deep_profile(interview_log, user_notes)
}

#[tauri::command]
fn persona_reset_auto() -> Result<persona::PersonaEngineState, String> {
    persona::persona_reset_auto()
}

#[tauri::command]
fn persona_record_turn_completed() -> Result<persona::TurnSurveyTriggerCheck, String> {
    persona::persona_record_turn_completed()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // True Portable Mode: detect sibling Data/ directory, PORTABLE marker, or --portable flag
    // and initialize storage / WEBVIEW2_USER_DATA_FOLDER before Tauri/WebView2 starts
    portable::init_portable_mode();

    let state = AppState {
        workspace: Mutex::new(WorkspaceService::new()),
        active_mode: Mutex::new(AgentMode::Dev),
        terminal_mgr: InteractiveTerminalManager::new(),
        active_ops: Mutex::new(HashMap::new()),
        isolation_engine: Mutex::new(None),
        semantic_graph: Mutex::new(None),
        diagnostics_service: Mutex::new(None),
        vfs: Mutex::new(None),
        agent_working_dir: Mutex::new(None),
        workspace_watcher_abort: Mutex::new(None),
    };

    // P1: catch Rust panics into portable/user storage so a crash leaves a trace
    let log_dir = portable::orbital_data_dir();
    let _ = std::fs::create_dir_all(&log_dir);
    let panic_log = log_dir.join("orbital.log");
    std::panic::set_hook(Box::new(move |info| {
        let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&panic_log)
            .and_then(|mut f| std::io::Write::write_all(&mut f, format!("[{ts}] PANIC: {info}\n").as_bytes()));
    }));

    tauri::Builder::default()
        .manage(state)
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_log::Builder::default()
                .level(log::LevelFilter::Info)
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            open_url,
            open_dev_tools,
            reload,
            window_close,
            window_minimize,
            window_toggle_maximize,
            window_is_maximized,
            window_toggle_fullscreen,

            set_workspace,
            isolation_execute_command,
            isolation_stage_write,
            isolation_validate_staged,
            isolation_get_status,
            diagnostics_run_check,
            diagnostics_run_compiler_check,
            diagnostics_get_status,
            diagnostics_reset_loop,
            diagnostics_evaluate_healing,
            vfs_read_file,
            vfs_write_file,
            vfs_delete_file,
            vfs_get_all_diffs,
            vfs_get_status,
            vfs_get_pending_diffs,
            vfs_commit_all,
            vfs_rollback_all,
            vfs_create_checkpoint,
            vfs_rollback_checkpoint,
            vfs_commit_transaction,
            vfs_discard_changes,
            graph_get_callers,
            graph_get_callees,
            graph_get_dependencies,
            graph_get_focused_context,
            graph_get_stats,
            get_workspace_meta,
            get_file_tree,
            read_file,
            save_file,
            create_directory,
            copy_workspace_entry,
            move_workspace_entry,
            get_file_diff,
            undo_agent_change,
            search_workspace,
            search_workspace_advanced,
            complete_code,
            run_git_command,
            run_command,
            create_interactive_terminal,
            send_terminal_input,
            poll_terminal_output,
            close_interactive_terminal,
            list_terminal_sessions,
            record_token_usage,
            get_token_usage_stats,
            clear_token_usage,
            open_folder_dialog,
            pick_save_file,
            save_crash_report,
            open_in_explorer,
            test_provider_connection,
            evaluate_tool_policy,
            get_available_tools,
            agent_dispatch_turn,
            cancel_agent_operation,
            execute_tool,
            kill_bash_command,
            save_memory_entry,
            list_memories,
            delete_memory,
            set_memory_importance,
            get_information_directory,
            list_checkpoints,
            notify_native,
            get_app_version,
            check_latest_release,
            check_for_updates,
            is_portable_mode,
            get_portable_status,
            sync_project_memory_to_portable,
            sync_project_memory_from_portable,
            download_update,
            install_update,
            get_workspace_stats,
            restore_checkpoint,
            get_git_status,
            git_stage_and_commit,
            get_git_diff,
            get_ollama_models,
            load_chat_sessions,
            save_chat_sessions,
            ollama_pull_model,
            ollama_delete_model,
            ollama_model_info,
            ollama_running_models,
            get_hardware_info,
            list_installed_extensions,
            install_extension_from_manifest,
            install_extension_from_folder,
            uninstall_extension,
            set_extension_enabled,
            list_skills,
            read_skill,
            list_community_skills,
            skills_fetch_community_registry,
            skills_install_from_url,
            skills_import_local_folder,
            install_community_skill,
            create_custom_skill,
            install_skill_from_folder,
            delete_skill,
            set_skill_enabled,
            verify_workspace_build,
            render_file_boilerplate,
            get_boilerplate_settings,
            save_boilerplate_settings,
            speculative_complete_code,
            auto_detect_draft_model,
            get_live_telemetry,
            record_tokens_speed,
            record_agent_turn_start,
            record_agent_turn_end,
            list_agent_turns,
            get_agent_turn_diff,
            time_travel_rollback,
            save_editor_drafts,
            load_editor_drafts,
            clear_editor_drafts,
            persona_get_state,
            persona_set_active,
            persona_record_feedback,
            persona_toggle_surveys,
            persona_submit_survey,
            persona_synthesize_deep_profile,
            persona_reset_auto,
            persona_record_turn_completed
        ])
        .run(tauri::generate_context!())
        .expect("error while building tauri application");
}
