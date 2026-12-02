use super::{BoxFuture, ToolCapability, ToolContext, ToolError, ToolHandler, ToolOutput, ToolRegistry};
use crate::websearch;
use std::sync::Arc;

pub fn register(reg: &ToolRegistry) {
    reg.register(Arc::new(WebSearchTool));
    reg.register(Arc::new(FetchPageTool));
}

struct WebSearchTool;
impl ToolHandler for WebSearchTool {
    fn name(&self) -> &'static str { "web_search" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::NetworkRead }
    fn execute<'a>(&'a self, _ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let query = args
                .get("query")
                .and_then(|q| q.as_str())
                .ok_or_else(|| ToolError::InvalidArgs("{\"error\":\"invalid_arguments\",\"tool\":\"web_search\",\"message\":\"web_search requires a 'query' string.\"}".into()))?;
            let max_res = args.get("max_results").and_then(|m| m.as_u64()).unwrap_or(5) as usize;
            let res = websearch::web_search(query, max_res).await?;
            Ok(ToolOutput::new(res))
        })
    }
}

struct FetchPageTool;
impl ToolHandler for FetchPageTool {
    fn name(&self) -> &'static str { "fetch_page" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::NetworkRead }
    fn execute<'a>(&'a self, _ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let url = args
                .get("url")
                .and_then(|u| u.as_str())
                .ok_or_else(|| ToolError::InvalidArgs("{\"error\":\"invalid_arguments\",\"tool\":\"fetch_page\",\"message\":\"fetch_page requires a 'url' string (public http/https).\"}".into()))?;
            let max_chars = args.get("max_chars").and_then(|m| m.as_u64()).unwrap_or(0) as usize;
            let res = websearch::fetch_page(url, max_chars).await?;
            Ok(ToolOutput::new(res))
        })
    }
}
