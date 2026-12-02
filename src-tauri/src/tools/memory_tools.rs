use super::{BoxFuture, ToolCapability, ToolContext, ToolError, ToolHandler, ToolOutput, ToolRegistry};
use crate::memory::MemoryService;
use std::sync::Arc;

pub fn register(reg: &ToolRegistry) {
    reg.register(Arc::new(SaveProjectMemoryTool));
    reg.register(Arc::new(SearchProjectMemoryTool));
    reg.register(Arc::new(QueryInformationDirectoryTool));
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
            let root = ctx.workspace_root()?;
            let result = MemoryService::query_information_directory(&root, query, category);
            Ok(ToolOutput::new(result))
        })
    }
}
