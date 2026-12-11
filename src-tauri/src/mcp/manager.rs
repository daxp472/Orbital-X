use super::client::McpClient;
use super::config;
use super::types::{
    sanitize_mcp_segment, McpPromptInfo, McpResourceInfo, McpResourceTemplateInfo,
    McpServerConfig, McpServerSnapshot, McpServerStatus, McpToolInfo, MASKED_SECRET_SENTINEL,
};
use crate::tools::{BoxFuture, ToolCapability, ToolContext, ToolError, ToolHandler, ToolOutput, ToolRegistry};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use tauri::{AppHandle, Emitter};

struct ManagedServer {
    name: String,
    scope: String,
    config: McpServerConfig,
    status: McpServerStatus,
    error: Option<String>,
    protocol_version: Option<String>,
    client: Option<Arc<McpClient>>,
    tools: Vec<McpToolInfo>,
    resources: Vec<McpResourceInfo>,
    resource_templates: Vec<McpResourceTemplateInfo>,
    prompts: Vec<McpPromptInfo>,
}

pub struct McpManager {
    servers: RwLock<HashMap<String, ManagedServer>>,
    tool_registry: Arc<ToolRegistry>,
    workspace_root: RwLock<Option<PathBuf>>,
    app_handle: RwLock<Option<AppHandle>>,
}

struct McpDynamicToolHandler {
    namespaced: &'static str,
    server_name: String,
    remote_tool_name: String,
    description_leaked: &'static str,
    schema: serde_json::Value,
    manager: Arc<McpManager>,
}

impl ToolHandler for McpDynamicToolHandler {
    fn name(&self) -> &'static str {
        self.namespaced
    }

    fn description(&self) -> &'static str {
        self.description_leaked
    }

    fn input_schema(&self) -> serde_json::Value {
        self.schema.clone()
    }

    fn required_capability(&self) -> ToolCapability {
        ToolCapability::ExternalMcp
    }

    fn execute<'a>(
        &'a self,
        _ctx: &'a ToolContext,
        args: serde_json::Value,
    ) -> BoxFuture<'a, Result<ToolOutput, ToolError>> {
        Box::pin(async move {
            let res = self
                .manager
                .call_tool(&self.server_name, &self.remote_tool_name, args)
                .await
                .map_err(ToolError::ExecutionFailed)?;
            Ok(ToolOutput::new(res))
        })
    }
}

impl McpManager {
    pub fn new(tool_registry: Arc<ToolRegistry>) -> Arc<Self> {
        let mgr = Arc::new(Self {
            servers: RwLock::new(HashMap::new()),
            tool_registry,
            workspace_root: RwLock::new(None),
            app_handle: RwLock::new(None),
        });
        mgr
    }

    pub fn set_app_handle(&self, app: AppHandle) {
        if let Ok(mut g) = self.app_handle.write() {
            *g = Some(app);
        }
    }

    fn emit_status_changed(&self) {
        if let Ok(g) = self.app_handle.read() {
            if let Some(ref app) = *g {
                let _ = app.emit("mcp-servers-changed", self.list_snapshots());
            }
        }
    }

    pub async fn reload_from_disk(self: &Arc<Self>, workspace_root: Option<PathBuf>) {
        if let Ok(mut wr) = self.workspace_root.write() {
            *wr = workspace_root.clone();
        }
        let cfg = config::load_merged_config(workspace_root.as_deref());

        // Shutdown removed servers
        let existing_names: Vec<String> = self
            .servers
            .read()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default();
        for name in existing_names {
            if !cfg.mcp_servers.contains_key(&name) {
                self.disconnect_server(&name).await;
                if let Ok(mut m) = self.servers.write() {
                    m.remove(&name);
                }
            }
        }

        let ws_names: std::collections::HashSet<String> = workspace_root
            .as_deref()
            .map(|r| config::read_config_file(&config::workspace_mcp_config_path(r)).mcp_servers.into_keys().collect())
            .unwrap_or_default();

        // Connect or update configured servers
        let mut handles = Vec::new();
        for (name, srv_cfg) in cfg.mcp_servers {
            let mgr = self.clone();
            let scope = if ws_names.contains(&name) { "workspace" } else { "global" }.to_string();
            handles.push(tokio::spawn(async move {
                let _ = mgr.connect_or_update_server_with_scope(&name, srv_cfg, &scope).await;
            }));
        }
        for h in handles {
            let _ = h.await;
        }
        self.emit_status_changed();
    }

    pub async fn connect_or_update_server(
        self: &Arc<Self>,
        name: &str,
        cfg: McpServerConfig,
    ) -> Result<(), String> {
        let existing_scope = self
            .servers
            .read()
            .ok()
            .and_then(|m| m.get(name).map(|s| s.scope.clone()))
            .unwrap_or_else(|| "global".to_string());
        self.connect_or_update_server_with_scope(name, cfg, &existing_scope)
            .await
    }

    pub async fn connect_or_update_server_with_scope(
        self: &Arc<Self>,
        name: &str,
        cfg: McpServerConfig,
        scope: &str,
    ) -> Result<(), String> {
        self.disconnect_server(name).await;
        let scope_owned = scope.to_string();

        if cfg.disabled {
            if let Ok(mut map) = self.servers.write() {
                map.insert(
                    name.to_string(),
                    ManagedServer {
                        name: name.to_string(),
                        scope: scope_owned,
                        config: cfg,
                        status: McpServerStatus::Disabled,
                        error: None,
                        protocol_version: None,
                        client: None,
                        tools: vec![],
                        resources: vec![],
                        resource_templates: vec![],
                        prompts: vec![],
                    },
                );
            }
            self.emit_status_changed();
            return Ok(());
        }

        if let Ok(mut map) = self.servers.write() {
            map.insert(
                name.to_string(),
                ManagedServer {
                    name: name.to_string(),
                    scope: scope_owned.clone(),
                    config: cfg.clone(),
                    status: McpServerStatus::Connecting,
                    error: None,
                    protocol_version: None,
                    client: None,
                    tools: vec![],
                    resources: vec![],
                    resource_templates: vec![],
                    prompts: vec![],
                },
            );
        }
        self.emit_status_changed();

        let ws_root = self.workspace_root.read().ok().and_then(|g| g.clone());
        match McpClient::connect_and_initialize(name, &cfg, ws_root.as_deref()).await {
            Ok((client, bundle)) => {
                // Register tools dynamically in ToolRegistry
                for tool in &bundle.tools {
                    let leaked_name: &'static str = Box::leak(tool.namespaced_name.clone().into_boxed_str());
                    let leaked_desc: &'static str = Box::leak(
                        format!("[MCP:{}] {}", name, tool.description).into_boxed_str(),
                    );
                    let handler = Arc::new(McpDynamicToolHandler {
                        namespaced: leaked_name,
                        server_name: name.to_string(),
                        remote_tool_name: tool.name.clone(),
                        description_leaked: leaked_desc,
                        schema: tool.input_schema.clone(),
                        manager: self.clone(),
                    });
                    self.tool_registry.register(handler);
                }

                if let Ok(mut map) = self.servers.write() {
                    map.insert(
                        name.to_string(),
                        ManagedServer {
                            name: name.to_string(),
                            scope: scope_owned.clone(),
                            config: cfg,
                            status: McpServerStatus::Connected,
                            error: None,
                            protocol_version: Some(bundle.protocol_version),
                            client: Some(client),
                            tools: bundle.tools,
                            resources: bundle.resources,
                            resource_templates: bundle.resource_templates,
                            prompts: bundle.prompts,
                        },
                    );
                }
                self.emit_status_changed();
                Ok(())
            }
            Err(err) => {
                if let Ok(mut map) = self.servers.write() {
                    map.insert(
                        name.to_string(),
                        ManagedServer {
                            name: name.to_string(),
                            scope: scope_owned,
                            config: cfg,
                            status: McpServerStatus::Error,
                            error: Some(err.clone()),
                            protocol_version: None,
                            client: None,
                            tools: vec![],
                            resources: vec![],
                            resource_templates: vec![],
                            prompts: vec![],
                        },
                    );
                }
                self.emit_status_changed();
                Err(err)
            }
        }
    }

    pub async fn disconnect_server(&self, name: &str) {
        let prefix = format!("mcp__{}__", sanitize_mcp_segment(name));
        self.tool_registry.unregister_prefix(&prefix);

        let old_client = {
            let mut map = match self.servers.write() {
                Ok(m) => m,
                Err(_) => return,
            };
            if let Some(srv) = map.get_mut(name) {
                srv.status = McpServerStatus::Disconnected;
                srv.tools.clear();
                srv.client.take()
            } else {
                None
            }
        };
        if let Some(client) = old_client {
            client.shutdown().await;
        }
    }

    pub async fn shutdown_all(&self) {
        let names: Vec<String> = self
            .servers
            .read()
            .map(|map| map.keys().cloned().collect())
            .unwrap_or_default();
        for name in names {
            self.disconnect_server(&name).await;
        }
    }

    pub async fn restart_server(self: &Arc<Self>, name: &str) -> Result<(), String> {
        let cfg = {
            let map = self.servers.read().map_err(|e| e.to_string())?;
            map.get(name)
                .map(|s| s.config.clone())
                .ok_or_else(|| format!("Unknown MCP server '{}'", name))?
        };
        self.connect_or_update_server(name, cfg).await
    }

    pub async fn call_tool(
        self: &Arc<Self>,
        server_name: &str,
        tool_name: &str,
        arguments: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let client = {
            let map = self.servers.read().map_err(|e| e.to_string())?;
            map.get(server_name)
                .and_then(|s| s.client.clone())
                .ok_or_else(|| format!("MCP server '{}' is not connected", server_name))?
        };

        let res = client.call_tool(tool_name, arguments).await?;
        Ok(normalize_mcp_tool_result(res))
    }

    pub async fn read_resource(&self, server_name: &str, uri: &str) -> Result<serde_json::Value, String> {
        let client = {
            let map = self.servers.read().map_err(|e| e.to_string())?;
            map.get(server_name)
                .and_then(|s| s.client.clone())
                .ok_or_else(|| format!("MCP server '{}' is not connected", server_name))?
        };
        client.read_resource(uri).await
    }

    pub async fn get_prompt(
        &self,
        server_name: &str,
        prompt_name: &str,
        arguments: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let client = {
            let map = self.servers.read().map_err(|e| e.to_string())?;
            map.get(server_name)
                .and_then(|s| s.client.clone())
                .ok_or_else(|| format!("MCP server '{}' is not connected", server_name))?
        };
        client.get_prompt(prompt_name, arguments).await
    }

    pub fn is_tool_auto_approved(&self, namespaced_tool: &str) -> bool {
        let Ok(map) = self.servers.read() else {
            return false;
        };
        for srv in map.values() {
            if srv.status != McpServerStatus::Connected {
                continue;
            }
            if let Some(t) = srv.tools.iter().find(|t| t.namespaced_name == namespaced_tool) {
                return srv.config.auto_approve.iter().any(|a| a == "*" || a == &t.name || a == namespaced_tool);
            }
        }
        false
    }

    pub fn list_snapshots(&self) -> Vec<McpServerSnapshot> {
        let Ok(map) = self.servers.read() else {
            return vec![];
        };
        let mut out: Vec<McpServerSnapshot> = map
            .values()
            .map(|srv| {
                let mut masked_cfg = srv.config.clone();
                for val in masked_cfg.env.values_mut() {
                    if !val.is_empty() {
                        *val = MASKED_SECRET_SENTINEL.to_string();
                    }
                }
                for val in masked_cfg.headers.values_mut() {
                    if !val.is_empty() {
                        *val = MASKED_SECRET_SENTINEL.to_string();
                    }
                }
                McpServerSnapshot {
                    name: srv.name.clone(),
                    scope: srv.scope.clone(),
                    transport: srv.config.resolved_transport(),
                    status: srv.status,
                    error: srv.error.clone(),
                    protocol_version: srv.protocol_version.clone(),
                    disabled: srv.config.disabled,
                    auto_approve: srv.config.auto_approve.clone(),
                    tools: srv.tools.clone(),
                    resources: srv.resources.clone(),
                    resource_templates: srv.resource_templates.clone(),
                    prompts: srv.prompts.clone(),
                    logs: srv.client.as_ref().map(|c| c.recent_logs()).unwrap_or_default(),
                    config: masked_cfg,
                }
            })
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out
    }

    pub fn reveal_secret(&self, name: &str, kind: &str, key: &str) -> Option<String> {
        let map = self.servers.read().ok()?;
        let srv = map.get(name)?;
        match kind {
            "header" | "headers" => srv.config.headers.get(key).cloned(),
            _ => srv.config.env.get(key).cloned(),
        }
    }

    pub fn remove_from_memory(&self, name: &str) {
        if let Ok(mut map) = self.servers.write() {
            map.remove(name);
        }
        self.emit_status_changed();
    }

    pub fn get_server_logs(&self, name: &str) -> Vec<String> {
        self.servers
            .read()
            .ok()
            .and_then(|m| m.get(name).and_then(|s| s.client.as_ref().map(|c| c.recent_logs())))
            .unwrap_or_default()
    }

    pub fn spawn_health_monitor(mgr: Arc<Self>) {
        tauri::async_runtime::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(20));
            interval.tick().await;
            loop {
                interval.tick().await;
                let dead_servers: Vec<(String, McpServerConfig)> = {
                    let Ok(map) = mgr.servers.read() else { continue };
                    map.values()
                        .filter(|s| {
                            !s.config.disabled
                                && s.status == McpServerStatus::Connected
                                && s.client.as_ref().map(|c| !c.is_alive()).unwrap_or(true)
                        })
                        .map(|s| (s.name.clone(), s.config.clone()))
                        .collect()
                };

                for (name, cfg) in dead_servers {
                    // Exponential-backoff auto-reconnect
                    for attempt in 0..4u32 {
                        let delay = 1u64 << attempt;
                        tokio::time::sleep(std::time::Duration::from_secs(delay)).await;
                        if mgr.connect_or_update_server(&name, cfg.clone()).await.is_ok() {
                            break;
                        }
                    }
                }
            }
        });
    }
}

fn normalize_mcp_tool_result(res: serde_json::Value) -> serde_json::Value {
    let is_error = res.get("isError").and_then(|v| v.as_bool()).unwrap_or(false);
    let mut text_parts = Vec::new();
    let mut other_blocks = Vec::new();

    if let Some(arr) = res.get("content").and_then(|c| c.as_array()) {
        for block in arr {
            match block.get("type").and_then(|t| t.as_str()) {
                Some("text") => {
                    if let Some(txt) = block.get("text").and_then(|t| t.as_str()) {
                        text_parts.push(txt.to_string());
                    }
                }
                Some("image") | Some("resource") | Some("audio") => {
                    other_blocks.push(block.clone());
                }
                _ => other_blocks.push(block.clone()),
            }
        }
    }

    serde_json::json!({
        "isError": is_error,
        "text": text_parts.join("\n"),
        "content": res.get("content").cloned().unwrap_or(serde_json::json!([])),
        "attachments": other_blocks,
        "structuredContent": res.get("structuredContent").cloned().unwrap_or(serde_json::Value::Null),
    })
}
