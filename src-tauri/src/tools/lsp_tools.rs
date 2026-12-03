use super::{tool_path_arg, BoxFuture, ToolCapability, ToolContext, ToolError, ToolHandler, ToolOutput, ToolRegistry};
use serde_json::Value;
use std::sync::Arc;

pub fn register(reg: &ToolRegistry) {
    reg.register(Arc::new(LspGetDiagnosticsTool));
    reg.register(Arc::new(LspGotoDefinitionTool));
    reg.register(Arc::new(LspFindReferencesTool));
    reg.register(Arc::new(LspHoverTypeTool));
}

struct LspGetDiagnosticsTool;
impl ToolHandler for LspGetDiagnosticsTool {
    fn name(&self) -> &'static str {
        "lsp_get_diagnostics"
    }
    fn description(&self) -> &'static str {
        "Returns exact file/line/column/severity/message compiler & type errors from the live LSP cache (including unsaved VFS shadow edits)."
    }
    fn input_schema(&self) -> Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Optional workspace-relative file path to filter diagnostics" }
            }
        })
    }
    fn required_capability(&self) -> ToolCapability {
        ToolCapability::ReadOnly
    }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = args.get("path").and_then(|v| v.as_str());
            let diagnostics = ctx.lsp_manager.get_diagnostics(path);
            let count = diagnostics.len();
            Ok(ToolOutput::new(serde_json::json!({
                "diagnostics": diagnostics,
                "count": count
            })))
        })
    }
}

struct LspGotoDefinitionTool;
impl ToolHandler for LspGotoDefinitionTool {
    fn name(&self) -> &'static str {
        "lsp_goto_definition"
    }
    fn description(&self) -> &'static str {
        "Resolves exact definition file path and line range for any symbol at path:line:column (1-based line and column)."
    }
    fn input_schema(&self) -> Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Workspace-relative file path" },
                "line": { "type": "integer", "description": "1-based line number" },
                "column": { "type": "integer", "description": "1-based column number" }
            },
            "required": ["path", "line", "column"]
        })
    }
    fn required_capability(&self) -> ToolCapability {
        ToolCapability::ReadOnly
    }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = tool_path_arg(&args, "lsp_goto_definition")?;
            let line = args.get("line").and_then(|v| v.as_u64()).unwrap_or(1).saturating_sub(1) as u32;
            let col = args.get("column").and_then(|v| v.as_u64()).unwrap_or(1).saturating_sub(1) as u32;
            let locations = ctx
                .lsp_manager
                .goto_definition(path, line, col)
                .await
                .map_err(ToolError::ExecutionFailed)?;
            Ok(ToolOutput::new(serde_json::json!({
                "path": path,
                "locations": locations
            })))
        })
    }
}

struct LspFindReferencesTool;
impl ToolHandler for LspFindReferencesTool {
    fn name(&self) -> &'static str {
        "lsp_find_references"
    }
    fn description(&self) -> &'static str {
        "Returns all workspace callers/references for a symbol at path:line:column before refactoring a signature."
    }
    fn input_schema(&self) -> Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Workspace-relative file path" },
                "line": { "type": "integer", "description": "1-based line number" },
                "column": { "type": "integer", "description": "1-based column number" }
            },
            "required": ["path", "line", "column"]
        })
    }
    fn required_capability(&self) -> ToolCapability {
        ToolCapability::ReadOnly
    }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = tool_path_arg(&args, "lsp_find_references")?;
            let line = args.get("line").and_then(|v| v.as_u64()).unwrap_or(1).saturating_sub(1) as u32;
            let col = args.get("column").and_then(|v| v.as_u64()).unwrap_or(1).saturating_sub(1) as u32;
            let references = ctx
                .lsp_manager
                .references(path, line, col)
                .await
                .map_err(ToolError::ExecutionFailed)?;
            Ok(ToolOutput::new(serde_json::json!({
                "path": path,
                "references": references
            })))
        })
    }
}

struct LspHoverTypeTool;
impl ToolHandler for LspHoverTypeTool {
    fn name(&self) -> &'static str {
        "lsp_hover_type"
    }
    fn description(&self) -> &'static str {
        "Returns exact inferred type signature and doc comment for a symbol at path:line:column."
    }
    fn input_schema(&self) -> Value {
        serde_json::json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "description": "Workspace-relative file path" },
                "line": { "type": "integer", "description": "1-based line number" },
                "column": { "type": "integer", "description": "1-based column number" }
            },
            "required": ["path", "line", "column"]
        })
    }
    fn required_capability(&self) -> ToolCapability {
        ToolCapability::ReadOnly
    }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let path = tool_path_arg(&args, "lsp_hover_type")?;
            let line = args.get("line").and_then(|v| v.as_u64()).unwrap_or(1).saturating_sub(1) as u32;
            let col = args.get("column").and_then(|v| v.as_u64()).unwrap_or(1).saturating_sub(1) as u32;
            let raw = ctx
                .lsp_manager
                .hover(path, line, col)
                .await
                .map_err(ToolError::ExecutionFailed)?;
            Ok(ToolOutput::new(serde_json::json!({
                "path": path,
                "hover": raw
            })))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_lsp_tool_schemas_registered() {
        let reg = ToolRegistry::new();
        register(&reg);
        let schemas = reg.list_schemas();
        let arr = schemas.as_array().expect("schemas array");
        let names: Vec<&str> = arr
            .iter()
            .filter_map(|s| s.get("function").and_then(|f| f.get("name")).and_then(|n| n.as_str()))
            .collect();
        assert!(names.contains(&"lsp_get_diagnostics"));
        assert!(names.contains(&"lsp_goto_definition"));
        assert!(names.contains(&"lsp_find_references"));
        assert!(names.contains(&"lsp_hover_type"));
    }
}
