use crate::engines::{
    convention_engine::{self, ConventionCheckResult},
    goal_engine::{self, InitTurnGoalOutput},
    loop_guard_engine::LoopCheckVerdict,
    parser_engine::{self, ExtractedFileBlock},
    quality_engine::{self, QualityCheckResult},
    recovery_engine::{self, RecoveryPrescription},
    refactor_engine::{self, RefactorPlanResult},
    verification_engine::{self, TaskItemInput, TaskReconcileOutput},
    EngineTrace,
};
use crate::commands::vfs::get_or_create_vfs_engine;
use crate::logger::AgenticLogEntry;
use crate::AppState;
use serde::{Deserialize, Serialize};
use tauri::State;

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
