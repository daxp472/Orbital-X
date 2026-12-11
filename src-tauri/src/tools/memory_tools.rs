use super::{BoxFuture, ToolCapability, ToolContext, ToolError, ToolHandler, ToolOutput, ToolRegistry};
use crate::memory::MemoryService;
use std::sync::Arc;

pub fn register(reg: &ToolRegistry) {
    reg.register(Arc::new(SaveProjectMemoryTool));
    reg.register(Arc::new(SearchProjectMemoryTool));
    reg.register(Arc::new(QueryInformationDirectoryTool));
    reg.register(Arc::new(RecallRamContextTool));
}

struct SaveProjectMemoryTool;
impl ToolHandler for SaveProjectMemoryTool {
    fn name(&self) -> &'static str { "save_project_memory" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::WriteFile }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let cat = args.get("category").and_then(|c| c.as_str()).unwrap_or("convention");
            let title = args.get("title").and_then(|t| t.as_str()).unwrap_or("Untitled");
            let content = args.get("content").and_then(|c| c.as_str()).unwrap_or("");

            let root = ctx.workspace_root().map_err(|_| ToolError::ExecutionFailed("No workspace open to save memory".into()))?;
            let mem = MemoryService::save_memory(&root, cat, title, content)?;
            Ok(ToolOutput::new(serde_json::to_value(mem).unwrap_or_default()))
        })
    }
}

struct SearchProjectMemoryTool;
impl ToolHandler for SearchProjectMemoryTool {
    fn name(&self) -> &'static str { "search_project_memory" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let query = args.get("query").and_then(|q| q.as_str()).unwrap_or("");
            let root = ctx.workspace_root()?;
            let mems = MemoryService::search_memories(&root, query);
            Ok(ToolOutput::new(serde_json::json!(mems)))
        })
    }
}

struct QueryInformationDirectoryTool;
impl ToolHandler for QueryInformationDirectoryTool {
    fn name(&self) -> &'static str { "query_information_directory" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let query = args.get("query").and_then(|q| q.as_str()).unwrap_or("");
            let category = args.get("category").and_then(|c| c.as_str());
            let result = match ctx.workspace_root() {
                Ok(root) => MemoryService::query_information_directory(&root, query, category),
                Err(_) => MemoryService::query_global_knowledge_only(query),
            };
            Ok(ToolOutput::new(result))
        })
    }
}

struct RecallRamContextTool;
impl ToolHandler for RecallRamContextTool {
    fn name(&self) -> &'static str { "recall_ram_context" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            use tauri::Manager;
            let query = args
                .get("query_or_path")
                .or_else(|| args.get("query"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let session_id = args.get("session_id").and_then(|v| v.as_str());
            let limit = args.get("limit").and_then(|v| v.as_u64()).unwrap_or(4) as usize;
            let app_state = ctx.app.state::<crate::AppState>();
            let mut store = app_state
                .context_cache
                .write()
                .map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
            let stats = store.stats();
            if !stats.enabled {
                return Ok(ToolOutput::new(serde_json::json!({
                    "enabled": false,
                    "hits": [],
                    "note": "High-RAM Context Cache is disabled in Settings."
                })));
            }
            let hits = store.recall(query, session_id, limit);
            Ok(ToolOutput::new(serde_json::json!({
                "enabled": true,
                "used_mb": stats.used_mb,
                "budget_mb": stats.budget_mb,
                "hits": hits
            })))
        })
    }
}
