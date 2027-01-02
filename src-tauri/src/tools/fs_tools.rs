use super::{tool_path_arg, BoxFuture, ToolCapability, ToolContext, ToolError, ToolHandler, ToolOutput, ToolRegistry};
use crate::skills::SkillService;
use crate::workspace::WorkspaceService;
use std::sync::Arc;

pub fn register(reg: &ToolRegistry) {
    reg.register(Arc::new(WorkspaceInfoTool));
    reg.register(Arc::new(ListFilesTool));
    reg.register(Arc::new(ReadFileTool));
    reg.register(Arc::new(ReadFileLinesTool));
    reg.register(Arc::new(ReadMultipleFilesTool));
    reg.register(Arc::new(DeleteDirectoryTool));
    reg.register(Arc::new(BatchDeleteFilesTool));
    reg.register(Arc::new(CopyFileTool));
    reg.register(Arc::new(RenameFileTool));
    reg.register(Arc::new(RenameSymbolWorkspaceTool));
    reg.register(Arc::new(CreateDirectoryTool));
    reg.register(Arc::new(SearchFilesTool));
    reg.register(Arc::new(SearchCodebaseIndexTool));
    reg.register(Arc::new(FindSymbolTool));
    reg.register(Arc::new(GetProjectStructureTool));
    reg.register(Arc::new(ListSkillsTool));
    reg.register(Arc::new(ReadSkillTool));
    reg.register(Arc::new(ListEnabledMcpsTool));
    reg.register(Arc::new(InspectMcpServerTool));
    reg.register(Arc::new(SpawnParallelSubagentsTool));
}

struct WorkspaceInfoTool;
impl ToolHandler for WorkspaceInfoTool {
    fn name(&self) -> &'static str { "workspace_info" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, _args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let out = match ws.get_root() {
                Some(r) => serde_json::json!({
                    "root_path": r.to_string_lossy().replace('\\', "/"),
                    "name": r.file_name().map(|n| n.to_string_lossy()).unwrap_or_default(),
                }),
                None => serde_json::json!({ "error": "No workspace open" }),
            };
            Ok(ToolOutput::new(out))
        })
    }
}

struct ListFilesTool;
impl ToolHandler for ListFilesTool {
    fn name(&self) -> &'static str { "list_files" }
    fn aliases(&self) -> &'static [&'static str] {
        &["list_directory", "list_dir", "directory_tree", "get_directory_tree"]
    }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let max_depth = args.get("max_depth").and_then(|d| d.as_u64()).unwrap_or(3) as usize;
            let sub_path = args.get("path").and_then(|p| p.as_str()).map(|s| s.trim()).filter(|s| !s.is_empty() && *s != ".");
            let ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            if let Some(sub) = sub_path {
                let full = ws.resolve_and_validate(sub)?;
                if full.is_dir() {
                    let mut entries = Vec::new();
                    if let Ok(rd) = std::fs::read_dir(&full) {
                        for entry in rd.flatten().take(200) {
                            let name = entry.file_name().to_string_lossy().to_string();
                            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
                            entries.push(serde_json::json!({
                                "name": name,
                                "path": format!("{}/{}", sub.trim_end_matches('/'), name),
                                "is_dir": is_dir,
                            }));
                        }
                    }
                    return Ok(ToolOutput::new(serde_json::json!({ "path": sub, "entries": entries })));
                }
            }
            let tree = ws.get_file_tree(max_depth)?;
            Ok(ToolOutput::new(serde_json::to_value(tree).unwrap_or_default()))
        })
    }
}

struct ReadFileTool;
impl ToolHandler for ReadFileTool {
    fn name(&self) -> &'static str { "read_file" }
    fn aliases(&self) -> &'static [&'static str] { &["view_file", "open_file", "cat_file"] }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = tool_path_arg(&args, "read_file")?;
            let ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let res = ws.read_file(path)?;
            let mut val = serde_json::to_value(&res).unwrap_or_default();
            if !res.is_binary {
                val["numbered_content"] = serde_json::json!(WorkspaceService::format_numbered_lines(&res.content, 400));
                val["total_lines"] = serde_json::json!(res.content.lines().count());
            }
            Ok(ToolOutput::new(val))
        })
    }
}

struct ReadFileLinesTool;
impl ToolHandler for ReadFileLinesTool {
    fn name(&self) -> &'static str { "read_file_lines" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = tool_path_arg(&args, "read_file_lines")?;
            let start = args.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
            let end = args.get("end_line").and_then(|v| v.as_u64()).unwrap_or(50) as usize;
            let ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let out = ws.read_file_lines(path, start, end)?;
            Ok(ToolOutput::new(out))
        })
    }
}

struct ReadMultipleFilesTool;
impl ToolHandler for ReadMultipleFilesTool {
    fn name(&self) -> &'static str { "read_multiple_files" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let paths_raw = args.get("paths").and_then(|p| p.as_array()).ok_or_else(|| ToolError::InvalidArgs("Missing paths array".into()))?;
            let paths: Vec<String> = paths_raw.iter().filter_map(|p| p.as_str().map(|s| s.to_string())).collect();
            let max_lines = args.get("max_lines_per_file").and_then(|m| m.as_u64()).unwrap_or(300) as usize;
            let ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let res = ws.read_multiple_files(&paths, max_lines)?;
            Ok(ToolOutput::new(serde_json::to_value(res).unwrap_or_default()))
        })
    }
}

struct DeleteDirectoryTool;
impl ToolHandler for DeleteDirectoryTool {
    fn name(&self) -> &'static str { "delete_directory" }
    fn aliases(&self) -> &'static [&'static str] { &["delete_folder"] }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = tool_path_arg(&args, "delete_directory")?;
            let recursive = args.get("recursive").and_then(|r| r.as_bool()).unwrap_or(true);
            let mut ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let res = ws.delete_directory(path, recursive)?;
            Ok(ToolOutput::new(res))
        })
    }
}

struct BatchDeleteFilesTool;
impl ToolHandler for BatchDeleteFilesTool {
    fn name(&self) -> &'static str { "batch_delete_files" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let paths_opt = args.get("paths").and_then(|p| p.as_array());
            let manifest_id_opt = args.get("manifest_id").and_then(|m| m.as_str());

            if let Some(mid) = manifest_id_opt {
                let mut ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
                let res = ws.execute_batch_delete(mid)?;
                Ok(ToolOutput::new(res))
            } else if let Some(arr) = paths_opt {
                let paths: Vec<String> = arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect();
                let mut ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
                let manifest = ws.prepare_batch_delete(&paths)?;
                Ok(ToolOutput::new(serde_json::to_value(manifest).unwrap_or_default()))
            } else {
                Err(ToolError::InvalidArgs("Missing 'paths' or 'manifest_id' for batch_delete_files".into()))
            }
        })
    }
}

struct CopyFileTool;
impl ToolHandler for CopyFileTool {
    fn name(&self) -> &'static str { "copy_file" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let from = args.get("from").and_then(|p| p.as_str()).ok_or_else(|| ToolError::InvalidArgs("Missing from".into()))?;
            let to = args.get("to").and_then(|p| p.as_str()).ok_or_else(|| ToolError::InvalidArgs("Missing to".into()))?;
            let mut ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let msg = ws.copy_entry(from, to)?;
            Ok(ToolOutput::new(serde_json::json!({ "success": true, "message": msg })))
        })
    }
}

struct RenameFileTool;
impl ToolHandler for RenameFileTool {
    fn name(&self) -> &'static str { "rename_file" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let from = args.get("from").and_then(|p| p.as_str()).ok_or_else(|| ToolError::InvalidArgs("Missing from".into()))?;
            let to = args.get("to").and_then(|p| p.as_str()).ok_or_else(|| ToolError::InvalidArgs("Missing to".into()))?;
            let mut ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let msg = ws.rename_file(from, to)?;
            Ok(ToolOutput::new(serde_json::json!({ "success": true, "message": msg })))
        })
    }
}

struct RenameSymbolWorkspaceTool;
impl ToolHandler for RenameSymbolWorkspaceTool {
    fn name(&self) -> &'static str { "rename_symbol_workspace" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            use tauri::Manager;
            let file_path = args
                .get("filePath")
                .or_else(|| args.get("file_path"))
                .or_else(|| args.get("path"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let line = args.get("line").and_then(|v| v.as_u64()).map(|n| n as u32);
            let old_name = args
                .get("oldName")
                .or_else(|| args.get("old_name"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| ToolError::InvalidArgs("rename_symbol_workspace requires 'oldName'".into()))?;
            let new_name = args
                .get("newName")
                .or_else(|| args.get("new_name"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| ToolError::InvalidArgs("rename_symbol_workspace requires 'newName'".into()))?;
            let dry_run = args.get("dryRun").or_else(|| args.get("dry_run")).and_then(|v| v.as_bool()).unwrap_or(false);

            let root = ctx.workspace_root()?;
            let vfs_engine = ctx.get_or_create_vfs_engine()?;
            let res = crate::engines::refactor_engine::preview_or_apply_symbol_rename(
                &root,
                file_path,
                line,
                old_name,
                new_name,
                dry_run,
                Some(&ctx.lsp_manager),
                Some(&vfs_engine),
                Some(&ctx.turn_checkpoints),
            )
            .await
            .map_err(ToolError::InvalidArgs)?;

            if res.staged_in_vfs {
                for fc in &res.files {
                    ctx.upsert_workspace_index(&fc.file_path, &fc.new_content);
                }
            }

            let app_state = ctx.app.state::<crate::AppState>();
            if let Ok(mut logger) = app_state.daily_logger.lock() {
                logger.log_agentic(
                    crate::logger::AgenticLogEntry {
                        event_type: "ENGINE:REFACTOR".to_string(),
                        target_path: file_path.map(|s| s.to_string()),
                        policy_decision: Some(if res.staged_in_vfs { "STAGED_IN_VFS".into() } else if dry_run { "DRY_RUN".into() } else { "NO_MATCHES".into() }),
                        details: Some(format!(
                            "[ENGINE:REFACTOR] {} -> {} ({} occurrence(s) across {} file(s), lsp={}, checkpoint={})",
                            res.old_name,
                            res.new_name,
                            res.total_occurrences,
                            res.files_affected,
                            res.used_lsp,
                            res.checkpoint_id.as_deref().unwrap_or("none")
                        )),
                        ..Default::default()
                    },
                    true,
                );
            }

            Ok(ToolOutput::new(serde_json::to_value(&res).unwrap_or_default()))
        })
    }
}

struct CreateDirectoryTool;
impl ToolHandler for CreateDirectoryTool {
    fn name(&self) -> &'static str { "create_directory" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = tool_path_arg(&args, "create_directory")?;
            let ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            ws.create_directory(path)?;
            Ok(ToolOutput::new(serde_json::json!({ "success": true, "path": path })))
        })
    }
}

struct SearchFilesTool;
impl ToolHandler for SearchFilesTool {
    fn name(&self) -> &'static str { "search_files" }
    fn aliases(&self) -> &'static [&'static str] { &["grep_search", "find_files", "search_code"] }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let query = args.get("query").and_then(|q| q.as_str()).ok_or_else(|| ToolError::InvalidArgs("Missing query".into()))?;
            let max_res = args.get("max_results").and_then(|m| m.as_u64()).unwrap_or(20) as usize;
            let ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let results = ws.search_files(query, max_res.min(50))?;
            Ok(ToolOutput::new(serde_json::json!(results)))
        })
    }
}

struct SearchCodebaseIndexTool;
impl ToolHandler for SearchCodebaseIndexTool {
    fn name(&self) -> &'static str { "search_codebase_index" }
    fn aliases(&self) -> &'static [&'static str] {
        &["fast_index_search", "query_codebase_index"]
    }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let query = args
                .get("query")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| ToolError::InvalidArgs("search_codebase_index requires a non-empty 'query' string".into()))?;
            let active_file = args
                .get("activeFile")
                .or_else(|| args.get("active_file"))
                .and_then(|v| v.as_str());
            let top_k = args
                .get("topK")
                .or_else(|| args.get("top_k"))
                .and_then(|v| v.as_u64())
                .unwrap_or(5) as usize;

            let engine = ctx.get_or_create_workspace_index()?;
            let res = engine.query_fast_index(query, active_file, top_k);
            Ok(ToolOutput::new(serde_json::to_value(res).unwrap_or_default()))
        })
    }
}

struct FindSymbolTool;
impl ToolHandler for FindSymbolTool {
    fn name(&self) -> &'static str { "find_symbol" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let sym = args.get("symbol").and_then(|s| s.as_str()).ok_or_else(|| ToolError::InvalidArgs("Missing symbol".into()))?;
            let sym_type = args.get("symbol_type").and_then(|t| t.as_str()).unwrap_or("all");
            let max_res = args.get("max_results").and_then(|m| m.as_u64()).unwrap_or(25) as usize;
            let ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let res = ws.find_symbols(sym, sym_type, max_res)?;
            Ok(ToolOutput::new(serde_json::to_value(res).unwrap_or_default()))
        })
    }
}

struct GetProjectStructureTool;
impl ToolHandler for GetProjectStructureTool {
    fn name(&self) -> &'static str { "get_project_structure" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let max_depth = args.get("max_depth").and_then(|d| d.as_u64()).unwrap_or(3) as usize;
            let inc_files = args.get("include_files").and_then(|b| b.as_bool()).unwrap_or(true);
            let ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let res = ws.get_project_structure(max_depth, inc_files)?;
            Ok(ToolOutput::new(res))
        })
    }
}

struct ListSkillsTool;
impl ToolHandler for ListSkillsTool {
    fn name(&self) -> &'static str { "list_skills" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, _args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let root = ctx.workspace.lock().ok().and_then(|ws| ws.get_root());
            Ok(ToolOutput::new(serde_json::Value::Array(SkillService::list(root.as_deref()))))
        })
    }
}

struct ReadSkillTool;
impl ToolHandler for ReadSkillTool {
    fn name(&self) -> &'static str { "read_skill" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let identifier = args
                .get("name")
                .or_else(|| args.get("id"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| ToolError::InvalidArgs("{\"error\":\"invalid_arguments\",\"tool\":\"read_skill\",\"message\":\"read_skill requires a 'name' string (from list_skills).\"}".into()))?;
            let root = ctx.workspace.lock().ok().and_then(|ws| ws.get_root());
            let out = SkillService::read(identifier, root.as_deref())?;
            Ok(ToolOutput::new(out))
        })
    }
}

struct ListEnabledMcpsTool;
impl ToolHandler for ListEnabledMcpsTool {
    fn name(&self) -> &'static str { "list_enabled_mcps" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, _args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            use tauri::Manager;
            let app_state = ctx.app.state::<crate::AppState>();
            let snapshots = app_state.mcp_manager.list_snapshots();
            let servers: Vec<serde_json::Value> = snapshots
                .into_iter()
                .filter(|s| !s.disabled)
                .map(|s| {
                    serde_json::json!({
                        "name": s.name,
                        "status": format!("{:?}", s.status).to_lowercase(),
                        "transport": format!("{:?}", s.transport).to_lowercase(),
                        "tool_count": s.tools.len(),
                        "resource_count": s.resources.len(),
                        "prompt_count": s.prompts.len(),
                    })
                })
                .collect();
            Ok(ToolOutput::new(serde_json::json!({ "servers": servers })))
        })
    }
}

struct InspectMcpServerTool;
impl ToolHandler for InspectMcpServerTool {
    fn name(&self) -> &'static str { "inspect_mcp_server" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            use tauri::Manager;
            let server_name = args
                .get("server_name")
                .or_else(|| args.get("name"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| ToolError::InvalidArgs("inspect_mcp_server requires a 'server_name' string.".into()))?;
            let app_state = ctx.app.state::<crate::AppState>();
            let snapshots = app_state.mcp_manager.list_snapshots();
            let found = snapshots
                .into_iter()
                .find(|s| s.name.eq_ignore_ascii_case(server_name))
                .ok_or_else(|| ToolError::InvalidArgs(format!("MCP server '{}' not found. Call list_enabled_mcps to see available servers.", server_name)))?;

            let tools: Vec<serde_json::Value> = found
                .tools
                .iter()
                .map(|t| {
                    serde_json::json!({
                        "name": t.namespaced_name,
                        "description": t.description,
                        "input_schema": t.input_schema,
                    })
                })
                .collect();
            Ok(ToolOutput::new(serde_json::json!({
                "server": found.name,
                "status": format!("{:?}", found.status).to_lowercase(),
                "disabled": found.disabled,
                "tools": tools,
                "resources": found.resources,
                "prompts": found.prompts,
            })))
        })
    }
}

static SUBAGENT_CONCURRENCY_SEMAPHORE: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

struct SpawnParallelSubagentsTool;
impl ToolHandler for SpawnParallelSubagentsTool {
    fn name(&self) -> &'static str { "spawn_parallel_subagents" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, _ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let goal = args
                .get("goal")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| ToolError::InvalidArgs("spawn_parallel_subagents requires a non-empty 'goal' string.".into()))?;
            let tasks = args
                .get("tasks")
                .and_then(|v| v.as_array())
                .filter(|arr| !arr.is_empty())
                .ok_or_else(|| ToolError::InvalidArgs("spawn_parallel_subagents requires a non-empty 'tasks' array.".into()))?;

            if tasks.len() > 4 {
                return Err(ToolError::InvalidArgs(format!(
                    "spawn_parallel_subagents enforces a hard limit of 4 concurrent tasks per batch (received {}).",
                    tasks.len()
                )));
            }

            let permit_count = tasks.len().min(4) as u32;
            let _permits = SUBAGENT_CONCURRENCY_SEMAPHORE
                .acquire_many(permit_count)
                .await
                .map_err(|_| ToolError::ExecutionFailed("Subagent concurrency semaphore closed".into()))?;

            Ok(ToolOutput::new(serde_json::json!({
                "validated": true,
                "goal": goal,
                "task_count": tasks.len(),
                "max_concurrency_enforced": 4,
            })))
        })
    }
}
