use super::transport_http::HttpTransport;
use super::transport_stdio::StdioTransport;
use super::types::{
    format_mcp_tool_name, McpPromptInfo, McpResourceInfo, McpResourceTemplateInfo,
    McpServerConfig, McpToolInfo, McpTransportKind, PROTOCOL_VERSION_LATEST,
    PROTOCOL_VERSION_LEGACY,
};
use std::path::Path;
use std::sync::Arc;

pub enum McpTransport {
    Stdio(Arc<StdioTransport>),
    Http(Arc<HttpTransport>),
}

impl McpTransport {
    pub fn is_alive(&self) -> bool {
        match self {
            McpTransport::Stdio(t) => t.is_alive(),
            McpTransport::Http(t) => t.is_alive(),
        }
    }

    pub fn recent_logs(&self) -> Vec<String> {
        match self {
            McpTransport::Stdio(t) => t.recent_logs(),
            McpTransport::Http(t) => t.recent_logs(),
        }
    }

    pub async fn request(
        &self,
        method: &str,
        params: Option<serde_json::Value>,
        timeout_secs: u64,
    ) -> Result<serde_json::Value, String> {
        match self {
            McpTransport::Stdio(t) => t.request(method, params, timeout_secs).await,
            McpTransport::Http(t) => t.request(method, params, timeout_secs).await,
        }
    }

    pub async fn notify(&self, method: &str, params: Option<serde_json::Value>) -> Result<(), String> {
        match self {
            McpTransport::Stdio(t) => t.notify(method, params).await,
            McpTransport::Http(t) => t.notify(method, params).await,
        }
    }

    pub async fn shutdown(&self) {
        match self {
            McpTransport::Stdio(t) => t.shutdown().await,
            McpTransport::Http(t) => t.shutdown().await,
        }
    }
}

pub struct DiscoveryBundle {
    pub protocol_version: String,
    pub tools: Vec<McpToolInfo>,
    pub resources: Vec<McpResourceInfo>,
    pub resource_templates: Vec<McpResourceTemplateInfo>,
    pub prompts: Vec<McpPromptInfo>,
}

pub struct McpClient {
    pub server_name: String,
    pub transport_kind: McpTransportKind,
    transport: McpTransport,
    timeout_secs: u64,
}

impl McpClient {
    pub async fn connect_and_initialize(
        server_name: &str,
        config: &McpServerConfig,
        workspace_root: Option<&Path>,
    ) -> Result<(Arc<Self>, DiscoveryBundle), String> {
        let kind = config.resolved_transport();
        let timeout_secs = config.timeout_secs.unwrap_or(30);

        let transport = match kind {
            McpTransportKind::Stdio => {
                McpTransport::Stdio(StdioTransport::spawn(server_name, config, workspace_root).await?)
            }
            McpTransportKind::StreamableHttp | McpTransportKind::Sse => {
                McpTransport::Http(HttpTransport::connect(server_name, config).await?)
            }
        };

        let client = Arc::new(Self {
            server_name: server_name.to_string(),
            transport_kind: kind,
            transport,
            timeout_secs,
        });

        let bundle = client.handshake_and_discover().await?;
        Ok((client, bundle))
    }

    async fn handshake_and_discover(&self) -> Result<DiscoveryBundle, String> {
        let init_params = |proto: &str| {
            serde_json::json!({
                "protocolVersion": proto,
                "capabilities": {
                    "roots": { "listChanged": true }
                },
                "clientInfo": {
                    "name": "Orbital X",
                    "version": env!("CARGO_PKG_VERSION")
                }
            })
        };

        let init_res = match self
            .transport
            .request("initialize", Some(init_params(PROTOCOL_VERSION_LATEST)), self.timeout_secs)
            .await
        {
            Ok(v) => v,
            Err(_) => {
                if let McpTransport::Http(ref http) = self.transport {
                    http.set_protocol_version(PROTOCOL_VERSION_LEGACY).await;
                }
                self.transport
                    .request("initialize", Some(init_params(PROTOCOL_VERSION_LEGACY)), self.timeout_secs)
                    .await?
            }
        };

        let negotiated_proto = init_res
            .get("protocolVersion")
            .and_then(|v| v.as_str())
            .unwrap_or(PROTOCOL_VERSION_LATEST)
            .to_string();

        if let McpTransport::Http(ref http) = self.transport {
            http.set_protocol_version(&negotiated_proto).await;
        }

        // Required MCP lifecycle notification
        self.transport.notify("notifications/initialized", None).await?;

        // Parallel capability discovery
        let (tools_res, res_res, tmpl_res, prompts_res) = tokio::join!(
            self.transport.request("tools/list", Some(serde_json::json!({})), self.timeout_secs),
            self.transport.request("resources/list", Some(serde_json::json!({})), self.timeout_secs),
            self.transport.request("resources/templates/list", Some(serde_json::json!({})), self.timeout_secs),
            self.transport.request("prompts/list", Some(serde_json::json!({})), self.timeout_secs),
        );

        let tools = tools_res
            .ok()
            .and_then(|v| v.get("tools").cloned())
            .and_then(|arr| arr.as_array().cloned())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|item| {
                let name = item.get("name")?.as_str()?.to_string();
                let description = item
                    .get("description")
                    .and_then(|d| d.as_str())
                    .unwrap_or("")
                    .to_string();
                let input_schema = item
                    .get("inputSchema")
                    .cloned()
                    .unwrap_or_else(|| serde_json::json!({ "type": "object", "properties": {} }));
                Some(McpToolInfo {
                    namespaced_name: format_mcp_tool_name(&self.server_name, &name),
                    name,
                    description,
                    input_schema,
                })
            })
            .collect();

        let resources = res_res
            .ok()
            .and_then(|v| v.get("resources").cloned())
            .and_then(|arr| arr.as_array().cloned())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|item| serde_json::from_value::<McpResourceInfo>(item).ok())
            .collect();

        let resource_templates = tmpl_res
            .ok()
            .and_then(|v| v.get("resourceTemplates").cloned())
            .and_then(|arr| arr.as_array().cloned())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|item| serde_json::from_value::<McpResourceTemplateInfo>(item).ok())
            .collect();

        let prompts = prompts_res
            .ok()
            .and_then(|v| v.get("prompts").cloned())
            .and_then(|arr| arr.as_array().cloned())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|item| serde_json::from_value::<McpPromptInfo>(item).ok())
            .collect();

        Ok(DiscoveryBundle {
            protocol_version: negotiated_proto,
            tools,
            resources,
            resource_templates,
            prompts,
        })
    }

    pub async fn call_tool(
        &self,
        tool_name: &str,
        arguments: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        let params = serde_json::json!({
            "name": tool_name,
            "arguments": if arguments.is_null() { serde_json::json!({}) } else { arguments },
        });
        self.transport
            .request("tools/call", Some(params), self.timeout_secs.max(60))
            .await
    }

    pub async fn read_resource(&self, uri: &str) -> Result<serde_json::Value, String> {
        self.transport
            .request("resources/read", Some(serde_json::json!({ "uri": uri })), self.timeout_secs)
            .await
    }

    pub async fn get_prompt(
        &self,
        name: &str,
        arguments: serde_json::Value,
    ) -> Result<serde_json::Value, String> {
        self.transport
            .request(
                "prompts/get",
                Some(serde_json::json!({ "name": name, "arguments": arguments })),
                self.timeout_secs,
            )
            .await
    }

    pub async fn ping(&self) -> Result<(), String> {
        let _ = self.transport.request("ping", None, 5).await?;
        Ok(())
    }

    pub fn is_alive(&self) -> bool {
        self.transport.is_alive()
    }

    pub fn recent_logs(&self) -> Vec<String> {
        self.transport.recent_logs()
    }

    pub async fn shutdown(&self) {
        self.transport.shutdown().await;
    }
}
