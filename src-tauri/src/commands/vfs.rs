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
pub async fn isolation_execute_command(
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
pub async fn isolation_stage_write(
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
pub async fn isolation_validate_staged(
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
pub async fn isolation_get_status(
    state: State<'_, AppState>,
) -> Result<isolation::SandboxStatus, String> {
    let iso_opt = {
        let guard = state.isolation_engine.read().map_err(|e| e.to_string())?;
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

pub fn get_or_create_diag_service(state: &State<'_, AppState>) -> Result<diagnostics::DiagnosticService, String> {
    if let Ok(guard) = state.diagnostics_service.read() {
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
    if let Ok(mut guard) = state.diagnostics_service.write() {
        *guard = Some(svc.clone());
    }
    Ok(svc)
}

#[tauri::command]
pub async fn diagnostics_run_check(
    timeout_secs: Option<u64>,
    state: State<'_, AppState>,
) -> Result<Vec<diagnostics::CompilerDiagnostic>, String> {
    let svc = get_or_create_diag_service(&state)?;
    svc.run_compiler_check(timeout_secs.unwrap_or(30)).await
}

#[tauri::command]
pub async fn diagnostics_run_compiler_check(
    timeout_secs: Option<u64>,
    state: State<'_, AppState>,
) -> Result<Vec<diagnostics::CompilerDiagnostic>, String> {
    diagnostics_run_check(timeout_secs, state).await
}

#[tauri::command]
pub async fn diagnostics_get_status(
    state: State<'_, AppState>,
) -> Result<diagnostics::DiagnosticStatus, String> {
    let svc = get_or_create_diag_service(&state)?;
    Ok(svc.get_status().await)
}

#[tauri::command]
pub async fn diagnostics_reset_loop(
    state: State<'_, AppState>,
) -> Result<(), String> {
    let svc = get_or_create_diag_service(&state)?;
    svc.reset_loop().await;
    Ok(())
}

#[tauri::command]
pub async fn diagnostics_evaluate_healing(
    timeout_secs: Option<u64>,
    state: State<'_, AppState>,
) -> Result<Option<diagnostics::HealingPrompt>, String> {
    let svc = get_or_create_diag_service(&state)?;
    svc.evaluate_and_heal(timeout_secs.unwrap_or(30)).await
}

pub fn get_or_create_vfs_engine(state: &State<'_, AppState>) -> Result<vfs::VfsEngine, String> {
    if let Ok(guard) = state.vfs.read() {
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
    if let Ok(mut guard) = state.vfs.write() {
        *guard = Some(engine.clone());
    }
    Ok(engine)
}

#[tauri::command]
pub async fn vfs_get_status(
    state: State<'_, AppState>,
) -> Result<vfs::VfsStatus, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    Ok(engine.get_status().await)
}

#[tauri::command]
pub async fn vfs_get_pending_diffs(
    state: State<'_, AppState>,
) -> Result<Vec<vfs::VfsFileDiff>, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    Ok(engine.get_pending_diffs().await)
}

#[tauri::command]
pub async fn vfs_commit_all(
    state: State<'_, AppState>,
) -> Result<vfs::VfsCommitSummary, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    let summary = engine.commit_all().await?;
    if let Ok(mut ckpts) = state.turn_checkpoints.lock() {
        ckpts.clear_all_unreviewed_baselines();
    }
    Ok(summary)
}

#[tauri::command]
pub async fn vfs_rollback_all(
    state: State<'_, AppState>,
) -> Result<(), String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.rollback_all().await;
    Ok(())
}

#[tauri::command]
pub async fn vfs_read_file(
    path: String,
    state: State<'_, AppState>,
) -> Result<String, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.read_file(Path::new(&path)).await
}

#[tauri::command]
pub async fn vfs_write_file(
    path: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.write_file(Path::new(&path), &content).await
}

#[tauri::command]
pub async fn vfs_delete_file(
    path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.delete_file(Path::new(&path)).await
}

#[tauri::command]
pub async fn vfs_get_all_diffs(
    state: State<'_, AppState>,
) -> Result<Vec<vfs::VfsFileDiff>, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    Ok(engine.get_all_diffs().await)
}

#[tauri::command]
pub async fn vfs_create_checkpoint(
    description: Option<String>,
    state: State<'_, AppState>,
) -> Result<vfs::VfsCheckpoint, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    Ok(engine.create_checkpoint(&description.unwrap_or_else(|| "Agent checkpoint".into())).await)
}

#[tauri::command]
pub async fn vfs_rollback_checkpoint(
    checkpoint_id: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.rollback_checkpoint(&checkpoint_id).await
}

#[tauri::command]
pub async fn vfs_commit_transaction(
    state: State<'_, AppState>,
) -> Result<vfs::VfsCommitSummary, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.commit_transaction().await
}

#[tauri::command]
pub async fn vfs_discard_changes(
    state: State<'_, AppState>,
) -> Result<(), String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.discard_changes().await;
    Ok(())
}

#[tauri::command]
pub async fn vfs_commit_file(
    path: String,
    state: State<'_, AppState>,
) -> Result<vfs::VfsCommitSummary, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    let summary = engine.commit_file(Path::new(&path)).await?;
    let root_opt = state.workspace.lock().ok().and_then(|ws| ws.get_root());
    if let Some(root) = root_opt {
        if let Ok(mut ckpts) = state.turn_checkpoints.lock() {
            ckpts.clear_unreviewed_baseline(&root, &path);
        }
    }
    Ok(summary)
}

#[tauri::command]
pub async fn vfs_rollback_file(
    path: String,
    state: State<'_, AppState>,
) -> Result<bool, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.rollback_file(Path::new(&path)).await
}

/// Reverts a file after Reject: clears any VFS shadow mutation and, if already
/// written to disk (e.g., AgentPro or auto-write), either deletes newly created
/// files or restores the original baseline content.
#[tauri::command]
pub async fn revert_file_to_baseline(
    path: String,
    original_content: Option<String>,
    is_new: Option<bool>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    let was_shadow_new = engine.rollback_file(Path::new(&path)).await.unwrap_or(false);

    let root = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root().ok_or_else(|| "No workspace open".to_string())?
    };

    // Consult authoritative Rust pre-edit baseline first so AgentPro or closed-tab files revert accurately
    let rust_baseline = state
        .turn_checkpoints
        .lock()
        .ok()
        .and_then(|mut ckpts| {
            let b = ckpts.get_unreviewed_baseline(&root, &path);
            ckpts.clear_unreviewed_baseline(&root, &path);
            b
        });

    let effective_orig = rust_baseline
        .as_ref()
        .and_then(|b| b.original_content.clone())
        .or(original_content);
    let treat_as_new = if let Some(ref b) = rust_baseline {
        !b.existed
    } else {
        is_new.unwrap_or(false) || was_shadow_new
    };

    let disk_action = {
        let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
        let full_path = ws.resolve_and_validate(&path)?;
        if treat_as_new {
            if full_path.exists() {
                ws.delete_file(&path)?;
                "deleted_new_file"
            } else {
                "discarded_shadow_new_file"
            }
        } else if let Some(ref orig) = effective_orig {
            let current = std::fs::read_to_string(&full_path).ok();
            if current.as_deref() != Some(orig.as_str()) {
                ws.write_file(&path, orig, "Rejected AI change (reverted to baseline)")?;
                "restored_disk_baseline"
            } else {
                "discarded_shadow_edit"
            }
        } else {
            "discarded_shadow_edit"
        }
    };

    Ok(serde_json::json!({
        "reverted": true,
        "path": path,
        "deleted": treat_as_new,
        "action": disk_action,
        "content": effective_orig,
    }))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn begin_turn_checkpoint(
    session_id: String,
    message_id: String,
    turn_index: usize,
    prompt_summary: String,
    conversation_snapshot: Option<serde_json::Value>,
    state: State<'_, AppState>,
) -> Result<vfs::checkpoints::TurnCheckpointRecord, String> {
    let root = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root().ok_or_else(|| "No workspace open".to_string())?
    };
    let mut store = state.turn_checkpoints.lock().map_err(|e| e.to_string())?;
    store.begin_turn_checkpoint(
        &root,
        session_id,
        message_id,
        turn_index,
        prompt_summary,
        conversation_snapshot,
    )
}

#[tauri::command(rename_all = "camelCase")]
pub async fn record_file_baseline_snapshot(
    path: String,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let root = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root().ok_or_else(|| "No workspace open".to_string())?
    };
    let mut store = state.turn_checkpoints.lock().map_err(|e| e.to_string())?;
    store.record_pre_edit_baseline(&root, &path);
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn list_turn_checkpoints(
    session_id: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<vfs::checkpoints::CheckpointListItem>, String> {
    let root = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        match ws.get_root() {
            Some(r) => r,
            None => return Ok(Vec::new()),
        }
    };
    Ok(vfs::checkpoints::CheckpointStore::list_checkpoint_items(
        &root,
        session_id.as_deref(),
    ))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn restore_turn_checkpoint(
    checkpoint_id: String,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    engine.rollback_all().await;

    let root = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root().ok_or_else(|| "No workspace open".to_string())?
    };
    let (target, restored_files) = {
        let mut store = state.turn_checkpoints.lock().map_err(|e| e.to_string())?;
        store.restore_to_checkpoint(&root, &checkpoint_id)?
    };

    Ok(serde_json::json!({
        "checkpoint_id": target.checkpoint_id,
        "turn_index": target.turn_index,
        "message_id": target.message_id,
        "conversation_snapshot": target.conversation_snapshot,
        "restored_files": restored_files,
    }))
}

#[tauri::command(rename_all = "camelCase")]
pub async fn reject_all_turn_changes(
    fallback_paths: Option<Vec<String>>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let engine = get_or_create_vfs_engine(&state)?;
    let pending = engine.get_pending_diffs().await;
    engine.rollback_all().await;

    let root = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root().ok_or_else(|| "No workspace open".to_string())?
    };

    let baselines = {
        let mut store = state.turn_checkpoints.lock().map_err(|e| e.to_string())?;
        store.take_all_unreviewed_baselines()
    };

    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut reverted_files: Vec<vfs::checkpoints::RestoredFileResult> = Vec::new();

    for snap in baselines {
        let key = snap.path.to_ascii_lowercase();
        if seen.insert(key) {
            if let Ok(res) = vfs::checkpoints::safe_restore_file_on_disk(&root, &snap) {
                reverted_files.push(res);
            }
        }
    }

    for diff in pending {
        let rel = vfs::checkpoints::normalize_rel_path(&root, &diff.path);
        if seen.insert(rel.to_ascii_lowercase()) {
            let snap = vfs::checkpoints::FileBaselineSnapshot {
                path: rel,
                existed: diff.status != vfs::VfsDiffStatus::Created,
                original_content: diff.original_content,
            };
            if let Ok(res) = vfs::checkpoints::safe_restore_file_on_disk(&root, &snap) {
                reverted_files.push(res);
            }
        }
    }

    if let Some(extras) = fallback_paths {
        for p in extras {
            let rel = vfs::checkpoints::normalize_rel_path(&root, &p);
            if !rel.is_empty() && seen.insert(rel.to_ascii_lowercase()) {
                // Only clear VFS shadow if not in baselines/pending; avoid blindly deleting unknown files
                let _ = engine.rollback_file(Path::new(&rel)).await;
            }
        }
    }

    Ok(serde_json::json!({
        "reverted_files": reverted_files,
        "count": reverted_files.len(),
    }))
}

