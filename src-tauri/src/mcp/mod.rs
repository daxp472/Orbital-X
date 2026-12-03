pub mod client;
pub mod config;
pub mod manager;
pub mod transport_http;
pub mod transport_stdio;
pub mod types;

pub use manager::McpManager;
pub use types::{
    format_mcp_tool_name, parse_mcp_tool_name, sanitize_mcp_segment, McpConfigFile,
    McpImportResult, McpServerConfig, McpServerSnapshot, McpServerStatus, McpTransportKind,
};

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::config::parse_mcp_config_json;
    use crate::mcp::transport_http::{parse_sse_json_rpc_response, resolve_sse_endpoint};
    use crate::mcp::types::JsonRpcRequest;

    #[test]
    fn test_mcp_tool_namespacing_and_parsing() {
        let ns = format_mcp_tool_name("github-mcp", "create.pull-request");
        assert_eq!(ns, "mcp__github_mcp__create_pull_request");
        let (srv, tool) = parse_mcp_tool_name(&ns).expect("valid mcp__ name");
        assert_eq!(srv, "github_mcp");
        assert_eq!(tool, "create_pull_request");
        assert!(parse_mcp_tool_name("read_file").is_none());
    }

    #[test]
    fn test_parse_cursor_claude_and_vscode_mcp_configs() {
        let cursor_json = r#"{
            "mcpServers": {
                "filesystem": {
                    "command": "npx",
                    "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
                    "env": { "DEBUG": "1" },
                    "autoApprove": ["read_file"]
                }
            }
        }"#;
        let parsed = parse_mcp_config_json(cursor_json).unwrap();
        assert_eq!(parsed.mcp_servers.len(), 1);
        let fs = parsed.mcp_servers.get("filesystem").unwrap();
        assert_eq!(fs.command.as_deref(), Some("npx"));
        assert_eq!(fs.resolved_transport(), McpTransportKind::Stdio);
        assert_eq!(fs.auto_approve, vec!["read_file"]);

        let vscode_json = r#"{
            "mcp": {
                "servers": {
                    "remote-docs": {
                        "url": "https://mcp.example.com/mcp",
                        "headers": { "Authorization": "Bearer test" }
                    }
                }
            }
        }"#;
        let parsed_vs = parse_mcp_config_json(vscode_json).unwrap();
        let remote = parsed_vs.mcp_servers.get("remote-docs").unwrap();
        assert_eq!(remote.resolved_transport(), McpTransportKind::StreamableHttp);
    }

    #[test]
    fn test_json_rpc_framing_and_sse_parsing() {
        let req = JsonRpcRequest::new(7, "tools/list", Some(serde_json::json!({})));
        let serialized = serde_json::to_string(&req).unwrap();
        assert!(serialized.contains("\"jsonrpc\":\"2.0\""));
        assert!(serialized.contains("\"id\":7"));
        assert!(serialized.contains("\"method\":\"tools/list\""));

        let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":7,\"result\":{\"tools\":[]}}\n\n";
        let rpc = parse_sse_json_rpc_response(sse, "7").unwrap();
        assert_eq!(rpc.id.unwrap(), serde_json::json!(7));

        assert_eq!(
            resolve_sse_endpoint("https://api.example.com/sse", "/messages?sessionId=abc"),
            "https://api.example.com/messages?sessionId=abc"
        );
    }
}
