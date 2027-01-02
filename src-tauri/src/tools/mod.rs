pub mod fs_tools;
pub mod graph_tools;
pub mod lsp_tools;
pub mod memory_tools;
pub mod schemas;
pub mod terminal_tools;
pub mod vfs_tools;
pub mod web_tools;

pub use schemas::get_available_tool_schemas;

use crate::diagnostics;
use crate::isolation;
use crate::policy::{AgentMode, PolicyEngine};
use crate::semantic_graph;
use crate::vfs;
use crate::workspace::WorkspaceService;
use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex, RwLock};
use std::time::Instant;
use tauri::{AppHandle, Emitter, Manager};
use tokio_util::sync::CancellationToken;

pub const MAX_IPC_OUTPUT_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolCapability {
    ReadOnly,
    WriteFile,
    ExecuteCommand,
    NetworkRead,
    ExternalMcp,
}

#[derive(Debug, Clone)]
pub enum ToolError {
    UnknownTool(String),
    InvalidArgs(String),
    PolicyDenied(String),
    PathBoundary(String),
    ExecutionFailed(String),
    Cancelled,
}

impl fmt::Display for ToolError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ToolError::UnknownTool(name) => write!(f, "Unrecognized tool: {}", name),
            ToolError::InvalidArgs(msg) => write!(f, "{}", msg),
            ToolError::PolicyDenied(reason) => write!(f, "Policy violation: {}", reason),
            ToolError::PathBoundary(msg) => write!(f, "Path boundary error: {}", msg),
            ToolError::ExecutionFailed(msg) => write!(f, "{}", msg),
            ToolError::Cancelled => write!(f, "Tool execution cancelled"),
        }
    }
}

impl From<ToolError> for String {
    fn from(err: ToolError) -> Self {
        err.to_string()
    }
}

impl From<String> for ToolError {
    fn from(msg: String) -> Self {
        ToolError::ExecutionFailed(msg)
    }
}

impl From<&str> for ToolError {
    fn from(msg: &str) -> Self {
        ToolError::ExecutionFailed(msg.to_string())
    }
}

#[derive(Debug, Clone)]
pub struct ToolOutput {
    pub value: serde_json::Value,
}

impl ToolOutput {
    pub fn new(value: serde_json::Value) -> Self {
        Self { value }
    }

    pub fn into_json(self) -> serde_json::Value {
        self.value
    }
}

impl From<serde_json::Value> for ToolOutput {
    fn from(value: serde_json::Value) -> Self {
        Self { value }
    }
}

#[derive(Clone)]
pub struct ToolContext {
    pub app: AppHandle,
    pub mode: AgentMode,
    pub cancel_token: CancellationToken,
    pub workspace: Arc<Mutex<WorkspaceService>>,
    pub active_mode: Arc<RwLock<AgentMode>>,
    pub active_ops: Arc<Mutex<HashMap<String, CancellationToken>>>,
    pub isolation_engine: Arc<RwLock<Option<isolation::IsolationEngine>>>,
    pub semantic_graph: Arc<RwLock<Option<semantic_graph::SemanticGraphEngine>>>,
    pub workspace_index: Arc<RwLock<Option<crate::engines::index_engine::WorkspaceIndexEngine>>>,
    pub diagnostics_service: Arc<RwLock<Option<diagnostics::DiagnosticService>>>,
    pub vfs: Arc<RwLock<Option<vfs::VfsEngine>>>,
    pub agent_working_dir: Arc<RwLock<Option<PathBuf>>>,
    pub lsp_manager: Arc<crate::lsp::LspManager>,
    pub turn_checkpoints: Arc<Mutex<vfs::checkpoints::CheckpointStore>>,
}

impl ToolContext {
    pub fn workspace_root(&self) -> Result<PathBuf, ToolError> {
        let ws = self
            .workspace
            .lock()
            .map_err(|e| ToolError::ExecutionFailed(e.to_string()))?;
        ws.get_root()
            .ok_or_else(|| ToolError::ExecutionFailed("No workspace open".to_string()))
    }

    pub fn record_pre_edit_baseline(&self, rel_or_abs_path: &str) {
        if let Ok(root) = self.workspace_root() {
            if let Ok(mut store) = self.turn_checkpoints.lock() {
                store.record_pre_edit_baseline(&root, rel_or_abs_path);
            }
        }
    }

    pub fn get_or_create_vfs_engine(&self) -> Result<vfs::VfsEngine, ToolError> {
        if let Ok(guard) = self.vfs.read() {
            if let Some(ref engine) = *guard {
                return Ok(engine.clone());
            }
        }
        let root = self
            .workspace_root()
            .map_err(|_| ToolError::ExecutionFailed("No workspace root is currently active".into()))?;
        let engine = vfs::VfsEngine::new(root);
        if let Ok(mut guard) = self.vfs.write() {
            *guard = Some(engine.clone());
        }
        Ok(engine)
    }

    pub fn get_or_create_diag_service(&self) -> Result<diagnostics::DiagnosticService, ToolError> {
        if let Ok(guard) = self.diagnostics_service.read() {
            if let Some(ref svc) = *guard {
                return Ok(svc.clone());
            }
        }
        let root = self
            .workspace_root()
            .map_err(|_| ToolError::ExecutionFailed("No workspace root is currently active".into()))?;
        let svc = diagnostics::DiagnosticService::new(root);
        if let Ok(mut guard) = self.diagnostics_service.write() {
            *guard = Some(svc.clone());
        }
        Ok(svc)
    }

    pub fn get_or_create_isolation_engine(&self, fallback_root: Option<PathBuf>) -> Result<isolation::IsolationEngine, ToolError> {
        if let Ok(guard) = self.isolation_engine.read() {
            if let Some(ref engine) = *guard {
                return Ok(engine.clone());
            }
        }
        let root = match fallback_root {
            Some(r) => r,
            None => self.workspace_root()?,
        };
        let engine = isolation::IsolationEngine::new(root).map_err(ToolError::ExecutionFailed)?;
        if let Ok(mut guard) = self.isolation_engine.write() {
            *guard = Some(engine.clone());
        }
        Ok(engine)
    }

    pub fn get_or_create_semantic_graph(&self) -> Result<semantic_graph::SemanticGraphEngine, ToolError> {
        if let Ok(guard) = self.semantic_graph.read() {
            if let Some(ref engine) = *guard {
                return Ok(engine.clone());
            }
        }
        let root = self.workspace_root()?;
        let engine = semantic_graph::SemanticGraphEngine::new(root);
        if let Ok(mut guard) = self.semantic_graph.write() {
            *guard = Some(engine.clone());
        }
        Ok(engine)
    }

    pub fn get_or_create_workspace_index(
        &self,
    ) -> Result<crate::engines::index_engine::WorkspaceIndexEngine, ToolError> {
        if let Ok(guard) = self.workspace_index.read() {
            if let Some(ref engine) = *guard {
                return Ok(engine.clone());
            }
        }
        let root = self.workspace_root()?;
        let engine = crate::engines::index_engine::WorkspaceIndexEngine::new(root);
        engine.rebuild_index_sync();
        if let Ok(mut guard) = self.workspace_index.write() {
            *guard = Some(engine.clone());
        }
        Ok(engine)
    }

    pub fn upsert_workspace_index(&self, rel_path: &str, content: &str) {
        if let Ok(guard) = self.workspace_index.read() {
            if let Some(ref engine) = *guard {
                engine.upsert_file(rel_path, content);
            }
        }
    }

    pub fn remove_workspace_index(&self, rel_path: &str) {
        if let Ok(guard) = self.workspace_index.read() {
            if let Some(ref engine) = *guard {
                engine.remove_file(rel_path);
            }
        }
    }
}

pub fn tool_path_arg<'a>(arguments: &'a serde_json::Value, tool: &str) -> Result<&'a str, ToolError> {
    for key in ["path", "file_path", "filePath"] {
        if let Some(p) = arguments.get(key).and_then(|v| v.as_str()) {
            let trimmed = p.trim();
            if !trimmed.is_empty() {
                if let Some(idx) = trimmed.rfind('.') {
                    let ext = &trimmed[idx + 1..];
                    if ext.len() == 1
                        && ext != "c"
                        && ext != "h"
                        && ext != "d"
                        && ext != "r"
                        && ext != "R"
                        && ext != "C"
                        && ext != "H"
                    {
                        let suggestion = if ext.eq_ignore_ascii_case("j") {
                            "Did you mean '.js'?"
                        } else {
                            "Please provide full extension."
                        };
                        return Err(ToolError::InvalidArgs(format!(
                            "{{\"error\":\"invalid_path\",\"tool\":\"{tool}\",\"message\":\"Truncated/hallucinated file extension '.{ext}' in path '{trimmed}'. {suggestion}\"}}"
                        )));
                    }
                }
                return Ok(trimmed);
            }
        }
    }
    let received = match arguments.as_object() {
        Some(obj) if !obj.is_empty() => obj.keys().cloned().collect::<Vec<_>>().join(", "),
        Some(_) => "(empty)".to_string(),
        None => "(non-object arguments)".to_string(),
    };
    Err(ToolError::InvalidArgs(format!(
        "{{\"error\":\"invalid_arguments\",\"tool\":\"{tool}\",\"message\":\"{tool} requires a non-empty 'path' string (workspace-relative, e.g. src/main.rs). Arguments received had keys: [{received}]. Re-issue the tool call as JSON with a proper 'path' field.\"}}"
    )))
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Object-safe async tool handler trait.
///
/// Future MCP and LSP tools implement this trait and register dynamically via
/// `ToolRegistry::register` without touching `lib.rs`.
pub trait ToolHandler: Send + Sync {
    fn name(&self) -> &'static str;
    fn aliases(&self) -> &'static [&'static str] {
        &[]
    }
    fn description(&self) -> &'static str {
        ""
    }
    fn input_schema(&self) -> serde_json::Value {
        serde_json::json!({ "type": "object", "properties": {} })
    }
    fn required_capability(&self) -> ToolCapability;
    fn execute<'a>(
        &'a self,
        ctx: &'a ToolContext,
        args: serde_json::Value,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolError>>;
}

pub struct ToolRegistry {
    handlers: RwLock<HashMap<String, Arc<dyn ToolHandler>>>,
    dynamic_schemas: RwLock<Vec<serde_json::Value>>,
}

impl Default for ToolRegistry {
    fn default() -> Self {
        Self::with_builtin_handlers()
    }
}

impl ToolRegistry {
    pub fn new() -> Self {
        Self {
            handlers: RwLock::new(HashMap::new()),
            dynamic_schemas: RwLock::new(Vec::new()),
        }
    }

    pub fn with_builtin_handlers() -> Self {
        let reg = Self::new();
        vfs_tools::register(&reg);
        fs_tools::register(&reg);
        terminal_tools::register(&reg);
        graph_tools::register(&reg);
        lsp_tools::register(&reg);
        memory_tools::register(&reg);
        web_tools::register(&reg);
        reg
    }

    /// Registers a built-in or runtime (MCP / LSP) tool handler.
    pub fn register(&self, handler: Arc<dyn ToolHandler>) {
        let primary = handler.name().to_string();
        if let Ok(mut map) = self.handlers.write() {
            map.insert(primary.clone(), handler.clone());
            for alias in handler.aliases() {
                map.insert((*alias).to_string(), handler.clone());
            }
        }
        if !handler.description().is_empty() {
            if let Ok(mut schemas) = self.dynamic_schemas.write() {
                schemas.retain(|item| {
                    item.get("function")
                        .and_then(|f| f.get("name"))
                        .and_then(|n| n.as_str())
                        != Some(primary.as_str())
                });
                schemas.push(serde_json::json!({
                    "type": "function",
                    "function": {
                        "name": primary,
                        "description": handler.description(),
                        "parameters": handler.input_schema()
                    }
                }));
            }
        }
    }

    /// Unregisters all dynamically registered handlers and schemas matching `prefix`
    /// (used when disconnecting or restarting an MCP server).
    pub fn unregister_prefix(&self, prefix: &str) {
        if let Ok(mut map) = self.handlers.write() {
            map.retain(|k, _| !k.starts_with(prefix));
        }
        if let Ok(mut schemas) = self.dynamic_schemas.write() {
            schemas.retain(|item| {
                let name = item
                    .get("function")
                    .and_then(|f| f.get("name"))
                    .and_then(|n| n.as_str())
                    .unwrap_or("");
                !name.starts_with(prefix)
            });
        }
    }

    pub fn list_schemas(&self) -> serde_json::Value {
        let mut base = match get_available_tool_schemas() {
            serde_json::Value::Array(arr) => arr,
            _ => Vec::new(),
        };
        self.append_dynamic_schemas(&mut base);
        sort_schemas_deterministically(&mut base);
        serde_json::Value::Array(base)
    }

    /// Returns a focused, high-signal tool schema set filtered per turn intent when
    /// `allowed_tools` is supplied, or the provider-appropriate baseline otherwise.
    pub fn list_schemas_filtered(
        &self,
        provider: &str,
        model: &str,
        allowed_tools: Option<&[String]>,
    ) -> serde_json::Value {
        if let Some(allow) = allowed_tools {
            if !allow.is_empty() {
                let mut all = match self.list_schemas() {
                    serde_json::Value::Array(arr) => arr,
                    _ => Vec::new(),
                };
                all.retain(|item| {
                    let name = item
                        .get("function")
                        .and_then(|f| f.get("name"))
                        .and_then(|n| n.as_str())
                        .unwrap_or("");
                    allow.iter().any(|a| a == name)
                });
                sort_schemas_deterministically(&mut all);
                return serde_json::Value::Array(all);
            }
        }
        self.list_schemas_for_provider(provider, model)
    }

    /// Returns a focused, high-signal tool schema set for local/Ollama models so
    /// 7B-14B models don't suffer tool-selection degradation from 48+ schemas.
    pub fn list_schemas_for_provider(&self, provider: &str, _model: &str) -> serde_json::Value {
        if !provider.eq_ignore_ascii_case("ollama") {
            return self.list_schemas();
        }
        const OLLAMA_CORE_TOOLS: &[&str] = &[
            "list_files",
            "read_file",
            "read_file_lines",
            "write_file",
            "patch_file",
            "edit_symbol_body",
            "delete_file",
            "rename_file",
            "rename_symbol_workspace",
            "create_directory",
            "search_files",
            "search_codebase_index",
            "find_symbol",
            "query_code_graph",
            "get_project_structure",
            "run_command",
            "inspect_agent_terminals",
            "kill_agent_terminal",
            "git_status",
            "git_diff",
            "run_diagnostics",
            "web_search",
            "fetch_page",
            "save_project_memory",
            "recall_ram_context",
            "update_task_plan",
            "spawn_parallel_subagents",
        ];
        let mut base = match get_available_tool_schemas() {
            serde_json::Value::Array(arr) => arr
                .into_iter()
                .filter(|item| {
                    let name = item
                        .get("function")
                        .and_then(|f| f.get("name"))
                        .and_then(|n| n.as_str())
                        .unwrap_or("");
                    OLLAMA_CORE_TOOLS.contains(&name)
                })
                .collect::<Vec<_>>(),
            _ => Vec::new(),
        };
        self.append_dynamic_schemas(&mut base);
        sort_schemas_deterministically(&mut base);
        serde_json::Value::Array(base)
    }

    fn append_dynamic_schemas(&self, base: &mut Vec<serde_json::Value>) {
        if let Ok(dyn_list) = self.dynamic_schemas.read() {
            for item in dyn_list.iter() {
                let name = item
                    .get("function")
                    .and_then(|f| f.get("name"))
                    .and_then(|n| n.as_str());
                if let Some(n) = name {
                    let already_present = base.iter().any(|b| {
                        b.get("function")
                            .and_then(|f| f.get("name"))
                            .and_then(|x| x.as_str())
                            == Some(n)
                    });
                    if !already_present {
                        base.push(item.clone());
                    }
                }
            }
        }
    }

    /// Centralized 5-stage middleware pipeline:
    /// 1. Lookup & Schema Validation
    /// 2. Atomic Policy Snapshot
    /// 3. Authorization & Path Boundary Gate
    /// 4. Execution Telemetry & Cancellation
    /// 5. Output Size Guard
    pub async fn dispatch(
        &self,
        name: &str,
        args: serde_json::Value,
        mode_override: Option<AgentMode>,
        ctx: &ToolContext,
    ) -> Result<serde_json::Value, String> {
        let started = Instant::now();

        // 1. Lookup & Schema Validation
        let handler = {
            let map = self
                .handlers
                .read()
                .map_err(|e| format!("ToolRegistry lock poisoned: {}", e))?;
            map.get(name).cloned().ok_or_else(|| {
                if name.starts_with("mcp__") {
                    let suffix = name.rsplit("__").next().unwrap_or("");
                    let suggestion = match suffix {
                        "list_directory" | "directory_tree" | "list_dir" => "list_files",
                        "read_file" | "read_text_file" => "read_file",
                        "read_multiple_files" => "read_multiple_files",
                        "search_files" | "grep" => "search_files",
                        "write_file" => "write_file",
                        "edit_file" => "patch_file",
                        "create_directory" => "create_directory",
                        "move_file" => "rename_file",
                        _ => "list_files / read_file / search_files / patch_file",
                    };
                    format!(
                        "MCP tool '{}' is unavailable (that MCP server is disconnected or disabled). Do NOT call mcp__* tools; call the built-in tool '{}' instead.",
                        name, suggestion
                    )
                } else {
                    format!(
                        "Unrecognized tool: {}. Available built-in tools: list_files, read_file, read_file_lines, write_file, patch_file, delete_file, search_files, find_symbol, get_project_structure, run_command.",
                        name
                    )
                }
            })?
        };

        if !args.is_object() && !args.is_null() {
            return Err(ToolError::InvalidArgs(format!(
                "Tool '{}' expects a JSON object for arguments.",
                name
            ))
            .to_string());
        }

        // 2. Atomic Policy Snapshot
        let effective_mode = match mode_override {
            Some(m) => m,
            None => ctx
                .active_mode
                .read()
                .map(|g| *g)
                .unwrap_or(ctx.mode),
        };

        // 3. Authorization & Path Boundary Gate
        let target = args
            .get("path")
            .or_else(|| args.get("file_path"))
            .or_else(|| args.get("filePath"))
            .or_else(|| args.get("command"))
            .or_else(|| args.get("query"))
            .and_then(|v| v.as_str())
            .unwrap_or("");

        if target.contains('\0') {
            return Err(ToolError::PathBoundary("NUL byte in target path".into()).to_string());
        }

        // Path traversal check for file-oriented paths (skip shell commands/search queries)
        if let Some(raw_path) = args
            .get("path")
            .or_else(|| args.get("file_path"))
            .or_else(|| args.get("filePath"))
            .and_then(|v| v.as_str())
        {
            if raw_path.split(['/', '\\']).any(|seg| seg == "..") {
                return Err(ToolError::PathBoundary(format!(
                    "Parent directory traversal ('..') is not permitted in path '{}'",
                    raw_path
                ))
                .to_string());
            }
        }

        let decision = PolicyEngine::evaluate(effective_mode, name, target, false);
        if !decision.allowed {
            if let Some(app_state) = ctx.app.try_state::<crate::AppState>() {
                if let Ok(mut dlog) = app_state.daily_logger.try_lock() {
                    dlog.log_agentic(
                        crate::logger::AgenticLogEntry {
                            event_type: "POLICY_DECISION".into(),
                            interaction_type: Some(if matches!(effective_mode, AgentMode::Ask) { "Ask".into() } else { "Chat".into() }),
                            mode: Some(format!("{:?}", effective_mode)),
                            tool_name: Some(name.to_string()),
                            target_path: if target.is_empty() { None } else { Some(target.to_string()) },
                            policy_decision: Some(format!("BLOCKED: {}", decision.reason)),
                            outcome: Some("blocked".into()),
                            error: Some(decision.reason.clone()),
                            ..Default::default()
                        },
                        true,
                    );
                }
            }
            return Err(ToolError::PolicyDenied(decision.reason).to_string());
        }

        // 4. Execution Telemetry & Cancellation
        if ctx.cancel_token.is_cancelled() {
            return Err(ToolError::Cancelled.to_string());
        }

        let mut scoped_ctx = ctx.clone();
        scoped_ctx.mode = effective_mode;
        let target_owned = target.to_string();

        let exec_result = handler.execute(&scoped_ctx, args).await;
        let duration_ms = started.elapsed().as_millis() as u64;

        let status_label = if exec_result.is_ok() { "ok" } else { "error" };
        let _ = ctx.app.emit(
            "agent-tool-audit",
            serde_json::json!({
                "tool": name,
                "mode": format!("{:?}", effective_mode),
                "capability": format!("{:?}", handler.required_capability()),
                "status": status_label,
                "duration_ms": duration_ms,
            }),
        );

        let is_write_tool = matches!(
            name,
            "write_file" | "patch_file" | "vfs_shadow_write" | "delete_file" | "run_command"
        );
        if let Some(app_state) = ctx.app.try_state::<crate::AppState>() {
            if let Ok(mut dlog) = app_state.daily_logger.try_lock() {
                let err_msg = exec_result.as_ref().err().map(|e| e.to_string());
                let decision_label = if matches!(effective_mode, AgentMode::Dev)
                    && matches!(name, "write_file" | "patch_file" | "vfs_shadow_write")
                {
                    "VFS_STAGED"
                } else if decision.requires_approval {
                    "ALLOWED_WITH_APPROVAL"
                } else {
                    "ALLOWED"
                };
                dlog.log_agentic(
                    crate::logger::AgenticLogEntry {
                        event_type: "POLICY_DECISION".into(),
                        interaction_type: Some(if matches!(effective_mode, AgentMode::Ask) { "Ask".into() } else { "Chat".into() }),
                        mode: Some(format!("{:?}", effective_mode)),
                        tool_name: Some(name.to_string()),
                        target_path: if target_owned.is_empty() { None } else { Some(target_owned.clone()) },
                        policy_decision: Some(format!("{} ({})", decision_label, decision.reason)),
                        outcome: Some(format!("{} ({}ms)", status_label, duration_ms)),
                        error: err_msg,
                        ..Default::default()
                    },
                    is_write_tool || exec_result.is_err(),
                );
            }
        }

        // 5. Output Size Guard & Self-Healing Error-to-Action Translation
        let mode_label = format!("{:?}", effective_mode);
        match exec_result {
            Ok(out) => Ok(guard_output_size(out.into_json())),
            Err(err) => Err(format_self_healing_tool_error(name, &target_owned, &mode_label, &err.to_string())),
        }
    }
}

fn format_self_healing_tool_error(tool_name: &str, target_path: &str, mode_label: &str, raw_err: &str) -> String {
    let lower = raw_err.to_ascii_lowercase();
    let interaction_type = if mode_label.eq_ignore_ascii_case("ask") { "Ask" } else { "Chat" };
    let target_display = if target_path.is_empty() { "<none>" } else { target_path };
    let (step1, step2) = if tool_name == "patch_file"
        && (lower.contains("not found") || lower.contains("anchor") || lower.contains("mismatch") || lower.contains("old_text"))
    {
        (
            format!("Call `read_file({{\"path\": \"{}\"}})` or use the 35 numbered lines returned above to verify exact line text.", target_display),
            format!("Retry `patch_file({{\"path\": \"{}\", \"old_text\": \"<exact lines>\", \"new_text\": \"<updated lines>\"}})` — never skip this file or dump raw code in chat.", target_display),
        )
    } else if lower.contains("no such file")
        || lower.contains("cannot find the path")
        || lower.contains("directory")
        || lower.contains("not a directory")
        || lower.contains("os error 3")
        || lower.contains("os error 2")
        || lower.contains("invalid_path")
    {
        let norm = target_display.replace('\\', "/");
        (
            format!("Call `create_directory({{\"path\": \"{}\"}})` or verify the workspace-relative path using forward slashes.", norm),
            format!("Retry `{}` on `\"{}\"` immediately — never skip this file or dump raw code in chat.", tool_name, norm),
        )
    } else if tool_name == "run_command"
        || lower.contains("compile")
        || lower.contains("syntax")
        || lower.contains("module not found")
        || lower.contains("cannot find module")
        || lower.contains("exit")
    {
        (
            format!("Call `web_search({{\"query\": \"{} fix\"}})` to verify modern API syntax or missing dependency usage.", raw_err.lines().next().unwrap_or("build error").chars().take(80).collect::<String>()),
            "Apply the verified fix with `patch_file` and re-run `run_command` — never guess or skip verification.".to_string(),
        )
    } else {
        (
            format!("Call `read_file({{\"path\": \"{}\"}})` or inspect the exact failure reason above to adjust arguments.", target_display),
            format!("Retry `{}` on `\"{}\"` with corrected arguments — never skip this file or dump raw code in chat.", tool_name, target_display),
        )
    };
    format!(
        "[TOOL EXECUTION FAILED]\n[ERROR CAUSE]: Tool `{}` failed on `{}` (Type: {}, Mode: {}): {}\n[FIX BLOCKS]:\n1. {}\n2. {}",
        tool_name, target_display, interaction_type, mode_label, raw_err, step1, step2
    )
}

/// Deterministic lexicographical sort of JSON tool schemas by function/tool name
/// so Ollama & LM Studio KV-cache prefixes stay byte-identical across turns.
fn sort_schemas_deterministically(schemas: &mut [serde_json::Value]) {
    schemas.sort_by(|a, b| {
        let name_a = a
            .pointer("/function/name")
            .and_then(|v| v.as_str())
            .or_else(|| a.get("name").and_then(|v| v.as_str()))
            .unwrap_or("");
        let name_b = b
            .pointer("/function/name")
            .and_then(|v| v.as_str())
            .or_else(|| b.get("name").and_then(|v| v.as_str()))
            .unwrap_or("");
        name_a.cmp(name_b)
    });
}

fn guard_output_size(mut val: serde_json::Value) -> serde_json::Value {
    fn clamp_value(v: &mut serde_json::Value) {
        match v {
            serde_json::Value::String(s) => {
                if s.len() > MAX_IPC_OUTPUT_BYTES {
                    let mut end = MAX_IPC_OUTPUT_BYTES;
                    while !s.is_char_boundary(end) && end > 0 {
                        end -= 1;
                    }
                    let omitted = s.len() - end;
                    s.truncate(end);
                    s.push_str(&format!("\n\n… [truncated {} bytes for IPC safety]", omitted));
                }
            }
            serde_json::Value::Array(arr) => {
                for item in arr.iter_mut() {
                    clamp_value(item);
                }
            }
            serde_json::Value::Object(map) => {
                for (_, item) in map.iter_mut() {
                    clamp_value(item);
                }
            }
            _ => {}
        }
    }
    clamp_value(&mut val);
    val
}
