use crate::engines::{
    convention_engine::{self, ConventionCheckResult},
    goal_engine::{self, InitTurnGoalOutput},
    index_engine::{FastIndexQueryResult, WorkspaceIndexEngine, WorkspaceIndexStats},
    loop_guard_engine::LoopCheckVerdict,
    memory_graph_engine::{
        HybridMemoryEntry, HybridMemoryQueryResult, MemoryClass, MemoryGraphEngine,
    },
    orchestrator_engine::OrchestratorStateSnapshot,
    parser_engine::{self, ExtractedFileBlock},
    quality_engine::{self, QualityCheckResult},
    recovery_engine::{self, RecoveryPrescription},
    refactor_engine::{self, RefactorPlanResult},
    spec_tree_engine::{
        CustomDagNodeInput, ModuleNodeStatus, ProjectSpecTree, SpecTreeEngine, TaskDag,
        TaskDagNode, TaskNodeStatus, TaskVerificationProof,
    },
    speculative_engine::{
        self, DualModelPairing, PrefetchReport, SpeculativeTelemetry,
    },
    sync_bus::{emit_sync_event, SyncBusEvent, SyncEventKind},
    verification_engine::{self, TaskItemInput, TaskReconcileOutput},
    EngineTrace,
};
use crate::commands::system::orbital_core_dir;
use crate::commands::vfs::get_or_create_vfs_engine;
use crate::logger::AgenticLogEntry;
use crate::AppState;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExtractAndValidateOutput {
    pub cleaned_text: String,
    pub extracted_blocks: Vec<ExtractedFileBlock>,
    pub quality: Option<QualityCheckResult>,
}

fn log_engine_transition(
    state: &State<AppState>,
    engine_name: &str,
    stage: &str,
    decision: &str,
    target_path: Option<String>,
    details: String,
) {
    if let Ok(mut eng) = state.engines.write() {
        eng.push_trace(EngineTrace {
            engine_name: engine_name.to_string(),
            stage: stage.to_string(),
            decision: decision.to_string(),
            reason: details.clone(),
            elapsed_ms: 0,
        });
    }
    if let Ok(mut logger) = state.daily_logger.lock() {
        logger.log_agentic(
            AgenticLogEntry {
                event_type: format!("ENGINE:{}", engine_name),
                target_path,
                policy_decision: Some(decision.to_string()),
                details: Some(details),
                ..Default::default()
            },
            true,
        );
    }
}

#[tauri::command(rename_all = "camelCase")]
pub fn engine_init_turn(
    state: State<AppState>,
    turn_id: String,
    prompt: String,
    interaction_type: String,
    execution_mode: String,
) -> Result<InitTurnGoalOutput, String> {
    let out = goal_engine::init_turn_goal(&turn_id, &prompt, &interaction_type, &execution_mode);
    if let Ok(mut eng) = state.engines.write() {
        eng.reset_for_turn(out.anchor.clone());
    }
    log_engine_transition(
        &state,
        "GOAL_ENGINE",
        "init_turn",
        "LOCKED",
        None,
        format!(
            "Turn={} Type={} Mode={} Deliverables={}",
            out.anchor.turn_id,
            out.anchor.interaction_type,
            out.anchor.execution_mode,
            out.anchor.deliverables.join(", ")
        ),
    );
    Ok(out)
}

#[tauri::command(rename_all = "camelCase")]
pub fn engine_check_convention_and_collision(
    state: State<AppState>,
    target_path: String,
    tool_name: String,
) -> Result<ConventionCheckResult, String> {
    let root_opt = state
        .workspace
        .lock()
        .ok()
        .and_then(|ws| ws.get_root());

    let res = convention_engine::check_convention_and_collision(
        root_opt.as_deref(),
        &target_path,
        &tool_name,
    )
    .map_err(|e| e.to_string())?;

    if !res.allowed {
        log_engine_transition(
            &state,
            "CONVENTION_ENGINE",
            "pre_write",
            "BLOCKED_COLLISION",
            Some(target_path.clone()),
            res.directive.clone().unwrap_or_default(),
        );
    }

    Ok(res)
}

#[tauri::command(rename_all = "camelCase")]
pub fn engine_record_step_and_check_loop(
    state: State<AppState>,
    step_kind: String,
    assistant_text: Option<String>,
    tool_name: Option<String>,
    args_json: Option<String>,
    target_path: Option<String>,
    raw_error: Option<String>,
) -> Result<LoopCheckVerdict, String> {
    let verdict = {
        let mut eng = state
            .engines
            .write()
            .map_err(|_| "Engine state lock poisoned".to_string())?;
        match step_kind.as_str() {
            "assistant_response" => {
                eng.loop_guard
                    .check_assistant_response(assistant_text.as_deref().unwrap_or(""))
            }
            "tool_call" => eng.loop_guard.check_tool_call(
                tool_name.as_deref().unwrap_or("unknown"),
                args_json.as_deref().unwrap_or("{}"),
            ),
            "tool_error" => eng.loop_guard.record_tool_error(
                tool_name.as_deref().unwrap_or("unknown"),
                target_path.as_deref().unwrap_or(""),
                raw_error.as_deref().unwrap_or(""),
            ),
            other => {
                return Err(format!("Unknown step_kind '{}'", other));
            }
        }
    };

    if verdict.action != "allow" {
        log_engine_transition(
            &state,
            "LOOP_GUARD_ENGINE",
            &step_kind,
            &verdict.action.to_ascii_uppercase(),
            target_path,
            verdict.engine_reason.clone().unwrap_or_default(),
        );
    }

    Ok(verdict)
}

#[tauri::command(rename_all = "camelCase")]
pub fn engine_extract_and_validate_code(
    state: State<AppState>,
    text: Option<String>,
    finish_reason: Option<String>,
    file_path: Option<String>,
    content: Option<String>,
) -> Result<ExtractAndValidateOutput, String> {
    let (cleaned_text, extracted_blocks) = if let Some(raw_text) = text {
        let cleaned = parser_engine::strip_control_tokens(&raw_text);
        let blocks = parser_engine::extract_file_blocks(&cleaned, finish_reason.as_deref());
        if !blocks.is_empty() {
            log_engine_transition(
                &state,
                "PARSER_ENGINE",
                "extract_blocks",
                "EXTRACTED",
                None,
                format!("Extracted {} file block(s) from model output", blocks.len()),
            );
        }
        (cleaned, blocks)
    } else {
        (String::new(), Vec::new())
    };

    let quality = if let (Some(fp), Some(code)) = (file_path, content) {
        let q = quality_engine::validate_code_before_write(&fp, &code);
        if !q.passed {
            log_engine_transition(
                &state,
                "QUALITY_ENGINE",
                "pre_write_validation",
                "REJECTED",
                Some(fp),
                q.directive.clone().unwrap_or_default(),
            );
        }
        Some(q)
    } else {
        None
    };

    Ok(ExtractAndValidateOutput {
        cleaned_text,
        extracted_blocks,
        quality,
    })
}

#[tauri::command(rename_all = "camelCase")]
pub fn engine_repair_json_args(raw_args: String) -> String {
    parser_engine::repair_malformed_json(&raw_args)
}

#[tauri::command(rename_all = "camelCase")]
pub fn engine_format_recovery(
    state: State<AppState>,
    tool_name: String,
    target_path: Option<String>,
    raw_error: String,
) -> Result<RecoveryPrescription, String> {
    let rx = recovery_engine::format_recovery(&tool_name, target_path.as_deref(), &raw_error);
    log_engine_transition(
        &state,
        "RECOVERY_ENGINE",
        "format_recovery",
        &rx.engine,
        target_path,
        rx.error_cause.clone(),
    );
    Ok(rx)
}

#[tauri::command(rename_all = "camelCase")]
pub fn engine_reconcile_tasks(
    state: State<AppState>,
    modified_files: Vec<String>,
    tasks: Vec<TaskItemInput>,
) -> Result<TaskReconcileOutput, String> {
    let out = verification_engine::reconcile_tasks_with_files(&modified_files, &tasks);
    if !out.updated_ids.is_empty() {
        log_engine_transition(
            &state,
            "VERIFICATION_ENGINE",
            "reconcile_tasks",
            "COMPLETED",
            None,
            out.summary.clone(),
        );
    }
    Ok(out)
}

fn resolve_refactor_workspace_root(
    state: &State<AppState>,
    workspace_root: Option<String>,
) -> Result<std::path::PathBuf, String> {
    if let Some(raw) = workspace_root.filter(|s| !s.trim().is_empty()) {
        let pb = std::path::PathBuf::from(raw);
        if pb.is_dir() {
            return Ok(pb);
        }
    }
    state
        .workspace
        .lock()
        .map_err(|_| "Workspace lock poisoned".to_string())?
        .get_root()
        .ok_or_else(|| "No workspace open".to_string())
}

#[tauri::command(rename_all = "camelCase")]
pub async fn refactor_preview_symbol_rename(
    state: State<'_, AppState>,
    workspace_root: Option<String>,
    file_path: Option<String>,
    line: Option<u32>,
    old_name: String,
    new_name: String,
) -> Result<RefactorPlanResult, String> {
    let root = resolve_refactor_workspace_root(&state, workspace_root)?;
    refactor_engine::preview_or_apply_symbol_rename(
        &root,
        file_path.as_deref(),
        line,
        &old_name,
        &new_name,
        true,
        Some(&state.lsp_manager),
        None,
        None,
    )
    .await
}

#[tauri::command(rename_all = "camelCase")]
pub async fn refactor_apply_symbol_rename(
    state: State<'_, AppState>,
    workspace_root: Option<String>,
    file_path: Option<String>,
    line: Option<u32>,
    old_name: String,
    new_name: String,
) -> Result<RefactorPlanResult, String> {
    let root = resolve_refactor_workspace_root(&state, workspace_root)?;
    let vfs_engine = get_or_create_vfs_engine(&state)?;
    let res = refactor_engine::preview_or_apply_symbol_rename(
        &root,
        file_path.as_deref(),
        line,
        &old_name,
        &new_name,
        false,
        Some(&state.lsp_manager),
        Some(&vfs_engine),
        Some(&state.turn_checkpoints),
    )
    .await?;

    if res.staged_in_vfs {
        if let Ok(guard) = state.workspace_index.read() {
            if let Some(ref idx) = *guard {
                for fc in &res.files {
                    idx.upsert_file(&fc.file_path, &fc.new_content);
                }
            }
        }
    }

    log_engine_transition(
        &state,
        "REFACTOR",
        "apply_symbol_rename",
        if res.staged_in_vfs { "STAGED_IN_VFS" } else { "NO_MATCHES" },
        file_path,
        format!(
            "[ENGINE:REFACTOR] Renamed '{}' -> '{}': {} occurrence(s) across {} file(s) (lsp={}, checkpoint={})",
            res.old_name,
            res.new_name,
            res.total_occurrences,
            res.files_affected,
            res.used_lsp,
            res.checkpoint_id.as_deref().unwrap_or("none")
        ),
    );
    Ok(res)
}

#[tauri::command(rename_all = "camelCase")]
pub fn fast_index_search(
    state: State<AppState>,
    query: String,
    active_file: Option<String>,
    top_k: Option<usize>,
) -> Result<FastIndexQueryResult, String> {
    let engine_opt = state
        .workspace_index
        .read()
        .ok()
        .and_then(|g| g.as_ref().cloned());
    let engine = if let Some(eng) = engine_opt {
        eng
    } else {
        let root = state
            .workspace
            .lock()
            .map_err(|e| e.to_string())?
            .get_root()
            .ok_or_else(|| "No workspace open".to_string())?;
        let eng = WorkspaceIndexEngine::new(root);
        eng.rebuild_index_sync();
        if let Ok(mut guard) = state.workspace_index.write() {
            *guard = Some(eng.clone());
        }
        eng
    };
    Ok(engine.query_fast_index(&query, active_file.as_deref(), top_k.unwrap_or(5)))
}

#[tauri::command]
pub fn get_workspace_index_stats(state: State<AppState>) -> Result<WorkspaceIndexStats, String> {
    let engine_opt = state
        .workspace_index
        .read()
        .ok()
        .and_then(|g| g.as_ref().cloned());
    if let Some(eng) = engine_opt {
        return Ok(eng.stats());
    }
    let root = state
        .workspace
        .lock()
        .map_err(|e| e.to_string())?
        .get_root()
        .ok_or_else(|| "No workspace open".to_string())?;
    let eng = WorkspaceIndexEngine::new(root);
    Ok(eng.stats())
}

fn ensure_spec_tree_initialized(state: &State<AppState>) -> Result<(), String> {
    let needs = state
        .spec_tree
        .read()
        .map(|g| g.is_none())
        .unwrap_or(true);
    if !needs {
        return Ok(());
    }
    let root = state
        .workspace
        .lock()
        .map_err(|e| e.to_string())?
        .get_root()
        .ok_or_else(|| "No workspace open".to_string())?;
    let state_dir = orbital_core_dir().join("workspace_state");
    let eng = SpecTreeEngine::new(root, state_dir);
    let mut guard = state.spec_tree.write().map_err(|e| e.to_string())?;
    if guard.is_none() {
        *guard = Some(eng);
    }
    Ok(())
}

fn ensure_memory_graph_initialized(state: &State<AppState>) -> Result<(), String> {
    let needs = state
        .memory_graph
        .read()
        .map(|g| g.is_none())
        .unwrap_or(true);
    if !needs {
        return Ok(());
    }
    let root = state
        .workspace
        .lock()
        .map_err(|e| e.to_string())?
        .get_root()
        .ok_or_else(|| "No workspace open".to_string())?;
    let state_dir = orbital_core_dir().join("workspace_state");
    let eng = MemoryGraphEngine::new(root, state_dir);
    let mut guard = state.memory_graph.write().map_err(|e| e.to_string())?;
    if guard.is_none() {
        *guard = Some(eng);
    }
    Ok(())
}

fn broadcast_sync(
    app: &AppHandle,
    state: &State<AppState>,
    kind: SyncEventKind,
    source: &str,
    target_path: Option<String>,
    summary: String,
    payload: serde_json::Value,
) {
    if let Ok(mut bus) = state.sync_bus.lock() {
        emit_sync_event(Some(app), &mut bus, kind, source, target_path, summary, payload);
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpecTreeWithPromptSummary {
    pub tree: ProjectSpecTree,
    pub prompt_summary: String,
}

#[tauri::command(rename_all = "camelCase")]
pub fn get_spec_tree_snapshot(state: State<AppState>) -> Result<SpecTreeWithPromptSummary, String> {
    ensure_spec_tree_initialized(&state)?;
    let idx_opt = state.workspace_index.read().ok().and_then(|g| g.as_ref().cloned());
    let mut guard = state.spec_tree.write().map_err(|e| e.to_string())?;
    let eng = guard.as_mut().ok_or_else(|| "SpecTreeEngine unavailable".to_string())?;
    if eng.snapshot().modules.is_empty() {
        let _ = eng.scan_and_sync_modules(idx_opt.as_ref());
    }
    Ok(SpecTreeWithPromptSummary {
        tree: eng.snapshot(),
        prompt_summary: eng.render_compact_prompt_summary(),
    })
}

#[tauri::command(rename_all = "camelCase")]
pub fn sync_spec_tree_modules(
    app: AppHandle,
    state: State<AppState>,
) -> Result<ProjectSpecTree, String> {
    ensure_spec_tree_initialized(&state)?;
    let idx_opt = state.workspace_index.read().ok().and_then(|g| g.as_ref().cloned());
    let tree = {
        let mut guard = state.spec_tree.write().map_err(|e| e.to_string())?;
        let eng = guard.as_mut().ok_or_else(|| "SpecTreeEngine unavailable".to_string())?;
        eng.scan_and_sync_modules(idx_opt.as_ref())?
    };
    broadcast_sync(
        &app,
        &state,
        SyncEventKind::SpecTreeUpdated,
        "spec_tree_engine",
        None,
        format!("Synced {} module(s)", tree.modules.len()),
        serde_json::json!({ "moduleCount": tree.modules.len() }),
    );
    Ok(tree)
}

#[tauri::command(rename_all = "camelCase")]
pub fn decompose_goal_task_dag(
    app: AppHandle,
    state: State<AppState>,
    goal: String,
    candidate_files: Option<Vec<String>>,
    custom_nodes: Option<Vec<CustomDagNodeInput>>,
) -> Result<TaskDag, String> {
    ensure_spec_tree_initialized(&state)?;
    let dag = {
        let mut guard = state.spec_tree.write().map_err(|e| e.to_string())?;
        let eng = guard.as_mut().ok_or_else(|| "SpecTreeEngine unavailable".to_string())?;
        eng.decompose_goal_into_dag(&goal, &candidate_files.unwrap_or_default(), custom_nodes)?
    };
    if let Ok(mut orch) = state.orchestrator.lock() {
        orch.begin_planning(&goal);
    }
    broadcast_sync(
        &app,
        &state,
        SyncEventKind::TaskDagUpdated,
        "spec_tree_engine",
        None,
        format!("Created Task DAG ({} nodes)", dag.nodes.len()),
        serde_json::json!({ "dagId": dag.dag_id, "nodeCount": dag.nodes.len() }),
    );
    Ok(dag)
}

#[tauri::command(rename_all = "camelCase")]
pub fn update_dag_task_status(
    app: AppHandle,
    state: State<AppState>,
    node_id: String,
    status: TaskNodeStatus,
    proof: Option<TaskVerificationProof>,
    failure_reason: Option<String>,
) -> Result<Option<TaskDag>, String> {
    ensure_spec_tree_initialized(&state)?;
    let dag_opt = {
        let mut guard = state.spec_tree.write().map_err(|e| e.to_string())?;
        let eng = guard.as_mut().ok_or_else(|| "SpecTreeEngine unavailable".to_string())?;
        eng.update_task_status(&node_id, status, proof, failure_reason)?
    };
    broadcast_sync(
        &app,
        &state,
        SyncEventKind::TaskDagUpdated,
        "spec_tree_engine",
        None,
        format!("DAG node '{}' -> {:?}", node_id, status),
        serde_json::json!({ "nodeId": node_id, "status": status }),
    );
    Ok(dag_opt)
}

#[tauri::command(rename_all = "camelCase")]
pub fn mark_spec_file_status(
    app: AppHandle,
    state: State<AppState>,
    file_path: String,
    status: ModuleNodeStatus,
) -> Result<bool, String> {
    ensure_spec_tree_initialized(&state)?;
    let changed = {
        let mut guard = state.spec_tree.write().map_err(|e| e.to_string())?;
        let eng = guard.as_mut().ok_or_else(|| "SpecTreeEngine unavailable".to_string())?;
        eng.mark_file_status(&file_path, status)?
    };
    if changed {
        broadcast_sync(
            &app,
            &state,
            SyncEventKind::SpecTreeUpdated,
            "spec_tree_engine",
            Some(file_path.clone()),
            format!("Module '{}' marked {:?}", file_path, status),
            serde_json::json!({ "status": status }),
        );
    }
    Ok(changed)
}

#[tauri::command(rename_all = "camelCase")]
pub fn orchestrator_start_next_node(
    app: AppHandle,
    state: State<AppState>,
) -> Result<Option<TaskDagNode>, String> {
    ensure_spec_tree_initialized(&state)?;
    let mut st_guard = state.spec_tree.write().map_err(|e| e.to_string())?;
    let st_eng = st_guard.as_mut().ok_or_else(|| "SpecTreeEngine unavailable".to_string())?;
    let mut orch = state.orchestrator.lock().map_err(|e| e.to_string())?;
    let node_opt = orch.start_next_ready_node(st_eng)?;
    let snap = orch.snapshot(st_eng);
    drop(orch);
    drop(st_guard);

    broadcast_sync(
        &app,
        &state,
        SyncEventKind::OrchestratorPhaseChanged,
        "orchestrator_engine",
        None,
        snap.last_transition_reason.clone(),
        serde_json::to_value(&snap).unwrap_or_default(),
    );
    Ok(node_opt)
}

#[tauri::command(rename_all = "camelCase")]
pub fn orchestrator_record_verification(
    app: AppHandle,
    state: State<AppState>,
    node_id: String,
    lsp_errors: usize,
    test_summary: Option<String>,
    tests_passed: bool,
    diff_hash: Option<String>,
) -> Result<OrchestratorStateSnapshot, String> {
    ensure_spec_tree_initialized(&state)?;
    let snap = {
        let mut st_guard = state.spec_tree.write().map_err(|e| e.to_string())?;
        let st_eng = st_guard.as_mut().ok_or_else(|| "SpecTreeEngine unavailable".to_string())?;
        let mut orch = state.orchestrator.lock().map_err(|e| e.to_string())?;
        orch.record_verification_outcome(st_eng, &node_id, lsp_errors, test_summary, tests_passed, diff_hash)?
    };
    broadcast_sync(
        &app,
        &state,
        SyncEventKind::OrchestratorPhaseChanged,
        "orchestrator_engine",
        None,
        snap.last_transition_reason.clone(),
        serde_json::to_value(&snap).unwrap_or_default(),
    );
    Ok(snap)
}

#[tauri::command(rename_all = "camelCase")]
pub fn get_orchestrator_snapshot(state: State<AppState>) -> Result<OrchestratorStateSnapshot, String> {
    ensure_spec_tree_initialized(&state)?;
    let st_guard = state.spec_tree.read().map_err(|e| e.to_string())?;
    let st_eng = st_guard.as_ref().ok_or_else(|| "SpecTreeEngine unavailable".to_string())?;
    let orch = state.orchestrator.lock().map_err(|e| e.to_string())?;
    Ok(orch.snapshot(st_eng))
}

#[tauri::command(rename_all = "camelCase")]
pub fn query_hybrid_memory(
    state: State<AppState>,
    query: String,
    active_file: Option<String>,
    top_k: Option<usize>,
) -> Result<HybridMemoryQueryResult, String> {
    ensure_memory_graph_initialized(&state)?;
    let mut guard = state.memory_graph.write().map_err(|e| e.to_string())?;
    let eng = guard.as_mut().ok_or_else(|| "MemoryGraphEngine unavailable".to_string())?;
    Ok(eng.query_hybrid(&query, active_file.as_deref(), top_k.unwrap_or(5)))
}

#[tauri::command(rename_all = "camelCase")]
pub fn upsert_hybrid_memory(
    app: AppHandle,
    state: State<AppState>,
    class: MemoryClass,
    title: String,
    content: String,
    file_paths: Option<Vec<String>>,
    symbols: Option<Vec<String>>,
    importance: Option<u8>,
    pinned: Option<bool>,
) -> Result<HybridMemoryEntry, String> {
    ensure_memory_graph_initialized(&state)?;
    let entry = {
        let mut guard = state.memory_graph.write().map_err(|e| e.to_string())?;
        let eng = guard.as_mut().ok_or_else(|| "MemoryGraphEngine unavailable".to_string())?;
        eng.upsert_memory(
            class,
            &title,
            &content,
            file_paths.unwrap_or_default(),
            symbols.unwrap_or_default(),
            importance.unwrap_or(4),
            pinned.unwrap_or(false),
        )?
    };
    broadcast_sync(
        &app,
        &state,
        SyncEventKind::MemoryLearned,
        "memory_graph_engine",
        entry.file_paths.first().cloned(),
        format!("Learned {}: {}", entry.class.as_str(), entry.title),
        serde_json::to_value(&entry).unwrap_or_default(),
    );
    Ok(entry)
}

#[tauri::command(rename_all = "camelCase")]
pub fn list_hybrid_memories(state: State<AppState>) -> Result<Vec<HybridMemoryEntry>, String> {
    ensure_memory_graph_initialized(&state)?;
    let guard = state.memory_graph.read().map_err(|e| e.to_string())?;
    let eng = guard.as_ref().ok_or_else(|| "MemoryGraphEngine unavailable".to_string())?;
    Ok(eng.list_entries())
}

#[tauri::command(rename_all = "camelCase")]
pub fn pin_hybrid_memory(
    app: AppHandle,
    state: State<AppState>,
    id: String,
    pinned: bool,
) -> Result<bool, String> {
    ensure_memory_graph_initialized(&state)?;
    let ok = {
        let mut guard = state.memory_graph.write().map_err(|e| e.to_string())?;
        let eng = guard.as_mut().ok_or_else(|| "MemoryGraphEngine unavailable".to_string())?;
        eng.set_pinned(&id, pinned)?
    };
    if ok {
        broadcast_sync(
            &app,
            &state,
            SyncEventKind::MemoryLearned,
            "memory_graph_engine",
            None,
            format!("{} memory {}", if pinned { "Pinned" } else { "Unpinned" }, id),
            serde_json::json!({ "id": id, "pinned": pinned }),
        );
    }
    Ok(ok)
}

#[tauri::command(rename_all = "camelCase")]
pub fn delete_hybrid_memory(
    app: AppHandle,
    state: State<AppState>,
    id: String,
) -> Result<bool, String> {
    ensure_memory_graph_initialized(&state)?;
    let ok = {
        let mut guard = state.memory_graph.write().map_err(|e| e.to_string())?;
        let eng = guard.as_mut().ok_or_else(|| "MemoryGraphEngine unavailable".to_string())?;
        eng.delete_entry(&id)?
    };
    if ok {
        broadcast_sync(
            &app,
            &state,
            SyncEventKind::MemoryLearned,
            "memory_graph_engine",
            None,
            format!("Deleted memory {}", id),
            serde_json::json!({ "id": id, "deleted": true }),
        );
    }
    Ok(ok)
}

#[tauri::command(rename_all = "camelCase")]
pub fn update_memory_file_edges(
    state: State<AppState>,
    source_file: String,
    imports: Option<Vec<String>>,
    calls: Option<Vec<String>>,
) -> Result<usize, String> {
    ensure_memory_graph_initialized(&state)?;
    let mut guard = state.memory_graph.write().map_err(|e| e.to_string())?;
    let eng = guard.as_mut().ok_or_else(|| "MemoryGraphEngine unavailable".to_string())?;
    eng.update_file_edges(
        &source_file,
        &imports.unwrap_or_default(),
        &calls.unwrap_or_default(),
    )
}

#[tauri::command(rename_all = "camelCase")]
pub fn record_user_rejection_feedback(
    app: AppHandle,
    state: State<AppState>,
    file_path: String,
    action: String,
    rejected_content: String,
    preferred_content: Option<String>,
) -> Result<HybridMemoryEntry, String> {
    ensure_memory_graph_initialized(&state)?;
    let entry = {
        let mut guard = state.memory_graph.write().map_err(|e| e.to_string())?;
        let eng = guard.as_mut().ok_or_else(|| "MemoryGraphEngine unavailable".to_string())?;
        eng.record_user_rejection_feedback(
            &file_path,
            &action,
            &rejected_content,
            preferred_content.as_deref(),
        )?
    };
    broadcast_sync(
        &app,
        &state,
        SyncEventKind::MemoryLearned,
        "vfs_feedback",
        Some(file_path),
        format!("Learned correction: {}", entry.title),
        serde_json::to_value(&entry).unwrap_or_default(),
    );
    Ok(entry)
}

#[tauri::command(rename_all = "camelCase")]
pub fn get_speculative_pairing(
    installed_models: Vec<String>,
    preferred_primary: Option<String>,
    state: State<AppState>,
) -> Result<DualModelPairing, String> {
    let pairing = speculative_engine::select_dual_model_pairing(
        &installed_models,
        preferred_primary.as_deref(),
    );
    if let Ok(mut tel) = state.speculative_telemetry.write() {
        tel.fast_worker_model = pairing.fast_worker_model.clone();
        tel.primary_model = pairing.primary_coder_model.clone();
        tel.dual_mode_active = pairing.dual_mode_active;
    }
    Ok(pairing)
}

#[tauri::command(rename_all = "camelCase")]
pub fn prefetch_speculative_context_cmd(
    app: AppHandle,
    state: State<AppState>,
    candidate_paths: Vec<String>,
    session_id: Option<String>,
) -> Result<PrefetchReport, String> {
    let root = state
        .workspace
        .lock()
        .map_err(|e| e.to_string())?
        .get_root()
        .ok_or_else(|| "No workspace open".to_string())?;
    let idx_opt = state.workspace_index.read().ok().and_then(|g| g.as_ref().cloned());
    let mut ram = state.context_cache.write().map_err(|e| e.to_string())?;
    let report = speculative_engine::prefetch_speculative_context(
        &root,
        &candidate_paths,
        idx_opt.as_ref(),
        &mut ram,
        session_id.as_deref().unwrap_or("active"),
    );
    drop(ram);
    if let Ok(mut tel) = state.speculative_telemetry.write() {
        tel.prefetch_hits += report.chunks_stored as u64;
        tel.last_prefetched_files = report.prefetched_files.clone();
    }
    broadcast_sync(
        &app,
        &state,
        SyncEventKind::SpeculativeMetricsUpdated,
        "speculative_engine",
        None,
        format!("Pre-warmed {} file slice(s) in {:.1}ms", report.chunks_stored, report.elapsed_ms),
        serde_json::to_value(&report).unwrap_or_default(),
    );
    Ok(report)
}

#[tauri::command(rename_all = "camelCase")]
pub fn get_speculative_telemetry(state: State<AppState>) -> Result<SpeculativeTelemetry, String> {
    let tel = state.speculative_telemetry.read().map_err(|e| e.to_string())?;
    Ok(tel.clone())
}

#[tauri::command(rename_all = "camelCase")]
pub fn record_speculative_metrics(
    app: AppHandle,
    state: State<AppState>,
    fast_worker_model: Option<String>,
    primary_model: Option<String>,
    fast_worker_latency_ms: Option<u64>,
    primary_tok_per_sec: Option<f64>,
    dual_mode_active: Option<bool>,
) -> Result<SpeculativeTelemetry, String> {
    let snap = {
        let mut tel = state.speculative_telemetry.write().map_err(|e| e.to_string())?;
        if let Some(m) = fast_worker_model {
            tel.fast_worker_model = m;
        }
        if let Some(m) = primary_model {
            tel.primary_model = m;
        }
        if let Some(ms) = fast_worker_latency_ms {
            tel.fast_worker_latency_ms = ms;
        }
        if let Some(tps) = primary_tok_per_sec {
            tel.primary_tok_per_sec = tps;
        }
        if let Some(d) = dual_mode_active {
            tel.dual_mode_active = d;
        }
        tel.clone()
    };
    broadcast_sync(
        &app,
        &state,
        SyncEventKind::SpeculativeMetricsUpdated,
        "speculative_engine",
        None,
        format!(
            "Worker={} ({}ms) · Primary={} ({:.1} tok/s)",
            snap.fast_worker_model,
            snap.fast_worker_latency_ms,
            snap.primary_model,
            snap.primary_tok_per_sec
        ),
        serde_json::to_value(&snap).unwrap_or_default(),
    );
    Ok(snap)
}

#[tauri::command(rename_all = "camelCase")]
pub fn get_sync_bus_history(state: State<AppState>, limit: Option<usize>) -> Result<Vec<SyncBusEvent>, String> {
    let bus = state.sync_bus.lock().map_err(|e| e.to_string())?;
    Ok(bus.recent(limit.unwrap_or(50)))
}

#[tauri::command(rename_all = "camelCase")]
pub fn emit_frontend_sync_event(
    app: AppHandle,
    state: State<AppState>,
    kind: SyncEventKind,
    source: String,
    target_path: Option<String>,
    summary: String,
    payload: Option<serde_json::Value>,
) -> Result<SyncBusEvent, String> {
    let mut bus = state.sync_bus.lock().map_err(|e| e.to_string())?;
    Ok(emit_sync_event(
        Some(&app),
        &mut bus,
        kind,
        source,
        target_path,
        summary,
        payload.unwrap_or_else(|| serde_json::json!({})),
    ))
}
