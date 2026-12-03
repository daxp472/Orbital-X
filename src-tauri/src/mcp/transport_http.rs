use super::types::{
    JsonRpcNotification, JsonRpcRequest, JsonRpcResponse, McpServerConfig, McpTransportKind,
    PROTOCOL_VERSION_LATEST,
};
use futures_util::StreamExt;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{oneshot, RwLock};

const MAX_HTTP_LOGS: usize = 200;

pub struct HttpTransport {
    server_name: String,
    base_url: String,
    headers: HashMap<String, String>,
    client: reqwest::Client,
    session_id: RwLock<Option<String>>,
    protocol_version: RwLock<String>,
    sse_post_endpoint: RwLock<Option<String>>,
    mode: RwLock<McpTransportKind>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<JsonRpcResponse>>>>,
    logs: Arc<Mutex<VecDeque<String>>>,
    next_id: AtomicU64,
    alive: Arc<AtomicBool>,
}

impl HttpTransport {
    pub async fn connect(server_name: &str, config: &McpServerConfig) -> Result<Arc<Self>, String> {
        let url = config
            .url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| format!("MCP server '{}' is missing 'url' for HTTP/SSE transport", server_name))?
            .to_string();

        let initial_mode = config.resolved_transport();
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(config.timeout_secs.unwrap_or(60)))
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

        let transport = Arc::new(Self {
            server_name: server_name.to_string(),
            base_url: url,
            headers: config.headers.clone(),
            client,
            session_id: RwLock::new(None),
            protocol_version: RwLock::new(PROTOCOL_VERSION_LATEST.to_string()),
            sse_post_endpoint: RwLock::new(None),
            mode: RwLock::new(initial_mode),
            pending: Arc::new(Mutex::new(HashMap::new())),
            logs: Arc::new(Mutex::new(VecDeque::with_capacity(MAX_HTTP_LOGS))),
            next_id: AtomicU64::new(1),
            alive: Arc::new(AtomicBool::new(true)),
        });

        if initial_mode == McpTransportKind::Sse {
            transport.start_legacy_sse_listener().await?;
        }

        Ok(transport)
    }

    fn push_log(&self, msg: String) {
        if let Ok(mut l) = self.logs.lock() {
            if l.len() >= MAX_HTTP_LOGS {
                l.pop_front();
            }
            l.push_back(msg);
        }
    }

    pub fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }

    pub fn recent_logs(&self) -> Vec<String> {
        self.logs
            .lock()
            .map(|l| l.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub async fn set_protocol_version(&self, ver: &str) {
        let mut g = self.protocol_version.write().await;
        *g = ver.to_string();
    }

    /// Opens the legacy `GET /sse` stream, captures `event: endpoint`, and dispatches
    /// `event: message` JSON-RPC responses to waiting `oneshot` channels.
    async fn start_legacy_sse_listener(&self) -> Result<(), String> {
        let mut req = self
            .client
            .get(&self.base_url)
            .header("Accept", "text/event-stream");
        for (k, v) in &self.headers {
            req = req.header(k.as_str(), v.as_str());
        }

        let resp = req
            .send()
            .await
            .map_err(|e| format!("SSE connect failed for '{}': {}", self.server_name, e))?;

        if !resp.status().is_success() {
            return Err(format!(
                "SSE endpoint returned HTTP {} for '{}'",
                resp.status(),
                self.server_name
            ));
        }

        let (ep_tx, ep_rx) = oneshot::channel::<String>();
        let ep_tx_opt = Arc::new(Mutex::new(Some(ep_tx)));
        let base_url = self.base_url.clone();
        let pending = self.pending.clone();
        let alive = self.alive.clone();
        let logs = self.logs.clone();

        tokio::spawn(async move {
            let mut stream = resp.bytes_stream();
            let mut buf = String::new();
            let mut cur_event = String::new();
            let mut cur_data = Vec::<String>::new();

            while let Some(chunk_res) = stream.next().await {
                let Ok(bytes) = chunk_res else { break };
                buf.push_str(&String::from_utf8_lossy(&bytes));
                while let Some(nl) = buf.find('\n') {
                    let line = buf[..nl].trim_end_matches('\r').to_string();
                    buf.drain(..=nl);
                    if line.is_empty() {
                        let data_joined = cur_data.join("\n");
                        let ev_name = if cur_event.is_empty() {
                            "message".to_string()
                        } else {
                            cur_event.clone()
                        };
                        cur_event.clear();
                        cur_data.clear();

                        if ev_name == "endpoint" && !data_joined.is_empty() {
                            let resolved = resolve_sse_endpoint(&base_url, data_joined.trim());
                            if let Ok(mut slot) = ep_tx_opt.lock() {
                                if let Some(tx) = slot.take() {
                                    let _ = tx.send(resolved);
                                }
                            }
                        } else if !data_joined.is_empty() {
                            if let Ok(rpc) = serde_json::from_str::<JsonRpcResponse>(&data_joined) {
                                if let Some(id_val) = &rpc.id {
                                    let key = id_val.to_string();
                                    if let Ok(mut map) = pending.lock() {
                                        if let Some(tx) = map.remove(&key) {
                                            let _ = tx.send(rpc);
                                        }
                                    }
                                }
                            }
                        }
                    } else if let Some(rest) = line.strip_prefix("event:") {
                        cur_event = rest.trim().to_string();
                    } else if let Some(rest) = line.strip_prefix("data:") {
                        cur_data.push(rest.trim_start().to_string());
                    }
                }
            }
            alive.store(false, Ordering::SeqCst);
            if let Ok(mut l) = logs.lock() {
                l.push_back("[sse] stream closed".to_string());
            }
        });

        let endpoint = tokio::time::timeout(std::time::Duration::from_secs(10), ep_rx)
            .await
            .map_err(|_| format!("Timed out waiting for SSE 'endpoint' event from '{}'", self.server_name))?
            .map_err(|_| format!("SSE stream closed before providing endpoint for '{}'", self.server_name))?;

        self.push_log(format!("[sse] endpoint={}", endpoint));
        let mut g = self.sse_post_endpoint.write().await;
        *g = Some(endpoint);
        let mut m = self.mode.write().await;
        *m = McpTransportKind::Sse;
        Ok(())
    }

    pub async fn request(
        &self,
        method: &str,
        params: Option<serde_json::Value>,
        timeout_secs: u64,
    ) -> Result<serde_json::Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let req_body = JsonRpcRequest::new(id, method, params);
        let key = req_body.id.to_string();
        let current_mode = *self.mode.read().await;

        if current_mode == McpTransportKind::Sse {
            let post_url = self
                .sse_post_endpoint
                .read()
                .await
                .clone()
                .ok_or_else(|| format!("No SSE post endpoint for '{}'", self.server_name))?;
            let (tx, rx) = oneshot::channel();
            {
                let mut map = self.pending.lock().map_err(|e| e.to_string())?;
                map.insert(key.clone(), tx);
            }
            let mut post = self.client.post(&post_url).json(&req_body);
            for (k, v) in &self.headers {
                post = post.header(k.as_str(), v.as_str());
            }
            let post_resp = post.send().await.map_err(|e| e.to_string())?;
            if !post_resp.status().is_success() {
                if let Ok(mut map) = self.pending.lock() {
                    map.remove(&key);
                }
                return Err(format!("SSE POST failed with HTTP {}", post_resp.status()));
            }
            let rpc = tokio::time::timeout(std::time::Duration::from_secs(timeout_secs), rx)
                .await
                .map_err(|_| format!("MCP SSE request '{}' timed out", method))?
                .map_err(|_| "SSE channel closed".to_string())?;
            if let Some(err) = rpc.error {
                return Err(format!("MCP error {} ({}): {}", err.code, method, err.message));
            }
            return Ok(rpc.result.unwrap_or(serde_json::Value::Null));
        }

        // Modern Streamable HTTP POST
        let proto = self.protocol_version.read().await.clone();
        let sess = self.session_id.read().await.clone();
        let mut post = self
            .client
            .post(&self.base_url)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .header("MCP-Protocol-Version", proto);
        if let Some(sid) = sess {
            post = post.header("Mcp-Session-Id", sid);
        }
        for (k, v) in &self.headers {
            post = post.header(k.as_str(), v.as_str());
        }

        let resp = post
            .json(&req_body)
            .send()
            .await
            .map_err(|e| format!("HTTP MCP request '{}' failed: {}", method, e))?;

        // Automatic fallback to Legacy HTTP+SSE if Streamable HTTP POST is rejected on initialize
        if method == "initialize"
            && (resp.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED
                || resp.status() == reqwest::StatusCode::NOT_FOUND)
        {
            self.push_log(format!("[http] {} on POST; falling back to legacy SSE", resp.status()));
            self.start_legacy_sse_listener().await?;
            return Box::pin(self.request(method, req_body.params, timeout_secs)).await;
        }

        if let Some(new_sid) = resp.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()) {
            let mut g = self.session_id.write().await;
            *g = Some(new_sid.to_string());
        }

        if !resp.status().is_success() {
            let status = resp.status();
            let text = resp.text().await.unwrap_or_default();
            return Err(format!("HTTP {} from '{}': {}", status, self.server_name, text));
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("application/json")
            .to_ascii_lowercase();

        if content_type.contains("text/event-stream") {
            let body = resp.text().await.map_err(|e| e.to_string())?;
            let rpc = parse_sse_json_rpc_response(&body, &key)?;
            if let Some(err) = rpc.error {
                return Err(format!("MCP error {} ({}): {}", err.code, method, err.message));
            }
            return Ok(rpc.result.unwrap_or(serde_json::Value::Null));
        }

        let rpc: JsonRpcResponse = resp
            .json()
            .await
            .map_err(|e| format!("Invalid JSON-RPC response from '{}': {}", self.server_name, e))?;
        if let Some(err) = rpc.error {
            return Err(format!("MCP error {} ({}): {}", err.code, method, err.message));
        }
        Ok(rpc.result.unwrap_or(serde_json::Value::Null))
    }

    pub async fn notify(&self, method: &str, params: Option<serde_json::Value>) -> Result<(), String> {
        let notif = JsonRpcNotification::new(method, params);
        let current_mode = *self.mode.read().await;
        let url = if current_mode == McpTransportKind::Sse {
            self.sse_post_endpoint
                .read()
                .await
                .clone()
                .unwrap_or_else(|| self.base_url.clone())
        } else {
            self.base_url.clone()
        };

        let proto = self.protocol_version.read().await.clone();
        let sess = self.session_id.read().await.clone();
        let mut post = self
            .client
            .post(&url)
            .header("Accept", "application/json, text/event-stream")
            .header("Content-Type", "application/json")
            .header("MCP-Protocol-Version", proto);
        if let Some(sid) = sess {
            post = post.header("Mcp-Session-Id", sid);
        }
        for (k, v) in &self.headers {
            post = post.header(k.as_str(), v.as_str());
        }
        let _ = post.json(&notif).send().await;
        Ok(())
    }

    pub async fn shutdown(&self) {
        self.alive.store(false, Ordering::SeqCst);
    }
}

pub fn resolve_sse_endpoint(base_url: &str, raw_endpoint: &str) -> String {
    if raw_endpoint.starts_with("http://") || raw_endpoint.starts_with("https://") {
        return raw_endpoint.to_string();
    }
    if let Ok(base) = reqwest::Url::parse(base_url) {
        if let Ok(joined) = base.join(raw_endpoint) {
            return joined.to_string();
        }
    }
    format!("{}/{}", base_url.trim_end_matches('/'), raw_endpoint.trim_start_matches('/'))
}

pub fn parse_sse_json_rpc_response(sse_body: &str, expected_id: &str) -> Result<JsonRpcResponse, String> {
    let mut last_valid: Option<JsonRpcResponse> = None;
    for line in sse_body.lines() {
        let trimmed = line.trim();
        if let Some(data) = trimmed.strip_prefix("data:") {
            let payload = data.trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            if let Ok(rpc) = serde_json::from_str::<JsonRpcResponse>(payload) {
                if rpc.id.as_ref().map(|v| v.to_string()).as_deref() == Some(expected_id) {
                    return Ok(rpc);
                }
                last_valid = Some(rpc);
            }
        }
    }
    last_valid.ok_or_else(|| "No JSON-RPC response found in SSE stream".to_string())
}
