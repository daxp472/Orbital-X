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
pub async fn set_workspace(path: String, app: AppHandle, state: State<'_, AppState>) -> Result<WorkspaceMeta, String> {
    let meta = {
        let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.set_root(&path)?
    };

    // Strictly isolate terminal sessions: close all sessions belonging to previous workspace
    let _ = state.terminal_mgr.close_all_sessions().await;

    if let Ok(mut iso) = state.isolation_engine.write() {
        *iso = isolation::IsolationEngine::new(PathBuf::from(&path)).ok();
    }
    if let Ok(mut g) = state.semantic_graph.write() {
        let engine = semantic_graph::SemanticGraphEngine::new(PathBuf::from(&path));
        engine.start_background_indexing();
        *g = Some(engine);
    }
    if let Ok(mut idx_guard) = state.workspace_index.write() {
        let engine = crate::engines::index_engine::WorkspaceIndexEngine::new(PathBuf::from(&path));
        engine.start_background_indexing();
        *idx_guard = Some(engine);
    }

    let ws_state_dir = crate::commands::system::orbital_core_dir().join("workspace_state");
    if let Ok(mut st_guard) = state.spec_tree.write() {
        *st_guard = Some(crate::engines::spec_tree_engine::SpecTreeEngine::new(
            PathBuf::from(&path),
            ws_state_dir.clone(),
        ));
    }
    if let Ok(mut mg_guard) = state.memory_graph.write() {
        *mg_guard = Some(crate::engines::memory_graph_engine::MemoryGraphEngine::new(
            PathBuf::from(&path),
            ws_state_dir,
        ));
    }
    if let Ok(mut orch) = state.orchestrator.lock() {
        *orch = crate::engines::orchestrator_engine::OrchestratorEngine::new();
    }
    if let Ok(mut bus) = state.sync_bus.lock() {
        crate::engines::sync_bus::emit_sync_event(
            Some(&app),
            &mut bus,
            crate::engines::sync_bus::SyncEventKind::WorktreeSwitched,
            "workspace",
            None,
            format!("Opened workspace {}", path),
            serde_json::json!({ "workspaceRoot": path }),
        );
    }

    // Background Spec Tree initial scan once workspace index populates
    let spec_arc = state.spec_tree.clone();
    let idx_arc = state.workspace_index.clone();
    let bus_arc = state.sync_bus.clone();
    let app_spec = app.clone();
    tokio::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
        let idx_opt = idx_arc.read().ok().and_then(|g| g.as_ref().cloned());
        if let Ok(mut st_guard) = spec_arc.write() {
            if let Some(ref mut spec_eng) = *st_guard {
                if let Ok(tree) = spec_eng.scan_and_sync_modules(idx_opt.as_ref()) {
                    if let Ok(mut bus) = bus_arc.lock() {
                        crate::engines::sync_bus::emit_sync_event(
                            Some(&app_spec),
                            &mut bus,
                            crate::engines::sync_bus::SyncEventKind::SpecTreeUpdated,
                            "spec_tree_engine",
                            None,
                            format!("Mapped {} module(s)", tree.modules.len()),
                            serde_json::json!({ "moduleCount": tree.modules.len() }),
                        );
                    }
                }
            }
        }
    });
    if let Ok(mut diag) = state.diagnostics_service.write() {
        *diag = Some(diagnostics::DiagnosticService::new(PathBuf::from(&path)));
    }
    if let Ok(mut vfs_guard) = state.vfs.write() {
        *vfs_guard = Some(vfs::VfsEngine::new(PathBuf::from(&path)));
    }

    // Reload workspace + global MCP servers asynchronously
    let mcp_mgr = state.mcp_manager.clone();
    let mcp_ws_root = PathBuf::from(&path);
    tokio::spawn(async move {
        mcp_mgr.reload_from_disk(Some(mcp_ws_root)).await;
    });

    // Auto-detect workspace language markers for lazy LSP spawning
    let lsp_mgr = state.lsp_manager.clone();
    let lsp_ws_root = PathBuf::from(&path);
    tokio::spawn(async move {
        lsp_mgr.set_workspace(lsp_ws_root).await;
    });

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
pub fn get_workspace_meta(state: State<'_, AppState>) -> Result<Option<WorkspaceMeta>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    // Metadata (file count, languages) is scanned once at set_root and cached;
    // this used to always report 0 files / no languages.
    Ok(ws.cached_meta().cloned())
}

#[tauri::command]
pub fn get_file_tree(max_depth: Option<usize>, state: State<'_, AppState>) -> Result<FileTreeNode, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.get_file_tree(max_depth.unwrap_or(4))
}

#[tauri::command]
pub fn read_file(path: String, state: State<'_, AppState>) -> Result<FileReadResult, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.read_file(&path)
}

#[tauri::command]
pub fn save_file(path: String, content: String, description: Option<String>, state: State<'_, AppState>) -> Result<FileDiff, String> {
    let diff = {
        let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.write_file(&path, &content, &description.unwrap_or_else(|| "User manual save".into()))?
    };
    if let Ok(guard) = state.semantic_graph.read() {
        if let Some(ref engine) = *guard {
            engine.on_file_changed(&path);
        }
    }
    if let Ok(guard) = state.workspace_index.read() {
        if let Some(ref engine) = *guard {
            engine.upsert_file(&path, &content);
        }
    }
    Ok(diff)
}

#[tauri::command]
pub fn render_file_boilerplate(path: String) -> Result<Option<boilerplate::RenderedTemplate>, String> {
    Ok(boilerplate::render_for_path(std::path::Path::new(&path)))
}

#[tauri::command]
pub fn get_boilerplate_settings() -> Result<boilerplate::BoilerplateSettings, String> {
    Ok(boilerplate::settings::load_settings_from_disk())
}

#[tauri::command]
pub fn save_boilerplate_settings(settings: boilerplate::BoilerplateSettings) -> Result<(), String> {
    boilerplate::settings::save_settings_to_disk(&settings)
}

#[tauri::command]
pub fn copy_workspace_entry(from: String, to: String, state: State<'_, AppState>) -> Result<String, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.copy_entry(&from, &to)
}

#[tauri::command]
pub fn move_workspace_entry(from: String, to: String, state: State<'_, AppState>) -> Result<String, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.rename_file(&from, &to)
}

#[tauri::command]
pub fn create_directory(path: String, state: State<'_, AppState>) -> Result<(), String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.create_directory(&path)
}

#[tauri::command]
pub fn get_file_diff(path: String, new_content: String, state: State<'_, AppState>) -> Result<FileDiff, String> {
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
pub fn undo_agent_change(state: State<'_, AppState>) -> Result<String, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.undo_last_change()
}

#[tauri::command]
pub fn search_workspace_advanced(
    query: String,
    is_regex: Option<bool>,
    case_sensitive: Option<bool>,
    whole_word: Option<bool>,
    include: Option<String>,
    exclude: Option<String>,
    max_file_size_kb: Option<u64>,
    replace_with: Option<String>,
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
        Some(max_file_size_kb.unwrap_or(500)),
        max_results.unwrap_or(200).min(500),
        replace_with.as_deref(),
    )
}

/// One-shot inline code completion for the editor ghost-text feature.

#[tauri::command]
pub fn record_agent_turn_start(turn_id: String, prompt: String, state: State<'_, AppState>) -> Result<(), String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.record_turn_start(&turn_id, &prompt);
    Ok(())
}

/// Time-Travel Agent Journal: marks turn completion and creates VFS atomic diff snapshot.
#[tauri::command]
pub fn record_agent_turn_end(turn_id: String, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    match ws.record_turn_end(&turn_id) {
        Some(snapshot) => Ok(serde_json::to_value(&snapshot).map_err(|e| e.to_string())?),
        None => Ok(serde_json::json!({ "skipped": true })),
    }
}

/// Time-Travel Agent Journal: lists turn summaries for visual timeline scrubber.
#[tauri::command]
pub fn list_agent_turns(state: State<'_, AppState>) -> Result<Vec<serde_json::Value>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    Ok(ws.list_turn_snapshots())
}

/// Time-Travel Agent Journal: retrieves single turn diff details for inspection.
#[tauri::command]
pub fn get_agent_turn_diff(snapshot_id: String, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let snap = ws.get_turn_snapshot(&snapshot_id).ok_or_else(|| format!("Turn snapshot '{}' not found", snapshot_id))?;
    Ok(serde_json::to_value(&snap).map_err(|e| e.to_string())?)
}

/// Time-Travel Agent Journal: 1-click rollback of multi-file modifications to this turn.
#[tauri::command]
pub fn time_travel_rollback(snapshot_id: String, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.time_travel_rollback_to_turn(&snapshot_id)
}

#[tauri::command]
pub fn search_workspace(query: String, max_results: Option<usize>, state: State<'_, AppState>) -> Result<Vec<serde_json::Value>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.search_files(&query, max_results.unwrap_or(20))
}


#[tauri::command]
pub async fn verify_workspace_build(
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
pub fn save_editor_drafts(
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
pub fn load_editor_drafts(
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
pub fn clear_editor_drafts(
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

/// Checkpoint list (last 20 change-journal entries) for the agent panel.
#[tauri::command]
pub fn list_checkpoints(state: State<'_, AppState>) -> Result<Vec<serde_json::Value>, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    Ok(ws.list_journal_summary())
}

/// Reverts every agent change newer than the given checkpoint index.
#[tauri::command]
pub fn restore_checkpoint(index: usize, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let mut ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.restore_to_checkpoint(index)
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
pub async fn get_git_status(state: State<'_, AppState>) -> Result<GitStatusResult, String> {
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
pub async fn git_stage_and_commit(message: String, state: State<'_, AppState>) -> Result<String, String> {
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
pub async fn get_git_diff(path: Option<String>, state: State<'_, AppState>) -> Result<String, String> {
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
pub async fn run_git_command(args: Vec<String>, state: State<'_, AppState>) -> Result<CommandResult, String> {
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
pub fn get_workspace_stats(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    ws.get_workspace_stats()
}

