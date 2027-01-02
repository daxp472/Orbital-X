use super::{tool_path_arg, BoxFuture, ToolCapability, ToolContext, ToolError, ToolHandler, ToolOutput, ToolRegistry};
use crate::policy::AgentMode;
use crate::workspace::WorkspaceService;
use std::path::Path;
use std::sync::Arc;

pub fn register(reg: &ToolRegistry) {
    reg.register(Arc::new(VfsShadowWriteTool));
    reg.register(Arc::new(VfsGetDiffsTool));
    reg.register(Arc::new(VfsCheckpointTool));
    reg.register(Arc::new(VfsRollbackTool));
    reg.register(Arc::new(VfsCommitTool));
    reg.register(Arc::new(WriteFileTool));
    reg.register(Arc::new(PatchFileTool));
    reg.register(Arc::new(EditSymbolBodyTool));
    reg.register(Arc::new(DeleteFileTool));
    reg.register(Arc::new(UndoAgentChangeTool));
}

/// Detects lazy LLM placeholder/elision comments that would truncate an existing file.
pub fn contains_placeholder_elision(content: &str) -> Option<&'static str> {
    const MARKERS: &[&str] = &[
        "... existing code ...",
        "...existing code...",
        "... existing ...",
        "rest of code unchanged",
        "rest of file unchanged",
        "remaining code unchanged",
        "existing implementation unchanged",
        "// ... rest of",
        "# ... rest of",
        "/* ... existing",
        "<!-- ... existing",
    ];
    for line in content.lines() {
        let lower = line.trim().to_ascii_lowercase();
        for marker in MARKERS {
            if lower.contains(marker) {
                return Some(marker);
            }
        }
    }
    None
}

/// Ensures missing parent directories exist inside the active workspace before writing.
fn ensure_parent_dirs_in_workspace(ctx: &ToolContext, path_str: &str) -> Result<(), ToolError> {
    if path_str.split(&['/', '\\'][..]).any(|seg| seg == "..") {
        return Err(ToolError::PathBoundary(format!(
            "Parent directory traversal ('..') is not permitted in path '{}'",
            path_str
        )));
    }
    let root = ctx.workspace_root()?;
    let rel = Path::new(path_str);
    let target = if rel.is_absolute() {
        rel.to_path_buf()
    } else {
        root.join(rel)
    };
    if let Some(parent) = target.parent() {
        if !parent.as_os_str().is_empty() && !parent.exists() {
            std::fs::create_dir_all(parent).map_err(|e| {
                ToolError::ExecutionFailed(format!(
                    "Failed to create parent directory '{}': {}",
                    parent.display(),
                    e
                ))
            })?;
        }
    }
    Ok(())
}

struct VfsShadowWriteTool;
impl ToolHandler for VfsShadowWriteTool {
    fn name(&self) -> &'static str { "vfs_shadow_write" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path_str = tool_path_arg(&args, "vfs_shadow_write")?;
            let content = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
            ensure_parent_dirs_in_workspace(ctx, &path_str)?;
            ctx.record_pre_edit_baseline(&path_str);
            let engine = ctx.get_or_create_vfs_engine()?;
            engine.write_file(Path::new(&path_str), content).await?;
            ctx.lsp_manager.sync_shadow_document(&path_str, content).await;
            ctx.upsert_workspace_index(&path_str, content);
            let diffs = engine.get_pending_diffs().await;
            let file_diff = diffs.into_iter().find(|d| d.path == path_str);
            Ok(ToolOutput::new(serde_json::json!({ "staged": true, "path": path_str, "diff": file_diff })))
        })
    }
}

struct VfsGetDiffsTool;
impl ToolHandler for VfsGetDiffsTool {
    fn name(&self) -> &'static str { "vfs_get_diffs" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, _args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let engine = ctx.get_or_create_vfs_engine()?;
            let diffs = engine.get_pending_diffs().await;
            Ok(ToolOutput::new(serde_json::to_value(diffs).unwrap_or_default()))
        })
    }
}

struct VfsCheckpointTool;
impl ToolHandler for VfsCheckpointTool {
    fn name(&self) -> &'static str { "vfs_checkpoint" }
    fn aliases(&self) -> &'static [&'static str] { &["vfs_create_checkpoint"] }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let desc = args.get("description").and_then(|v| v.as_str()).unwrap_or("Agent checkpoint");
            let engine = ctx.get_or_create_vfs_engine()?;
            let ckpt = engine.create_checkpoint(desc).await;
            Ok(ToolOutput::new(serde_json::to_value(ckpt).unwrap_or_default()))
        })
    }
}

struct VfsRollbackTool;
impl ToolHandler for VfsRollbackTool {
    fn name(&self) -> &'static str { "vfs_rollback" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let engine = ctx.get_or_create_vfs_engine()?;
            if let Some(ckpt_id) = args.get("checkpoint_id").and_then(|v| v.as_str()) {
                engine.rollback_checkpoint(ckpt_id).await?;
                Ok(ToolOutput::new(serde_json::json!({ "rolled_back": true, "checkpoint_id": ckpt_id })))
            } else {
                engine.rollback_all().await;
                Ok(ToolOutput::new(serde_json::json!({ "rolled_back": true, "all_uncommitted": true })))
            }
        })
    }
}

struct VfsCommitTool;
impl ToolHandler for VfsCommitTool {
    fn name(&self) -> &'static str { "vfs_commit" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, _args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let engine = ctx.get_or_create_vfs_engine()?;
            let summary = engine.commit_transaction().await?;
            Ok(ToolOutput::new(serde_json::to_value(summary).unwrap_or_default()))
        })
    }
}

struct WriteFileTool;
impl ToolHandler for WriteFileTool {
    fn name(&self) -> &'static str { "write_file" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = tool_path_arg(&args, "write_file")?;
            let content = args.get("content").and_then(|c| c.as_str()).ok_or_else(|| {
                ToolError::InvalidArgs("{\"error\":\"invalid_arguments\",\"tool\":\"write_file\",\"message\":\"write_file requires 'content' (the complete file body as a string) alongside 'path'.\"}".into())
            })?;
            let desc = args.get("description").and_then(|d| d.as_str()).unwrap_or("Agent edit");

            // Guard against overwriting non-empty existing files with truncated placeholder snippets
            let existing_content = {
                let ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
                ws.read_file(path).ok().map(|r| r.content)
            };
            if let Some(ref orig) = existing_content {
                if !orig.trim().is_empty() {
                    if let Some(marker) = contains_placeholder_elision(content) {
                        if content.len() * 100 < orig.len().saturating_mul(85) || orig.len() > 200 {
                            return Err(ToolError::InvalidArgs(format!(
                                "{{\"error\":\"placeholder_elision_blocked\",\"tool\":\"write_file\",\"path\":\"{}\",\"marker\":\"{}\",\"message\":\"Rejected write_file on existing file '{}': detected placeholder/elision marker ('{}'). Never truncate existing files—use patch_file with exact old_text/new_content blocks instead.\"}}",
                                path, marker, path, marker
                            )));
                        }
                    }
                }
            }

            ensure_parent_dirs_in_workspace(ctx, path)?;
            ctx.record_pre_edit_baseline(path);
            let vfs_engine = ctx.get_or_create_vfs_engine()?;
            let ckpt = vfs_engine.create_checkpoint(&format!("Pre-write checkpoint for {}", path)).await;

            if ctx.mode == AgentMode::Dev {
                vfs_engine.write_file(Path::new(path), content).await?;
                ctx.lsp_manager.sync_shadow_document(path, content).await;
                ctx.upsert_workspace_index(path, content);
                let diffs = vfs_engine.get_pending_diffs().await;
                let file_diff = diffs.into_iter().find(|d| d.path == path);
                return Ok(ToolOutput::new(serde_json::json!({
                    "staged_in_vfs": true,
                    "path": path,
                    "checkpoint_id": ckpt.id,
                    "diff": file_diff,
                    "message": format!("Changes staged in Virtual File System (checkpoint: {}). Monaco diff preview ready.", ckpt.id)
                })));
            }

            vfs_engine.write_file(Path::new(path), content).await?;
            ctx.lsp_manager.sync_shadow_document(path, content).await;
            let commit_summary = vfs_engine.commit_transaction().await?;

            let diff = {
                let mut ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
                ws.write_file(path, content, desc)?
            };
            if let Ok(guard) = ctx.semantic_graph.read() {
                if let Some(ref engine) = *guard {
                    engine.on_file_changed(path);
                }
            }
            ctx.upsert_workspace_index(path, content);

            let is_code_file = [".rs", ".ts", ".tsx", ".js", ".jsx", ".py"]
                .iter()
                .any(|ext| path.to_lowercase().ends_with(ext));
            let auto_verify = args.get("auto_verify").and_then(|v| v.as_bool()).unwrap_or(is_code_file);
            let mut diff_val = serde_json::to_value(&diff).unwrap_or_default();
            diff_val["vfs_committed"] = serde_json::json!(true);
            diff_val["checkpoint_id"] = serde_json::json!(ckpt.id);
            diff_val["commit_summary"] = serde_json::to_value(&commit_summary).unwrap_or_default();

            if auto_verify {
                if let Ok(svc) = ctx.get_or_create_diag_service() {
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
            Ok(ToolOutput::new(diff_val))
        })
    }
}

struct PatchFileTool;
impl ToolHandler for PatchFileTool {
    fn name(&self) -> &'static str { "patch_file" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = tool_path_arg(&args, "patch_file")?;
            if path.split(&['/', '\\'][..]).any(|seg| seg == "..") {
                return Err(ToolError::InvalidArgs(format!(
                    "Rejected patch_file on '{}': parent directory traversal ('..') is not allowed.",
                    path
                )));
            }
            let new_content = args
                .get("new_content")
                .or_else(|| args.get("replacement"))
                .and_then(|c| c.as_str())
                .ok_or_else(|| ToolError::InvalidArgs("Missing new_content".into()))?;
            if let Some(old_text) = args.get("old_text").or_else(|| args.get("target")).and_then(|v| v.as_str()) {
                if !old_text.is_empty() && old_text == new_content {
                    return Err(ToolError::InvalidArgs(format!(
                        "No-op patch rejected on '{}': new_content is identical to old_text.",
                        path
                    )));
                }
            }
            let desc = args.get("description").and_then(|d| d.as_str()).unwrap_or("Agent patch");

            if let Some(marker) = contains_placeholder_elision(new_content) {
                return Err(ToolError::InvalidArgs(format!(
                    "{{\"error\":\"placeholder_elision_blocked\",\"tool\":\"patch_file\",\"path\":\"{}\",\"marker\":\"{}\",\"message\":\"Rejected patch_file on '{}': new_content contains placeholder/elision marker ('{}'). Provide the exact replacement lines.\"}}",
                    path, marker, path, marker
                )));
            }

            ensure_parent_dirs_in_workspace(ctx, path)?;
            ctx.record_pre_edit_baseline(path);
            let vfs_engine = ctx.get_or_create_vfs_engine()?;
            let ckpt = vfs_engine.create_checkpoint(&format!("Pre-patch checkpoint for {}", path)).await;

            // Read from VFS shadow first so sequential patches in Dev mode stack cleanly
            let original_text = match vfs_engine.read_file(Path::new(path)).await {
                Ok(shadow_text) => shadow_text,
                Err(_) => {
                    let ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
                    ws.read_file(path)?.content
                }
            };

            let (start, end) = if let Some(old_text) = args
                .get("old_text")
                .or_else(|| args.get("target"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                WorkspaceService::fuzzy_find_line_range(&original_text, old_text)?
            } else {
                let s = args.get("start_line").and_then(|v| v.as_u64()).ok_or_else(|| ToolError::InvalidArgs("Missing start_line (or old_text)".into()))? as usize;
                let e = args.get("end_line").and_then(|v| v.as_u64()).ok_or_else(|| ToolError::InvalidArgs("Missing end_line (or old_text)".into()))? as usize;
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

            if ctx.mode == AgentMode::Dev {
                vfs_engine.write_file(Path::new(path), &patched_content).await?;
                ctx.lsp_manager.sync_shadow_document(path, &patched_content).await;
                ctx.upsert_workspace_index(path, &patched_content);
                let diffs = vfs_engine.get_pending_diffs().await;
                let file_diff = diffs.into_iter().find(|d| d.path == path);
                return Ok(ToolOutput::new(serde_json::json!({
                    "staged_in_vfs": true,
                    "path": path,
                    "checkpoint_id": ckpt.id,
                    "diff": file_diff,
                    "message": format!("Patch staged in Virtual File System (checkpoint: {}). Monaco diff preview ready.", ckpt.id)
                })));
            }

            vfs_engine.write_file(Path::new(path), &patched_content).await?;
            ctx.lsp_manager.sync_shadow_document(path, &patched_content).await;
            let commit_summary = vfs_engine.commit_transaction().await?;

            let diff = {
                let mut ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
                ws.patch_file(path, start, end, new_content, desc)?
            };
            if let Ok(guard) = ctx.semantic_graph.read() {
                if let Some(ref engine) = *guard {
                    engine.on_file_changed(path);
                }
            }
            ctx.upsert_workspace_index(path, &patched_content);

            let is_code_file = [".rs", ".ts", ".tsx", ".js", ".jsx", ".py"]
                .iter()
                .any(|ext| path.to_lowercase().ends_with(ext));
            let auto_verify = args.get("auto_verify").and_then(|v| v.as_bool()).unwrap_or(is_code_file);
            let mut diff_val = serde_json::to_value(&diff).unwrap_or_default();
            diff_val["vfs_committed"] = serde_json::json!(true);
            diff_val["checkpoint_id"] = serde_json::json!(ckpt.id);
            diff_val["commit_summary"] = serde_json::to_value(&commit_summary).unwrap_or_default();

            if auto_verify {
                if let Ok(svc) = ctx.get_or_create_diag_service() {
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
            Ok(ToolOutput::new(diff_val))
        })
    }
}

struct EditSymbolBodyTool;
impl ToolHandler for EditSymbolBodyTool {
    fn name(&self) -> &'static str { "edit_symbol_body" }
    fn aliases(&self) -> &'static [&'static str] {
        &["replace_symbol_body", "patch_symbol"]
    }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = tool_path_arg(&args, "edit_symbol_body")?;
            if path.split(&['/', '\\'][..]).any(|seg| seg == "..") {
                return Err(ToolError::InvalidArgs(format!(
                    "Rejected edit_symbol_body on '{}': parent directory traversal ('..') is not allowed.",
                    path
                )));
            }
            let symbol_name = args
                .get("symbolName")
                .or_else(|| args.get("symbol_name"))
                .or_else(|| args.get("symbol"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| ToolError::InvalidArgs("edit_symbol_body requires a non-empty 'symbolName'".into()))?;
            let new_body = args
                .get("newBody")
                .or_else(|| args.get("new_body"))
                .or_else(|| args.get("new_content"))
                .or_else(|| args.get("content"))
                .and_then(|v| v.as_str())
                .ok_or_else(|| ToolError::InvalidArgs("edit_symbol_body requires 'newBody'".into()))?;
            let desc = args.get("description").and_then(|d| d.as_str()).unwrap_or("Surgical symbol body edit");

            if let Some(marker) = contains_placeholder_elision(new_body) {
                return Err(ToolError::InvalidArgs(format!(
                    "{{\"error\":\"placeholder_elision_blocked\",\"tool\":\"edit_symbol_body\",\"path\":\"{}\",\"marker\":\"{}\",\"message\":\"Rejected edit_symbol_body on '{}': newBody contains placeholder/elision marker ('{}'). Provide complete replacement code for symbol '{}'.\"}}",
                    path, marker, path, marker, symbol_name
                )));
            }

            ensure_parent_dirs_in_workspace(ctx, path)?;
            ctx.record_pre_edit_baseline(path);
            let vfs_engine = ctx.get_or_create_vfs_engine()?;
            let ckpt = vfs_engine.create_checkpoint(&format!("Pre-symbol-edit {} in {}", symbol_name, path)).await;

            // Read VFS shadow first so consecutive edits compose cleanly
            let original_text = match vfs_engine.read_file(Path::new(path)).await {
                Ok(shadow_text) => shadow_text,
                Err(_) => {
                    let ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
                    ws.read_file(path)?.content
                }
            };

            let index_engine = ctx.get_or_create_workspace_index()?;
            index_engine.upsert_file(path, &original_text);
            let target_sym = index_engine
                .lookup_symbol_in_file(path, symbol_name)
                .map_err(ToolError::InvalidArgs)?;

            let lines: Vec<&str> = original_text.lines().collect();
            let start = target_sym.start_line.max(1);
            let end = target_sym.end_line.max(start).min(lines.len().max(1));

            let mut rebuilt: Vec<String> = Vec::with_capacity(lines.len() + 16);
            for line in lines.iter().take(start - 1) {
                rebuilt.push((*line).to_string());
            }
            if !new_body.is_empty() {
                rebuilt.push(new_body.trim_end_matches(&['\r', '\n'][..]).to_string());
            }
            if end < lines.len() {
                for line in &lines[end..] {
                    rebuilt.push((*line).to_string());
                }
            }
            let mut patched_content = rebuilt.join("\n");
            if original_text.ends_with('\n') && !patched_content.ends_with('\n') {
                patched_content.push('\n');
            }

            if ctx.mode == AgentMode::Dev {
                vfs_engine.write_file(Path::new(path), &patched_content).await?;
                ctx.lsp_manager.sync_shadow_document(path, &patched_content).await;
                ctx.upsert_workspace_index(path, &patched_content);
                let diffs = vfs_engine.get_pending_diffs().await;
                let file_diff = diffs.into_iter().find(|d| d.path == path);
                return Ok(ToolOutput::new(serde_json::json!({
                    "staged_in_vfs": true,
                    "path": path,
                    "symbol": target_sym.name,
                    "replaced_lines": [start, end],
                    "checkpoint_id": ckpt.id,
                    "diff": file_diff,
                    "message": format!("Surgical symbol edit for '{}' (L{}-L{}) staged in VFS (checkpoint: {}).", target_sym.name, start, end, ckpt.id)
                })));
            }

            vfs_engine.write_file(Path::new(path), &patched_content).await?;
            ctx.lsp_manager.sync_shadow_document(path, &patched_content).await;
            let commit_summary = vfs_engine.commit_transaction().await?;

            let diff = {
                let mut ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
                ws.patch_file(path, start, end, new_body, desc)?
            };
            if let Ok(guard) = ctx.semantic_graph.read() {
                if let Some(ref engine) = *guard {
                    engine.on_file_changed(path);
                }
            }
            ctx.upsert_workspace_index(path, &patched_content);

            let is_code_file = [".rs", ".ts", ".tsx", ".js", ".jsx", ".py", ".go"]
                .iter()
                .any(|ext| path.to_lowercase().ends_with(ext));
            let auto_verify = args.get("auto_verify").and_then(|v| v.as_bool()).unwrap_or(is_code_file);
            let mut diff_val = serde_json::to_value(&diff).unwrap_or_default();
            diff_val["vfs_committed"] = serde_json::json!(true);
            diff_val["symbol"] = serde_json::json!(target_sym.name);
            diff_val["replaced_lines"] = serde_json::json!([start, end]);
            diff_val["checkpoint_id"] = serde_json::json!(ckpt.id);
            diff_val["commit_summary"] = serde_json::to_value(&commit_summary).unwrap_or_default();

            if auto_verify {
                if let Ok(svc) = ctx.get_or_create_diag_service() {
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
            Ok(ToolOutput::new(diff_val))
        })
    }
}

struct DeleteFileTool;
impl ToolHandler for DeleteFileTool {
    fn name(&self) -> &'static str { "delete_file" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = tool_path_arg(&args, "delete_file")?;
            let norm_target = path.trim().replace('\\', "/").trim_start_matches("./").to_string();
            ctx.record_pre_edit_baseline(&norm_target);
            let vfs_engine = ctx.get_or_create_vfs_engine()?;
            let ckpt = vfs_engine.create_checkpoint(&format!("Pre-delete checkpoint for {}", norm_target)).await;

            if ctx.mode == AgentMode::Dev {
                vfs_engine.delete_file(Path::new(&norm_target)).await?;
                ctx.remove_workspace_index(&norm_target);
                let diffs = vfs_engine.get_pending_diffs().await;
                let file_diff = diffs.into_iter().find(|d| {
                    d.path.replace('\\', "/").eq_ignore_ascii_case(&norm_target)
                });
                return Ok(ToolOutput::new(serde_json::json!({
                    "staged_in_vfs": true,
                    "path": norm_target,
                    "deleted": true,
                    "checkpoint_id": ckpt.id,
                    "diff": file_diff,
                    "message": format!("File deletion staged in Virtual File System (checkpoint: {}). Monaco diff preview ready.", ckpt.id)
                })));
            }

            // AgentPro / direct mode: delete from disk once (clearing read-only attributes) and discard any stale VFS shadow entry
            let msg = {
                let mut ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
                ws.delete_file(&norm_target)?
            };
            let _ = vfs_engine.rollback_file(Path::new(&norm_target)).await;
            if let Ok(guard) = ctx.semantic_graph.read() {
                if let Some(ref engine) = *guard {
                    engine.on_file_changed(&norm_target);
                }
            }
            ctx.remove_workspace_index(&norm_target);
            Ok(ToolOutput::new(serde_json::json!({
                "success": true,
                "path": norm_target,
                "deleted": true,
                "message": msg,
                "checkpoint_id": ckpt.id
            })))
        })
    }
}

struct UndoAgentChangeTool;
impl ToolHandler for UndoAgentChangeTool {
    fn name(&self) -> &'static str { "undo_agent_change" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, _args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let mut ws = ctx.workspace.lock().map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let msg = ws.undo_last_change()?;
            Ok(ToolOutput::new(serde_json::json!({ "success": true, "message": msg })))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::contains_placeholder_elision;

    #[test]
    fn test_placeholder_elision_detection() {
        assert!(contains_placeholder_elision("fn a() {}\n// ... existing code ...\n").is_some());
        assert!(contains_placeholder_elision("# ... rest of implementation").is_some());
        assert!(contains_placeholder_elision("/* ... existing logic ... */").is_some());
        assert!(contains_placeholder_elision("fn real_code() {\n    let x = 1;\n}\n").is_none());
    }
}
