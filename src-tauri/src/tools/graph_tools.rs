use super::{BoxFuture, ToolCapability, ToolContext, ToolError, ToolHandler, ToolOutput, ToolRegistry};
use crate::terminal::TerminalService;
use std::sync::Arc;

pub fn register(reg: &ToolRegistry) {
    reg.register(Arc::new(QueryCodeGraphTool));
    reg.register(Arc::new(GetFocusedContextTool));
    reg.register(Arc::new(RunDiagnosticsTool));
    reg.register(Arc::new(GetDiagnosticsTool));
}

struct QueryCodeGraphTool;
impl ToolHandler for QueryCodeGraphTool {
    fn name(&self) -> &'static str { "query_code_graph" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let symbol = args.get("symbol").and_then(|v| v.as_str()).unwrap_or("");
            let query_type = args.get("query_type").and_then(|v| v.as_str()).unwrap_or("callers");
            let engine = ctx.get_or_create_semantic_graph()?;
            let out = match query_type {
                "callers" => serde_json::to_value(engine.query_callers(symbol)).unwrap_or_default(),
                "callees" => serde_json::to_value(engine.query_callees(symbol)).unwrap_or_default(),
                "dependencies" => serde_json::to_value(engine.query_dependencies(symbol, 2)).unwrap_or_default(),
                _ => {
                    return Err(ToolError::InvalidArgs(format!(
                        "Unknown query_type '{}', expected callers, callees, or dependencies",
                        query_type
                    )))
                }
            };
            Ok(ToolOutput::new(out))
        })
    }
}

struct GetFocusedContextTool;
impl ToolHandler for GetFocusedContextTool {
    fn name(&self) -> &'static str { "get_focused_context" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ReadOnly }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let symbol = args.get("symbol").and_then(|v| v.as_str()).unwrap_or("");
            let engine = ctx.get_or_create_semantic_graph()?;
            let result = engine.get_focused_context(symbol);
            Ok(ToolOutput::new(serde_json::to_value(result).unwrap_or(serde_json::json!({ "found": false }))))
        })
    }
}

struct RunDiagnosticsTool;
impl ToolHandler for RunDiagnosticsTool {
    fn name(&self) -> &'static str { "run_diagnostics" }
    fn aliases(&self) -> &'static [&'static str] { &["run_compiler_diagnostics"] }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ExecuteCommand }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let timeout = args.get("timeout_secs").and_then(|v| v.as_u64()).unwrap_or(30);
            let svc = ctx.get_or_create_diag_service()?;
            let diags = svc.run_compiler_check(timeout).await?;
            let healing = svc.evaluate_and_heal(timeout).await?;
            let is_clean = diags.is_empty();
            let loop_detected = healing.as_ref().map(|h| h.loop_detected).unwrap_or(false);
            let loop_directive = healing.as_ref().map(|h| h.strict_instructions.clone());

            Ok(ToolOutput::new(serde_json::json!({
                "clean": is_clean,
                "error_count": diags.len(),
                "diagnostics": diags,
                "healing_prompt": healing,
                "loop_detected": loop_detected,
                "loop_breaker_directive": loop_directive
            })))
        })
    }
}

struct GetDiagnosticsTool;
impl ToolHandler for GetDiagnosticsTool {
    fn name(&self) -> &'static str { "get_diagnostics" }
    fn required_capability(&self) -> ToolCapability { ToolCapability::ExecuteCommand }
    fn execute<'a>(&'a self, ctx: &'a ToolContext, args: serde_json::Value) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let forced_tool = args.get("tool").and_then(|t| t.as_str()).unwrap_or("").to_string();
            let root = ctx.workspace_root()?;
            let cwd = root.to_string_lossy().to_string();

            let chosen = match forced_tool.as_str() {
                "cargo_check" => "cargo check 2>&1",
                "tsc" => "npx tsc --noEmit 2>&1",
                "eslint" => "npx eslint . --max-warnings=0 2>&1",
                "pylint" => "python -m pylint . 2>&1",
                _ => {
                    if root.join("Cargo.toml").exists() { "cargo check 2>&1" }
                    else if root.join("tsconfig.json").exists() { "npx tsc --noEmit 2>&1" }
                    else if root.join(".eslintrc.json").exists() || root.join(".eslintrc.js").exists() { "npx eslint . --max-warnings=20 2>&1" }
                    else if root.join("requirements.txt").exists() || root.join("setup.py").exists() { "python -m pylint . --errors-only 2>&1" }
                    else { "echo No recognized diagnostic tool found" }
                }
            };

            let res = TerminalService::run_command(chosen, &cwd, 60).await?;
            Ok(ToolOutput::new(serde_json::json!({
                "success": res.success,
                "output": format!("{}{}", res.stdout, res.stderr),
                "exit_code": res.exit_code
            })))
        })
    }
}
