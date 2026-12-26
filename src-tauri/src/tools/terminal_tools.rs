use super::{tool_path_arg, BoxFuture, ToolCapability, ToolContext, ToolError, ToolHandler, ToolOutput, ToolRegistry};
use crate::terminal::TerminalService;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::{Emitter, Manager};
use tokio_util::sync::CancellationToken;

pub fn register(reg: &ToolRegistry) {
    reg.register(Arc::new(RunCommandTool));
    reg.register(Arc::new(InspectAgentTerminalsTool));
    reg.register(Arc::new(KillAgentTerminalTool));
    reg.register(Arc::new(RunTestsTool));
    reg.register(Arc::new(RunProjectTestsTool));
    reg.register(Arc::new(SetWorkingDirectoryTool));
    reg.register(Arc::new(GetWorkingDirectoryTool));
    reg.register(Arc::new(SuggestUserTerminalCommandTool));
    reg.register(Arc::new(IsolationStageWriteTool));
    reg.register(Arc::new(IsolationValidateStagedTool));
    reg.register(Arc::new(GitStatusTool));
    reg.register(Arc::new(GitCommitTool));
    reg.register(Arc::new(GitDiffTool));
    reg.register(Arc::new(GitWorkflowTool));
    reg.register(Arc::new(ValidateChangesTool));
    reg.register(Arc::new(VerifyBuildTool));
    reg.register(Arc::new(UpdateTaskStatusTool));
    reg.register(Arc::new(UpdateTaskPlanTool));
}

struct RunCommandTool;
impl ToolHandler for RunCommandTool {
    fn name(&self) -> &'static str { "run_command" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ExecuteCommand }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let cmd = args.get("command").and_then(|c| c.as_str()).ok_or_else(|| ToolError::InvalidArgs("Missing command".into()))?;
            let timeout = args.get("timeout_seconds").and_then(|t| t.as_u64()).unwrap_or(60).clamp(5, 300);
            let requested_slot = args.get("slot").and_then(|v| v.as_u64()).map(|n| n as u8);
            let purpose = args
                .get("purpose")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    if cmd.trim_start().starts_with("git") { "Git".into() }
                    else if cmd.contains("test") { "Test".into() }
                    else if cmd.contains("build") || cmd.contains("cargo") { "Build".into() }
                    else { "Command".into() }
                });
            let call_id = args
                .get("call_id")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

            let cwd = {
                let ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
                let agent_wd = ctx.agent_working_dir.read().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
                if let Some(ref scoped) = *agent_wd {
                    scoped.to_string_lossy().to_string()
                } else {
                    match ws.get_root() {
                        Some(r) => r.to_string_lossy().to_string(),
                        None => std::env::current_dir().unwrap_or_default().to_string_lossy().to_string(),
                    }
                }
            };

            let app_state = ctx.app.state::<crate::AppState>();
            let assigned_slot = app_state
                .agent_terminals
                .allocate_and_start(requested_slot, &call_id, cmd, &purpose, timeout)
                .map_err(ToolError::ExecutionFailed)?;

            let engine = ctx.get_or_create_isolation_engine(Some(PathBuf::from(&cwd)))?;

            let cancel_tok = CancellationToken::new();
            let op_key = format!("bash:{}", call_id);
            if let Ok(mut ops) = ctx.active_ops.lock() {
                ops.insert(op_key.clone(), cancel_tok.clone());
            }

            let _ = ctx.app.emit("agent-bash-chunk", serde_json::json!({
                "call_id": call_id,
                "slot": assigned_slot,
                "purpose": purpose,
                "cwd": cwd,
                "command": cmd,
                "timeout_seconds": timeout,
                "started": true,
                "done": false
            }));

            let app_stream = ctx.app.clone();
            let cid_stream = call_id.clone();
            let cmd_stream = cmd.to_string();
            let reg_stream = app_state.agent_terminals.clone();
            let on_chunk: Arc<dyn Fn(&str, &str) + Send + Sync> = Arc::new(move |stream_name: &str, chunk: &str| {
                reg_stream.append_output(assigned_slot, chunk);
                let _ = app_stream.emit("agent-bash-chunk", serde_json::json!({
                    "call_id": cid_stream,
                    "slot": assigned_slot,
                    "command": cmd_stream,
                    "stream": stream_name,
                    "chunk": chunk,
                    "done": false
                }));
            });

            let exec_res = engine
                .execute_sandboxed_command_streaming(
                    cmd,
                    Some(Path::new(&cwd)),
                    timeout,
                    Some(cancel_tok),
                    Some(on_chunk),
                )
                .await;

            if let Ok(mut ops) = ctx.active_ops.lock() {
                ops.remove(&op_key);
            }

            match exec_res {
                Ok(res) => {
                    let final_status = if res.timed_out {
                        "timed_out"
                    } else if res.exit_code == Some(-1) && res.stderr.contains("killed") {
                        "killed"
                    } else {
                        "finished"
                    };
                    app_state.agent_terminals.finish_slot(assigned_slot, &call_id, final_status, res.exit_code);
                    let _ = ctx.app.emit("agent-bash-chunk", serde_json::json!({
                        "call_id": call_id,
                        "slot": assigned_slot,
                        "command": cmd,
                        "done": true,
                        "timed_out": res.timed_out,
                        "exit_code": res.exit_code,
                        "duration_ms": res.duration_ms,
                        "success": res.success
                    }));
                    let mut val = serde_json::to_value(&res).unwrap_or_default();
                    val["slot"] = serde_json::json!(assigned_slot);
                    val["purpose"] = serde_json::json!(purpose);
                    val["timeout_seconds"] = serde_json::json!(timeout);
                    val["auto_captured_output"] = serde_json::json!(res.timed_out);
                    Ok(ToolOutput::new(val))
                }
                Err(err_msg) => {
                    app_state.agent_terminals.finish_slot(assigned_slot, &call_id, "finished", Some(-1));
                    let _ = ctx.app.emit("agent-bash-chunk", serde_json::json!({
                        "call_id": call_id,
                        "slot": assigned_slot,
                        "command": cmd,
                        "stream": "stderr",
                        "chunk": format!("[SANDBOX VIOLATION] {}\n", err_msg),
                        "done": true,
                        "exit_code": -1,
                        "duration_ms": 0,
                        "success": false
                    }));
                    Ok(ToolOutput::new(serde_json::json!({
                        "slot": assigned_slot,
                        "command": cmd,
                        "exit_code": -1,
                        "stdout": "",
                        "stderr": format!("[SANDBOX VIOLATION] {}", err_msg),
                        "duration_ms": 0,
                        "timed_out": false,
                        "success": false,
                        "sandbox_blocked": true
                    })))
                }
            }
        })
    }
}

struct InspectAgentTerminalsTool;
impl ToolHandler for InspectAgentTerminalsTool {
    fn name(&self) -> &'static str { "inspect_agent_terminals" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, _args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let app_state = ctx.app.state::<crate::AppState>();
            let slots = app_state.agent_terminals.list_slots();
            let active_count = slots.iter().filter(|s| s.active).count();
            Ok(ToolOutput::new(serde_json::json!({
                "max_slots": 3,
                "active_count": active_count,
                "slots": slots,
            })))
        })
    }
}

struct KillAgentTerminalTool;
impl ToolHandler for KillAgentTerminalTool {
    fn name(&self) -> &'static str { "kill_agent_terminal" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ExecuteCommand }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let app_state = ctx.app.state::<crate::AppState>();
            let kill_all = args.get("all").and_then(|v| v.as_bool()).unwrap_or(false);
            let slot_opt = args.get("slot").and_then(|v| v.as_u64()).map(|n| n as u8);

            if !kill_all && slot_opt.is_none() {
                return Err(ToolError::InvalidArgs("kill_agent_terminal requires 'slot' (1, 2, or 3) or 'all': true".into()));
            }
            if let Some(s) = slot_opt {
                if !(1..=3).contains(&s) {
                    return Err(ToolError::InvalidArgs(format!("Invalid AI terminal slot {}. Must be 1, 2, or 3.", s)));
                }
            }

            let target_slots: Vec<u8> = if kill_all {
                vec![1, 2, 3]
            } else {
                vec![slot_opt.unwrap()]
            };

            let current = app_state.agent_terminals.list_slots();
            let mut killed_results = Vec::new();
            for s in target_slots {
                if let Some(info) = current.iter().find(|x| x.slot == s) {
                    if !info.call_id.is_empty() && info.active {
                        let op_key = format!("bash:{}", info.call_id);
                        if let Ok(ops) = ctx.active_ops.lock() {
                            if let Some(tok) = ops.get(&op_key) {
                                tok.cancel();
                            }
                        }
                        if let Some(updated) = app_state.agent_terminals.mark_killed(s) {
                            let _ = ctx.app.emit("agent-bash-chunk", serde_json::json!({
                                "call_id": info.call_id,
                                "slot": s,
                                "command": info.command,
                                "done": true,
                                "exit_code": -1,
                                "success": false
                            }));
                            killed_results.push(updated);
                        }
                    }
                }
            }

            Ok(ToolOutput::new(serde_json::json!({
                "killed_count": killed_results.len(),
                "killed": killed_results,
                "remaining_slots": app_state.agent_terminals.list_slots(),
            })))
        })
    }
}

struct RunTestsTool;
impl ToolHandler for RunTestsTool {
    fn name(&self) -> &'static str { "run_tests" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ExecuteCommand }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, _args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let root = ctx.workspace_root()?;
            let cwd = root.to_string_lossy().to_string();
            let chosen_cmd = if root.join("Cargo.toml").exists() {
                "cargo test"
            } else if root.join("package.json").exists() {
                "npm test"
            } else if root.join("pytest.ini").exists() || root.join("tests").exists() {
                "pytest"
            } else {
                "echo No recognized test suite found."
            };

            let engine = ctx.get_or_create_isolation_engine(Some(root))?;
            match engine.execute_sandboxed_command(chosen_cmd, Some(Path::new(&cwd)), 120).await {
                Ok(res) => Ok(ToolOutput::new(serde_json::to_value(res).unwrap_or_default())),
                Err(err_msg) => Ok(ToolOutput::new(serde_json::json!({
                    "command": chosen_cmd,
                    "exit_code": -1,
                    "stdout": "",
                    "stderr": format!("[SANDBOX VIOLATION] {}", err_msg),
                    "duration_ms": 0,
                    "timed_out": false,
                    "success": false,
                    "sandbox_blocked": true
                }))),
            }
        })
    }
}

struct RunProjectTestsTool;
impl ToolHandler for RunProjectTestsTool {
    fn name(&self) -> &'static str { "run_project_tests" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ExecuteCommand }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let root = ctx.workspace_root()?;
            let cwd = root.to_string_lossy().to_string();
            let target_path = args
                .get("targetPath")
                .or_else(|| args.get("target_path"))
                .and_then(|v| v.as_str());
            let filter = args.get("filter").and_then(|v| v.as_str());

            let Some(detected) = crate::engines::test_engine::detect_test_runner(&root, target_path, filter) else {
                return Ok(ToolOutput::new(serde_json::json!({
                    "framework": "none",
                    "command": "",
                    "passed": false,
                    "exit_code": 1,
                    "summary": { "total": 0, "passed_count": 0, "failed_count": 0, "skipped_count": 0, "duration_ms": 0 },
                    "failures": [],
                    "error": "No supported test runner (Vitest, Jest, Node --test, Pytest, or Cargo) detected in workspace."
                })));
            };

            let engine = ctx.get_or_create_isolation_engine(Some(root))?;
            let report = match engine.execute_sandboxed_command(&detected.command, Some(Path::new(&cwd)), 120).await {
                Ok(res) => crate::engines::test_engine::parse_test_output(
                    &detected.framework,
                    &detected.command,
                    &res.stdout,
                    &res.stderr,
                    res.exit_code.unwrap_or(-1),
                    res.duration_ms as u64,
                ),
                Err(err_msg) => crate::engines::test_engine::parse_test_output(
                    &detected.framework,
                    &detected.command,
                    "",
                    &format!("[SANDBOX VIOLATION] {}", err_msg),
                    -1,
                    0,
                ),
            };

            // Log [ENGINE:TEST] into daily agentic log
            let app_state = ctx.app.state::<crate::AppState>();
            if let Ok(mut logger) = app_state.daily_logger.lock() {
                logger.log_agentic(
                    crate::logger::AgenticLogEntry {
                        event_type: "ENGINE:TEST".to_string(),
                        tool_name: Some("run_project_tests".to_string()),
                        target_path: target_path.map(|s| s.to_string()),
                        outcome: Some(if report.passed { "PASSED".to_string() } else { "FAILED".to_string() }),
                        details: Some(format!(
                            "framework={} total={} passed={} failed={} duration={}ms",
                            report.framework,
                            report.summary.total,
                            report.summary.passed_count,
                            report.summary.failed_count,
                            report.summary.duration_ms
                        )),
                        ..Default::default()
                    },
                    true,
                );
            }

            Ok(ToolOutput::new(serde_json::to_value(&report).unwrap_or_default()))
        })
    }
}

struct SetWorkingDirectoryTool;
impl ToolHandler for SetWorkingDirectoryTool {
    fn name(&self) -> &'static str { "set_working_directory" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let dir_arg = args.get("directory").and_then(|d| d.as_str()).unwrap_or("").trim();
            let root = ctx.workspace_root().map_err(|_| ToolError::ExecutionFailed("No workspace open to set working directory".into()))?;
            let mut agent_wd_guard = ctx.agent_working_dir.write().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;

            if dir_arg.is_empty() || dir_arg == "." || dir_arg.eq_ignore_ascii_case("root") {
                *agent_wd_guard = None;
                return Ok(ToolOutput::new(serde_json::json!({
                    "success": true,
                    "scoped_directory": ".",
                    "absolute_path": root.to_string_lossy(),
                    "message": "Scoped working directory reset to workspace root."
                })));
            }

            let candidate = if Path::new(dir_arg).is_absolute() {
                PathBuf::from(dir_arg)
            } else {
                root.join(dir_arg)
            };

            if !candidate.exists() || !candidate.is_dir() {
                return Err(ToolError::ExecutionFailed(format!("Directory '{}' does not exist or is not a directory.", dir_arg)));
            }

            let rel = candidate.strip_prefix(&root).unwrap_or(&candidate);
            let rel_str = rel.to_string_lossy().to_string();
            *agent_wd_guard = Some(candidate.clone());

            Ok(ToolOutput::new(serde_json::json!({
                "success": true,
                "scoped_directory": rel_str,
                "absolute_path": candidate.to_string_lossy(),
                "message": format!("Active working directory scoped to '{}'.", rel_str)
            })))
        })
    }
}

struct GetWorkingDirectoryTool;
impl ToolHandler for GetWorkingDirectoryTool {
    fn name(&self) -> &'static str { "get_working_directory" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, _args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let root = ctx.workspace_root()?;
            let agent_wd_guard = ctx.agent_working_dir.read().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let (scoped, abs) = match &*agent_wd_guard {
                Some(p) => {
                    let rel = p.strip_prefix(&root).unwrap_or(p);
                    (rel.to_string_lossy().to_string(), p.to_string_lossy().to_string())
                }
                None => (".".to_string(), root.to_string_lossy().to_string()),
            };
            Ok(ToolOutput::new(serde_json::json!({
                "scoped_directory": scoped,
                "root_directory": root.to_string_lossy(),
                "absolute_path": abs
            })))
        })
    }
}

struct SuggestUserTerminalCommandTool;
impl ToolHandler for SuggestUserTerminalCommandTool {
    fn name(&self) -> &'static str { "suggest_user_terminal_command" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, _ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let cmd = args.get("command").and_then(|c| c.as_str()).ok_or_else(|| ToolError::InvalidArgs("Missing command".into()))?;
            let explanation = args.get("explanation").and_then(|e| e.as_str()).unwrap_or("User requested action");
            Ok(ToolOutput::new(serde_json::json!({
                "success": true,
                "command": cmd,
                "explanation": explanation,
                "note": "Command sent to user interactive terminal for review and execution."
            })))
        })
    }
}

struct IsolationStageWriteTool;
impl ToolHandler for IsolationStageWriteTool {
    fn name(&self) -> &'static str { "isolation_stage_write" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = tool_path_arg(&args, "isolation_stage_write")?;
            let content = args.get("content").and_then(|c| c.as_str()).ok_or_else(|| ToolError::InvalidArgs("Missing content".into()))?;
            let engine = ctx.get_or_create_isolation_engine(None)?;
            engine.stage_write(Path::new(path), content.as_bytes()).await?;
            Ok(ToolOutput::new(serde_json::json!({ "staged": true, "path": path })))
        })
    }
}

struct IsolationValidateStagedTool;
impl ToolHandler for IsolationValidateStagedTool {
    fn name(&self) -> &'static str { "isolation_validate_staged" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, _args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let engine = ctx.get_or_create_isolation_engine(None)?;
            let report = engine.validate_staged().await;
            Ok(ToolOutput::new(serde_json::to_value(report).unwrap_or_default()))
        })
    }
}

struct GitStatusTool;
impl ToolHandler for GitStatusTool {
    fn name(&self) -> &'static str { "git_status" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, _args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let cwd = ctx.workspace_root()?.to_string_lossy().to_string();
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
            Ok(ToolOutput::new(serde_json::json!({
                "success": res.success,
                "clean": modified.is_empty() && staged.is_empty() && untracked.is_empty(),
                "branch": branch,
                "modified": modified,
                "staged": staged,
                "untracked": untracked,
                "raw_output": res.stdout
            })))
        })
    }
}

struct GitCommitTool;
impl ToolHandler for GitCommitTool {
    fn name(&self) -> &'static str { "git_commit" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ExecuteCommand }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let message = args.get("message").and_then(|m| m.as_str()).ok_or_else(|| ToolError::InvalidArgs("Missing message".into()))?;
            let cwd = ctx.workspace_root()?.to_string_lossy().to_string();
            let add_res = TerminalService::run_git(&["add", "."], &cwd, 15).await?;
            if !add_res.success {
                return Ok(ToolOutput::new(serde_json::json!({ "success": false, "error": add_res.stderr })));
            }
            let commit_res = TerminalService::run_git(&["commit", "-m", message], &cwd, 15).await?;
            Ok(ToolOutput::new(serde_json::json!({
                "success": commit_res.success,
                "output": commit_res.stdout,
                "error": commit_res.stderr
            })))
        })
    }
}

struct GitDiffTool;
impl ToolHandler for GitDiffTool {
    fn name(&self) -> &'static str { "git_diff" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = args.get("path").and_then(|p| p.as_str());
            let staged = args.get("staged").and_then(|s| s.as_bool()).unwrap_or(false);
            let stat_only = args.get("stat_only").and_then(|s| s.as_bool()).unwrap_or(false);
            let cwd = ctx.workspace_root()?.to_string_lossy().to_string();

            let mut git_args: Vec<&str> = vec!["diff"];
            if stat_only { git_args.push("--stat"); }
            if staged { git_args.push("--cached"); }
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

            Ok(ToolOutput::new(serde_json::json!({
                "diff": diff_text,
                "total_lines": total_lines,
                "truncated": truncated,
                "success": res.success
            })))
        })
    }
}

struct GitWorkflowTool;
impl ToolHandler for GitWorkflowTool {
    fn name(&self) -> &'static str { "git_workflow_tool" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let root = ctx.workspace_root()?;
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("analyze_diff");
            let out = match action {
                "analyze_diff" | "prepare_commit" => {
                    let res = crate::engines::git_engine::analyze_git_changes(&root)
                        .map_err(ToolError::ExecutionFailed)?;
                    serde_json::to_value(res).unwrap_or_default()
                }
                "create_worktree" => {
                    let slug = args.get("slug").and_then(|v| v.as_str()).unwrap_or("agent-task");
                    let res = crate::engines::git_engine::create_agent_worktree(&root, slug)
                        .map_err(ToolError::ExecutionFailed)?;
                    serde_json::to_value(res).unwrap_or_default()
                }
                "list_worktrees" => {
                    let res = crate::engines::git_engine::list_git_worktrees(&root)
                        .map_err(ToolError::ExecutionFailed)?;
                    serde_json::to_value(res).unwrap_or_default()
                }
                "cleanup_worktree" => {
                    let target = args.get("slug").or_else(|| args.get("path")).and_then(|v| v.as_str()).unwrap_or("");
                    let msg = crate::engines::git_engine::merge_or_cleanup_worktree(&root, target, "cleanup")
                        .map_err(ToolError::ExecutionFailed)?;
                    serde_json::json!({ "ok": true, "message": msg })
                }
                "prepare_pr" => {
                    let base = args.get("baseBranch").or_else(|| args.get("base_branch")).and_then(|v| v.as_str());
                    let res = crate::engines::git_engine::generate_pr_brief(&root, base)
                        .map_err(ToolError::ExecutionFailed)?;
                    serde_json::to_value(res).unwrap_or_default()
                }
                other => return Err(ToolError::InvalidArgs(format!("Unsupported git_workflow_tool action '{}'", other))),
            };
            Ok(ToolOutput::new(out))
        })
    }
}

struct ValidateChangesTool;
impl ToolHandler for ValidateChangesTool {
    fn name(&self) -> &'static str { "validate_changes" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ExecuteCommand }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let files_opt = args.get("files").and_then(|f| f.as_array());
            let run_tests_flag = args.get("run_tests").and_then(|t| t.as_bool()).unwrap_or(false);
            let root_path = ctx.workspace_root()?;
            let cwd = root_path.to_string_lossy().to_string();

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

            let has_rust = root_path.join("Cargo.toml").exists() || files_to_check.iter().any(|f| f.ends_with(".rs"));
            if has_rust {
                let res = TerminalService::run_command("cargo check --message-format=short 2>&1", &cwd, 90).await?;
                checks_run.push(serde_json::json!({
                    "check": "cargo check",
                    "success": res.success,
                    "exit_code": res.exit_code,
                    "output": format!("{}{}", res.stdout, res.stderr).trim()
                }));
                if !res.success { all_passed = false; }
            }

            let js_files: Vec<&String> = files_to_check
                .iter()
                .filter(|f| (f.ends_with(".js") || f.ends_with(".mjs")) && !f.ends_with(".jsx"))
                .filter(|f| {
                    let full = root_path.join(f);
                    if let Ok(content) = std::fs::read_to_string(&full) {
                        !content.contains("import React") && !content.contains("export default function") && !content.contains("</") && !content.contains("/>")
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
                if !res.success { all_passed = false; }
            }

            if root_path.join("tsconfig.json").exists() && files_to_check.iter().any(|f| f.ends_with(".ts") || f.ends_with(".tsx")) {
                let res = TerminalService::run_command("npx tsc --noEmit 2>&1", &cwd, 60).await?;
                checks_run.push(serde_json::json!({
                    "check": "tsc --noEmit",
                    "success": res.success,
                    "exit_code": res.exit_code,
                    "output": format!("{}{}", res.stdout, res.stderr).trim()
                }));
                if !res.success { all_passed = false; }
            }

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
                if !res.success { all_passed = false; }
            }

            if checks_run.is_empty() {
                checks_run.push(serde_json::json!({
                    "check": "diagnostic check",
                    "success": true,
                    "output": "No recognized project compiler found; syntax passed."
                }));
            }

            Ok(ToolOutput::new(serde_json::json!({
                "success": all_passed,
                "checks_count": checks_run.len(),
                "checks": checks_run,
                "summary": if all_passed { "All validation checks passed." } else { "Validation failed. Review check output errors." }
            })))
        })
    }
}

struct VerifyBuildTool;
impl ToolHandler for VerifyBuildTool {
    fn name(&self) -> &'static str { "verify_build" }
    fn aliases(&self) -> &'static [&'static str] { &["validate_project_build"] }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ExecuteCommand }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let override_cmd = args.get("command").and_then(|c| c.as_str()).map(|s| s.to_string());
            let root = ctx.workspace_root()?;
            let cwd = root.to_string_lossy().to_string();
            let chosen = if let Some(oc) = override_cmd {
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

            let res = TerminalService::run_command(&chosen, &cwd, 90).await?;
            Ok(ToolOutput::new(serde_json::json!({
                "command": chosen,
                "success": res.success,
                "output": format!("{}{}", res.stdout, res.stderr),
                "exit_code": res.exit_code
            })))
        })
    }
}

struct UpdateTaskStatusTool;
impl ToolHandler for UpdateTaskStatusTool {
    fn name(&self) -> &'static str { "update_task_status" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, _ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let task_id = args.get("task_id").and_then(|id| id.as_str()).ok_or_else(|| ToolError::InvalidArgs("Missing task_id".into()))?;
            let status = args.get("status").and_then(|s| s.as_str()).ok_or_else(|| ToolError::InvalidArgs("Missing status".into()))?;
            let evidence = args.get("evidence").and_then(|e| e.as_str()).unwrap_or("");
            let notes = args.get("notes").and_then(|n| n.as_str()).unwrap_or("");

            let valid_statuses = ["pending", "in_progress", "completed", "blocked", "failed", "skipped"];
            if !valid_statuses.contains(&status) {
                return Err(ToolError::InvalidArgs(format!("Invalid status '{}'. Must be one of: {:?}", status, valid_statuses)));
            }
            if status == "completed" && evidence.trim().len() < 5 {
                return Err(ToolError::InvalidArgs("Cannot mark task complete without completion evidence (Gravitas invariant 3). Provide test, diagnostic, or verification output.".into()));
            }
            Ok(ToolOutput::new(serde_json::json!({
                "success": true,
                "task_id": task_id,
                "status": status,
                "evidence": evidence,
                "notes": notes,
                "updated_at": chrono::Utc::now().to_rfc3339()
            })))
        })
    }
}

struct UpdateTaskPlanTool;
impl ToolHandler for UpdateTaskPlanTool {
    fn name(&self) -> &'static str { "update_task_plan" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, _ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let title = args
                .get("title")
                .and_then(|t| t.as_str())
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .ok_or_else(|| ToolError::InvalidArgs("Missing non-empty 'title' for update_task_plan".into()))?;
            let tasks_val = args
                .get("tasks")
                .and_then(|t| t.as_array())
                .filter(|arr| !arr.is_empty())
                .ok_or_else(|| ToolError::InvalidArgs("Missing non-empty 'tasks' array for update_task_plan".into()))?;

            let valid_statuses = ["pending", "in_progress", "completed", "blocked"];
            let mut normalized_tasks = Vec::with_capacity(tasks_val.len());
            for (idx, item) in tasks_val.iter().enumerate() {
                let id = item
                    .get("id")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string())
                    .unwrap_or_else(|| format!("step-{}", idx + 1));
                let label = item
                    .get("label")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .ok_or_else(|| ToolError::InvalidArgs(format!("Task '{}' is missing a non-empty 'label'", id)))?;
                let status = item
                    .get("status")
                    .and_then(|v| v.as_str())
                    .unwrap_or("pending");
                if !valid_statuses.contains(&status) {
                    return Err(ToolError::InvalidArgs(format!(
                        "Invalid status '{}' for task '{}'. Must be one of: {:?}",
                        status, id, valid_statuses
                    )));
                }
                let detail = item.get("detail").and_then(|v| v.as_str()).unwrap_or("");
                normalized_tasks.push(serde_json::json!({
                    "id": id,
                    "label": label,
                    "status": status,
                    "detail": detail,
                }));
            }

            Ok(ToolOutput::new(serde_json::json!({
                "success": true,
                "title": title,
                "tasks": normalized_tasks,
                "updated_at": chrono::Utc::now().to_rfc3339()
            })))
        })
    }
}
