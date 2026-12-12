#![allow(unused_imports)]
use crate::{
    boilerplate, diagnostics, extensions, isolation, memory, persona, portable, providers,
    semantic_graph, skills, telemetry, terminal, tools, usage, vfs, workspace, AppState,
};
use crate::memory::MemoryService;
use crate::policy::{AgentMode, PolicyDecision, PolicyEngine};
use crate::providers::{
    stream_ollama_turn, ChatMessage, ConnectionTestResult, DispatchOptions, ProviderResponse,
    ProviderService,
};
use crate::terminal::{
    CommandResult, InteractiveSessionInfo, TerminalService,
};
use crate::usage::{TokenUsageRecord, TokenUsageStats, UsageService};
use crate::workspace::{FileDiff, FileReadResult, FileTreeNode, WorkspaceMeta};
use std::path::{Path, PathBuf};
use tauri::ipc::Channel;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio_util::sync::CancellationToken;

fn cancelled_response() -> ProviderResponse {
    ProviderResponse {
        content: String::new(),
        tool_calls: vec![],
        finish_reason: Some("cancelled".into()),
        usage: None,
        metrics: None,
        cancelled: true,
    }
}

#[tauri::command]
pub async fn graph_get_callers(
    target: String,
    state: State<'_, AppState>,
) -> Result<Vec<semantic_graph::SymbolSummary>, String> {
    let engine_opt = {
        let guard = state.semantic_graph.read().ok();
        guard.and_then(|g| g.as_ref().cloned())
    };
    if let Some(engine) = engine_opt {
        return Ok(engine.query_callers(&target));
    }
    let host_ws = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
    };
    let root = host_ws.ok_or_else(|| "No workspace root is currently active".to_string())?;
    let engine = semantic_graph::SemanticGraphEngine::new(root);
    Ok(engine.query_callers(&target))
}

#[tauri::command]
pub async fn graph_get_callees(
    source: String,
    state: State<'_, AppState>,
) -> Result<Vec<semantic_graph::SymbolSummary>, String> {
    let engine_opt = {
        let guard = state.semantic_graph.read().ok();
        guard.and_then(|g| g.as_ref().cloned())
    };
    if let Some(engine) = engine_opt {
        return Ok(engine.query_callees(&source));
    }
    let host_ws = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
    };
    let root = host_ws.ok_or_else(|| "No workspace root is currently active".to_string())?;
    let engine = semantic_graph::SemanticGraphEngine::new(root);
    Ok(engine.query_callees(&source))
}

#[tauri::command]
pub async fn graph_get_dependencies(
    symbol: String,
    max_depth: Option<usize>,
    state: State<'_, AppState>,
) -> Result<Vec<semantic_graph::SymbolSummary>, String> {
    let engine_opt = {
        let guard = state.semantic_graph.read().ok();
        guard.and_then(|g| g.as_ref().cloned())
    };
    if let Some(engine) = engine_opt {
        return Ok(engine.query_dependencies(&symbol, max_depth.unwrap_or(2)));
    }
    let host_ws = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
    };
    let root = host_ws.ok_or_else(|| "No workspace root is currently active".to_string())?;
    let engine = semantic_graph::SemanticGraphEngine::new(root);
    Ok(engine.query_dependencies(&symbol, max_depth.unwrap_or(2)))
}

#[tauri::command]
pub async fn graph_get_focused_context(
    symbol: String,
    state: State<'_, AppState>,
) -> Result<Option<semantic_graph::FocusedContextSlice>, String> {
    let engine_opt = {
        let guard = state.semantic_graph.read().ok();
        guard.and_then(|g| g.as_ref().cloned())
    };
    if let Some(engine) = engine_opt {
        return Ok(engine.get_focused_context(&symbol));
    }
    let host_ws = {
        let ws = state.workspace.lock().map_err(|e| e.to_string())?;
        ws.get_root()
    };
    let root = host_ws.ok_or_else(|| "No workspace root is currently active".to_string())?;
    let engine = semantic_graph::SemanticGraphEngine::new(root);
    Ok(engine.get_focused_context(&symbol))
}

#[tauri::command]
pub async fn graph_get_stats(
    state: State<'_, AppState>,
) -> Result<semantic_graph::GraphStats, String> {
    let engine_opt = {
        let guard = state.semantic_graph.read().ok();
        guard.and_then(|g| g.as_ref().cloned())
    };

    if let Some(engine) = engine_opt {
        return Ok(engine.get_stats());
    }

    Ok(semantic_graph::GraphStats {
        total_symbols: 0,
        total_edges: 0,
        total_files: 0,
        is_indexing: false,
    })
}


#[tauri::command]
pub async fn complete_code(
    provider: Option<String>,
    api_key: Option<String>,
    model: Option<String>,
    base_url: Option<String>,
    prefix: String,
    suffix: String,
    language: String,
) -> Result<serde_json::Value, String> {
    let prov = provider.unwrap_or_else(|| "ollama".into());
    let key = api_key.unwrap_or_default();
    let mdl = model.unwrap_or_else(|| "llama3".into());
    let completion = ProviderService::complete_code(&prov, &key, &mdl, base_url, &prefix, &suffix, &language).await?;
    Ok(serde_json::json!({ "completion": completion }))
}

/// Dual-model speculative ghost-text completion with background verification.
#[tauri::command]
pub async fn speculative_complete_code(
    app: AppHandle,
    draft_model: String,
    verifier_model: String,
    base_url: Option<String>,
    prefix: String,
    suffix: String,
    language: String,
    request_id: String,
) -> Result<serde_json::Value, String> {
    ProviderService::speculative_complete_code(
        &app,
        &draft_model,
        &verifier_model,
        base_url,
        &prefix,
        &suffix,
        &language,
        &request_id,
    ).await
}

/// Inspects installed models and auto-picks the fastest small coding or general draft model.
#[tauri::command]
pub fn auto_detect_draft_model(available_models: Vec<String>) -> Option<String> {
    ProviderService::find_optimal_draft_model(&available_models)
}

/// Native Zero-Allocation hardware monitoring (CPU, RAM, VRAM & TPS).
#[tauri::command]
pub async fn get_live_telemetry(ollama_url: Option<String>) -> Result<telemetry::HardwareTelemetry, String> {
    Ok(telemetry::sample_hardware_telemetry(ollama_url).await)
}

/// Feed streaming tokens to the zero-allocation TPS estimator.
#[tauri::command]
pub fn record_tokens_speed(count: usize) -> Result<(), String> {
    telemetry::record_tokens_generated(count);
    Ok(())
}

/// Time-Travel Agent Journal: marks turn initiation.

#[tauri::command]
pub async fn test_provider_connection(
    provider: String,
    api_key: String,
    model: String,
    base_url: Option<String>,
) -> Result<ConnectionTestResult, String> {
    Ok(ProviderService::test_connection(&provider, &api_key, &model, base_url).await)
}


#[tauri::command]
pub async fn agent_dispatch_turn(
    provider: String,
    api_key: String,
    model: String,
    base_url: Option<String>,
    messages: Vec<ChatMessage>,
    options: Option<DispatchOptions>,
    turn_id: Option<String>,
    // NOTE: Tauri's Channel cannot be Option — the frontend must always pass
    // a channel (non-Ollama providers simply never emit events on it).
    on_event: Channel<serde_json::Value>,
    state: State<'_, AppState>,
) -> Result<ProviderResponse, String> {
    let options = options.unwrap_or_default();
    let tool_schemas = state.tool_registry.list_schemas_filtered(
        &provider,
        &model,
        options.allowed_tools.as_deref(),
    );

    // Register a cancellation token for this turn so the Stop button can
    // abort the in-flight request (for Ollama this also stops generation
    // server-side by closing the stream, freeing the model immediately).
    let cancel = CancellationToken::new();
    if let Some(id) = &turn_id {
        if let Ok(mut ops) = state.active_ops.lock() {
            ops.insert(id.clone(), cancel.clone());
        }
    }

    let emit = |value: serde_json::Value| {
        if value.get("type").and_then(|t| t.as_str()) == Some("token") {
            telemetry::record_tokens_generated(1);
        }
        let _ = on_event.send(value);
    };

    let result = if provider.eq_ignore_ascii_case("ollama") {
        let url = base_url
            .clone()
            .unwrap_or_else(|| "http://localhost:11434".into());
        stream_ollama_turn(&url, &model, messages.clone(), tool_schemas.clone(), &options, cancel.clone(), emit).await
    } else {
        let fut = ProviderService::dispatch_turn(
            &provider,
            &api_key,
            &model,
            base_url.clone(),
            messages.clone(),
            tool_schemas.clone(),
            &options,
        );
        tokio::select! {
            biased;
            _ = cancel.cancelled() => Ok(cancelled_response()),
            res = fut => res,
        }
    };

    if let Some(id) = &turn_id {
        if let Ok(mut ops) = state.active_ops.lock() {
            ops.remove(id);
        }
    }

    let res = result?;

    if let Some(u) = &res.usage {
        let record = TokenUsageRecord {
            id: uuid::Uuid::new_v4().to_string(),
            timestamp: chrono::Utc::now().to_rfc3339(),
            provider: provider.clone(),
            model: model.clone(),
            prompt_tokens: u.prompt_tokens,
            completion_tokens: u.completion_tokens,
            total_tokens: u.total_tokens,
            is_estimated: u.is_estimated,
            category: "agent_turn".into(),
            status: if res.cancelled { "cancelled".into() } else { "completed".into() },
        };
        let _ = UsageService::record_usage(record);
    }

    Ok(res)
}

/// Aborts a running agent turn (or model pull) by id. Returns true if an
/// operation was found and signalled.
#[tauri::command]
pub fn cancel_agent_operation(op_id: String, state: State<'_, AppState>) -> Result<bool, String> {
    let mut ops = state.active_ops.lock().map_err(|e| e.to_string())?;
    if let Some(token) = ops.remove(&op_id) {
        token.cancel();
        Ok(true)
    } else {
        Ok(false)
    }
}


#[tauri::command]
pub fn record_token_usage(record: TokenUsageRecord) -> Result<(), String> {
    UsageService::record_usage(record)
}

#[tauri::command]
pub fn get_token_usage_stats() -> Result<TokenUsageStats, String> {
    Ok(UsageService::get_stats())
}

#[tauri::command]
pub fn clear_token_usage() -> Result<(), String> {
    UsageService::clear_usage()
}


#[tauri::command]
pub fn save_memory_entry(
    category: String,
    title: String,
    content: String,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let root = ws.get_root().ok_or("No workspace open")?;
    let mem = MemoryService::save_memory(&root, &category, &title, &content)?;
    Ok(serde_json::to_value(mem).unwrap_or_default())
}

#[tauri::command]
pub fn get_information_directory(
    query: Option<String>,
    category: Option<String>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let root = ws.get_root().ok_or("No workspace open")?;
    let q = query.unwrap_or_default();
    let cat = category.as_deref();
    let res = MemoryService::query_information_directory(&root, &q, cat);
    Ok(res)
}

#[tauri::command]
pub fn list_memories(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    match ws.get_root() {
        Some(root) => {
            let mems = MemoryService::load_memories(&root);
            Ok(serde_json::json!(mems))
        }
        None => Ok(serde_json::json!([])),
    }
}


#[tauri::command]
pub fn set_memory_importance(id: String, importance: u32, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let root = ws.get_root().ok_or("No workspace open")?;
    let clamped = importance.clamp(1, 5);
    let mut memories = MemoryService::load_memories(&root);
    let mut updated = false;
    for m in memories.iter_mut() {
        if m.id == id {
            m.importance = clamped;
            updated = true;
        }
    }
    if !updated {
        return Ok(serde_json::json!({ "success": false, "error": "Memory entry not found" }));
    }
    let file = root.join(".orbital").join("memory.json");
    let serialized = serde_json::to_string_pretty(&memories).map_err(|e| e.to_string())?;
    std::fs::write(file, serialized).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "success": true, "id": id, "importance": clamped }))
}


#[tauri::command]
pub fn delete_memory(id: String, state: State<'_, AppState>) -> Result<bool, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let root = ws.get_root().ok_or("No workspace open")?;
    MemoryService::delete_memory(&root, &id)
}

#[tauri::command]
pub fn clear_all_project_memory(state: State<'_, AppState>) -> Result<usize, String> {
    let ws = state.workspace.lock().map_err(|e| e.to_string())?;
    let root = ws.get_root().ok_or("No workspace open")?;
    MemoryService::clear_all_memories(&root)
}


#[tauri::command]
pub async fn get_ollama_models(endpoint: Option<String>) -> Result<Vec<String>, String> {
    let base = ollama_base(endpoint);
    let tags_endpoint = format!("{}/api/tags", base);

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|e| e.to_string())?;

    // Attempt primary URL, with fallback to 127.0.0.1 if custom failed
    let resp = match client.get(&tags_endpoint).send().await {
        Ok(r) if r.status().is_success() => r,
        _ => {
            let fallback_endpoint = "http://127.0.0.1:11434/api/tags";
            client.get(fallback_endpoint).send().await.map_err(|e| format!("Could not reach Ollama at {} or {}: {}", tags_endpoint, fallback_endpoint, e))?
        }
    };

    if !resp.status().is_success() {
        return Err(format!("HTTP error {}", resp.status()));
    }

    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let mut models = Vec::new();

    if let Some(arr) = json.get("models").and_then(|m| m.as_array()) {
        for m in arr {
            if let Some(name) = m.get("name").and_then(|n| n.as_str()) {
                models.push(name.to_string());
            } else if let Some(model) = m.get("model").and_then(|n| n.as_str()) {
                models.push(model.to_string());
            } else if let Some(s) = m.as_str() {
                models.push(s.to_string());
            }
        }
    } else if let Some(arr) = json.as_array() {
        for m in arr {
            if let Some(name) = m.get("name").and_then(|n| n.as_str()) {
                models.push(name.to_string());
            } else if let Some(s) = m.as_str() {
                models.push(s.to_string());
            }
        }
    }

    Ok(models)
}


fn chat_sessions_dir() -> PathBuf {
    let sessions_dir = crate::commands::system::orbital_core_dir().join("sessions");
    let _ = std::fs::create_dir_all(&sessions_dir);
    sessions_dir
}

fn chat_sessions_index_path() -> PathBuf {
    chat_sessions_dir().join("sessions_index.json")
}

fn sanitize_session_filename(id: &str) -> String {
    let clean: String = id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    if clean.is_empty() { "session".to_string() } else { clean }
}

fn chat_sessions_path_for_root(root: Option<&Path>) -> PathBuf {
    let sessions_dir = chat_sessions_dir();
    if let Some(r) = root {
        // Deterministic workspace-scoped filename inside C:\OrbitalX\sessions\
        let norm = r.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
        let mut hash: u64 = 0xcbf29ce484222325;
        for b in norm.as_bytes() {
            hash ^= *b as u64;
            hash = hash.wrapping_mul(0x100000001b3);
        }
        sessions_dir.join(format!("ws_{:016x}.json", hash))
    } else {
        sessions_dir.join("_default.json")
    }
}

fn normalize_ws_str(s: &str) -> String {
    s.trim().replace('\\', "/").trim_end_matches('/').to_ascii_lowercase()
}

#[tauri::command]
pub fn load_chat_sessions(
    workspace_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let root = if let Some(ref wp) = workspace_path {
        if !wp.trim().is_empty() {
            Some(PathBuf::from(wp.trim()))
        } else {
            state.workspace.lock().ok().and_then(|ws| ws.get_root())
        }
    } else {
        state.workspace.lock().ok().and_then(|ws| ws.get_root())
    };

    // 1. Primary: Unified master index in C:\OrbitalX\sessions\sessions_index.json
    let index_path = chat_sessions_index_path();
    if let Ok(bytes) = std::fs::read(&index_path) {
        if let Ok(serde_json::Value::Array(all_sessions)) = serde_json::from_slice::<serde_json::Value>(&bytes) {
            if !all_sessions.is_empty() {
                if let Some(ref r) = root {
                    let target_ws = normalize_ws_str(&r.to_string_lossy());
                    let matching: Vec<serde_json::Value> = all_sessions
                        .iter()
                        .filter(|s| {
                            let ws = s.get("workspacePath").and_then(|v| v.as_str()).unwrap_or("");
                            ws.is_empty() || normalize_ws_str(ws) == target_ws
                        })
                        .cloned()
                        .collect();
                    if !matching.is_empty() {
                        return Ok(serde_json::Value::Array(matching));
                    }
                } else {
                    return Ok(serde_json::Value::Array(all_sessions));
                }
            }
        }
    }

    // 2. Fallback: workspace-scoped file ws_<hash>.json or _default.json
    let path = chat_sessions_path_for_root(root.as_deref());
    match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        Err(_) => {
            // Seamless migration fallback: check legacy <workspace>/.orbital/chat_sessions.json
            if let Some(r) = root.as_deref() {
                let legacy = r.join(".orbital").join("chat_sessions.json");
                if let Ok(bytes) = std::fs::read(&legacy) {
                    if let Ok(val) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                        let _ = portable::safe_atomic_write(&path, &bytes);
                        return Ok(val);
                    }
                }
            }
            Ok(serde_json::Value::Null)
        }
    }
}

#[tauri::command]
pub fn save_chat_sessions(
    sessions: serde_json::Value,
    workspace_path: Option<String>,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let root = if let Some(ref wp) = workspace_path {
        if !wp.trim().is_empty() {
            Some(PathBuf::from(wp.trim()))
        } else {
            state.workspace.lock().ok().and_then(|ws| ws.get_root())
        }
    } else {
        state.workspace.lock().ok().and_then(|ws| ws.get_root())
    };

    let ws_tag = root
        .as_ref()
        .map(|r| r.to_string_lossy().to_string())
        .unwrap_or_default();

    let incoming_arr = sessions.as_array().cloned().unwrap_or_default();

    // 1. Write per-session atomic files in C:\OrbitalX\sessions\<session_id>.json
    let sessions_dir = chat_sessions_dir();
    let mut normalized_incoming = Vec::with_capacity(incoming_arr.len());
    for mut sess in incoming_arr {
        if let Some(obj) = sess.as_object_mut() {
            let existing_ws = obj.get("workspacePath").and_then(|v| v.as_str()).unwrap_or("").trim();
            if existing_ws.is_empty() && !ws_tag.is_empty() {
                obj.insert("workspacePath".to_string(), serde_json::Value::String(ws_tag.clone()));
            }
            if let Some(id) = obj.get("id").and_then(|v| v.as_str()) {
                let sess_file = sessions_dir.join(format!("{}.json", sanitize_session_filename(id)));
                if let Ok(bytes) = serde_json::to_vec_pretty(&serde_json::Value::Object(obj.clone())) {
                    let _ = portable::safe_atomic_write(&sess_file, &bytes);
                }
            }
        }
        normalized_incoming.push(sess);
    }

    // 2. Merge into unified master index C:\OrbitalX\sessions\sessions_index.json
    let index_path = chat_sessions_index_path();
    let mut merged: Vec<serde_json::Value> = std::fs::read(&index_path)
        .ok()
        .and_then(|b| serde_json::from_slice::<Vec<serde_json::Value>>(&b).ok())
        .unwrap_or_default();

    let incoming_ids: std::collections::HashSet<String> = normalized_incoming
        .iter()
        .filter_map(|s| s.get("id").and_then(|v| v.as_str()).map(|x| x.to_string()))
        .collect();
    let target_ws_norm = normalize_ws_str(&ws_tag);

    // Keep sessions from other workspaces or not in incoming_ids (if from another workspace)
    merged.retain(|s| {
        let sid = s.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if incoming_ids.contains(sid) {
            return false;
        }
        let s_ws = s.get("workspacePath").and_then(|v| v.as_str()).unwrap_or("");
        if target_ws_norm.is_empty() {
            !s_ws.is_empty()
        } else {
            normalize_ws_str(s_ws) != target_ws_norm
        }
    });
    for sess in &normalized_incoming {
        merged.push(sess.clone());
    }
    if merged.len() > 120 {
        merged.truncate(120);
    }
    if let Ok(index_bytes) = serde_json::to_vec_pretty(&merged) {
        portable::safe_atomic_write(&index_path, &index_bytes)
            .map_err(|e| format!("Failed to write sessions_index.json: {}", e))?;
    }

    // 3. Also write workspace-scoped file for backwards compatibility
    let path = chat_sessions_path_for_root(root.as_deref());
    let serialized = serde_json::to_string_pretty(&normalized_incoming).map_err(|e| e.to_string())?;
    portable::safe_atomic_write(&path, serialized.as_bytes())
        .map_err(|e| format!("Failed to safely write chat sessions: {}", e))?;
    Ok(())
}

// ============================================================================
// Ollama model lifecycle management (pull / delete / inspect / running)
// ============================================================================

fn ollama_base(endpoint: Option<String>) -> String {
    let raw = endpoint.unwrap_or_default();
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "http://127.0.0.1:11434".into();
    }
    let with_scheme = if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
        format!("http://{}", trimmed)
    } else {
        trimmed.to_string()
    };
    // On Windows, 'localhost' often resolves to IPv6 ::1 where Ollama does not listen, causing 40s TCP timeouts
    let normalized = with_scheme.replace("localhost", "127.0.0.1");
    normalized.trim_end_matches('/').to_string()
}

/// Streams `ollama pull` progress over the channel: NDJSON lines from
/// /api/pull carry {"status", "digest", "total", "completed"}. No fixed total
/// timeout — large downloads legitimately take a long time — but each read is
/// bounded, and the pull is cancellable through the shared token registry
/// (which aborts the HTTP stream and stops the download).
#[tauri::command]
pub async fn ollama_pull_model(
    name: String,
    endpoint: Option<String>,
    pull_id: String,
    on_event: Channel<serde_json::Value>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    use futures_util::StreamExt;

    let url = format!("{}/api/pull", ollama_base(endpoint).trim_end_matches('/'));
    let cancel = CancellationToken::new();
    if let Ok(mut ops) = state.active_ops.lock() {
        ops.insert(pull_id.clone(), cancel.clone());
    }

    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| e.to_string())?;

    let payload = serde_json::json!({ "name": name, "stream": true });

    let send_status = |value: serde_json::Value| {
        let _ = on_event.send(value);
    };

    let result: Result<serde_json::Value, String> = async {
        let resp = client
            .post(&url)
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("Could not reach Ollama at {}: {}", url, e))?;

        if !resp.status().is_success() {
            let status_code = resp.status().as_u16();
            let err = resp.text().await.unwrap_or_default();
            return Err(format!("Ollama pull failed (HTTP {}): {}", status_code, err));
        }

        let mut stream = resp.bytes_stream();
        let mut buf = String::new();
        let mut last_status = String::new();

        loop {
            let chunk = tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    // Dropping the stream closes the connection and stops the download
                    send_status(serde_json::json!({"type": "cancelled"}));
                    return Ok(serde_json::json!({"success": false, "cancelled": true, "status": "Cancelled by user"}));
                }
                item = tokio::time::timeout(
                    std::time::Duration::from_secs(120),
                    stream.next(),
                ) => item.map_err(|_| "Pull stalled (no progress for 2 minutes)".to_string())?,
            };

            let Some(chunk) = chunk else { break };
            let chunk = chunk.map_err(|e| format!("Pull stream failed: {}", e))?;
            buf.push_str(&String::from_utf8_lossy(&chunk));

            while let Some(pos) = buf.find('\n') {
                let line: String = buf.drain(..=pos).collect();
                let line = line.trim();
                if line.is_empty() { continue; }
                let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else { continue };

                if let Some(err) = v.get("error").and_then(|e| e.as_str()) {
                    return Err(format!("Ollama pull error: {}", err));
                }

                let status = v.get("status").and_then(|s| s.as_str()).unwrap_or_default().to_string();
                if status != last_status && !status.is_empty() {
                    last_status = status.clone();
                }

                let total = v.get("total").and_then(|t| t.as_u64());
                let completed = v.get("completed").and_then(|c| c.as_u64());
                let percent = match (total, completed) {
                    (Some(t), Some(c)) if t > 0 => Some(((c as f64 / t as f64) * 1000.0).round() / 10.0),
                    _ => None,
                };

                send_status(serde_json::json!({
                    "type": "pull_status",
                    "status": status,
                    "digest": v.get("digest").and_then(|d| d.as_str()),
                    "total": total,
                    "completed": completed,
                    "percent": percent,
                }));

                if status == "success" {
                    return Ok(serde_json::json!({"success": true, "status": "success"}));
                }
            }
        }

        // Stream ended without an explicit success line — treat as failure
        Err("Pull stream ended before completion".into())
    }
    .await;

    if let Ok(mut ops) = state.active_ops.lock() {
        ops.remove(&pull_id);
    }
    result
}

/// Removes a downloaded model (DELETE /api/delete).
#[tauri::command]
pub async fn ollama_delete_model(name: String, endpoint: Option<String>) -> Result<serde_json::Value, String> {
    let url = format!("{}/api/delete", ollama_base(endpoint).trim_end_matches('/'));
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client
        .delete(&url)
        .json(&serde_json::json!({ "name": name }))
        .send()
        .await
        .map_err(|e| format!("Delete request failed: {}", e))?;

    if !resp.status().is_success() {
        let status_code = resp.status().as_u16();
        let err = resp.text().await.unwrap_or_default();
        return Ok(serde_json::json!({ "success": false, "error": format!("HTTP {}: {}", status_code, err) }));
    }
    Ok(serde_json::json!({ "success": true }))
}

/// Model facts from /api/show. Only fields the API actually supplies are
/// returned; anything absent stays null and the UI must not invent values.
#[tauri::command]
pub async fn ollama_model_info(name: String, endpoint: Option<String>) -> Result<serde_json::Value, String> {
    let url = format!("{}/api/show", ollama_base(endpoint).trim_end_matches('/'));
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client
        .post(&url)
        .json(&serde_json::json!({ "name": name }))
        .send()
        .await
        .map_err(|e| format!("Model info request failed: {}", e))?;

    if !resp.status().is_success() {
        let status_code = resp.status().as_u16();
        let err = resp.text().await.unwrap_or_default();
        return Err(format!("Model info unavailable (HTTP {}): {}", status_code, err));
    }

    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;

    // Context length: prefer model_info entries like "<family>.context_length",
    // then a "num_ctx N" line in the parameters string (Modelfile override)
    let mut context_length: Option<u64> = None;
    if let Some(info) = json.get("model_info").and_then(|m| m.as_object()) {
        for (k, v) in info {
            if k.ends_with(".context_length") {
                if let Some(n) = v.as_u64() {
                    context_length = Some(context_length.map_or(n, |prev: u64| prev.max(n)));
                }
            }
        }
    }
    if context_length.is_none() {
        if let Some(params) = json.get("parameters").and_then(|p| p.as_str()) {
            for line in params.lines() {
                let mut parts = line.split_whitespace();
                if parts.next() == Some("num_ctx") {
                    if let Some(n) = parts.next().and_then(|s| s.parse::<u64>().ok()) {
                        context_length = Some(n);
                    }
                }
            }
        }
    }

    let details = json.get("details").cloned().unwrap_or_default();
    let capabilities: Vec<String> = json
        .get("capabilities")
        .and_then(|c| c.as_array())
        .map(|arr| arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
        .unwrap_or_default();
    // null when the server doesn't report capabilities — the UI must show
    // "unknown", never invent support
    let supports_tools = if json.get("capabilities").is_some() {
        serde_json::json!(capabilities.iter().any(|c| c == "tools"))
    } else {
        serde_json::Value::Null
    };

    Ok(serde_json::json!({
        "name": name,
        "context_length": context_length,
        "parameter_size": details.get("parameter_size").and_then(|p| p.as_str()),
        "quantization": details.get("quantization_level").and_then(|q| q.as_str()),
        "family": details.get("family").and_then(|f| f.as_str()),
        "families": details.get("families").and_then(|f| f.as_array()).map(|arr| {
            arr.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect::<Vec<_>>()
        }),
        "capabilities": capabilities,
        "supports_tools": supports_tools,
        "modified_at": json.get("modified_at").and_then(|m| m.as_str()),
    }))
}

/// Models currently loaded in memory/VRAM (GET /api/ps).
#[tauri::command]
pub async fn ollama_running_models(endpoint: Option<String>) -> Result<serde_json::Value, String> {
    let base = ollama_base(endpoint);
    let url = format!("{}/api/ps", base);
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|e| e.to_string())?;

    let resp = match client.get(&url).send().await {
        Ok(r) if r.status().is_success() => r,
        _ => {
            let fallback_url = "http://127.0.0.1:11434/api/ps";
            client.get(fallback_url).send().await.map_err(|e| format!("Could not query Ollama running models: {}", e))?
        }
    };

    if !resp.status().is_success() {
        return Err(format!("HTTP error {}", resp.status()));
    }

    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let models: Vec<serde_json::Value> = json
        .get("models")
        .and_then(|m| m.as_array())
        .map(|arr| {
            arr.iter()
                .map(|m| {
                    let name = m.get("name").and_then(|n| n.as_str())
                        .or_else(|| m.get("model").and_then(|n| n.as_str()))
                        .unwrap_or("");
                    let model_val = m.get("model").and_then(|n| n.as_str()).unwrap_or(name);
                    serde_json::json!({
                        "name": name,
                        "model": model_val,
                        "size_bytes": m.get("size").and_then(|s| s.as_u64()),
                        "size_vram_bytes": m.get("size_vram").and_then(|s| s.as_u64()).or_else(|| m.get("size").and_then(|s| s.as_u64())),
                        "expires_at": m.get("expires_at").and_then(|s| s.as_str()),
                        "context_length": m.get("context_length").and_then(|c| c.as_u64()),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    Ok(serde_json::json!({ "models": models }))
}

#[tauri::command]
pub fn list_installed_extensions() -> Result<serde_json::Value, String> {
    Ok(serde_json::Value::Array(extensions::ExtensionService::list_installed()))
}

#[tauri::command]
pub fn install_extension_from_manifest(manifest: serde_json::Value) -> Result<serde_json::Value, String> {
    extensions::ExtensionService::install_from_manifest(&manifest)
}

#[tauri::command]
pub fn install_extension_from_folder(path: String) -> Result<serde_json::Value, String> {
    extensions::ExtensionService::install_from_folder(&path)
}

#[tauri::command]
pub fn uninstall_extension(id: String) -> Result<serde_json::Value, String> {
    extensions::ExtensionService::uninstall(&id)
}

#[tauri::command]
pub fn set_extension_enabled(id: String, enabled: bool) -> Result<serde_json::Value, String> {
    extensions::ExtensionService::set_enabled(&id, enabled)
}

// ============================================================================
// Skill management (instruction packs for the agent)
// ============================================================================

#[tauri::command]
pub fn list_skills(state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let root = state.workspace.lock().ok().and_then(|ws| ws.get_root());
    Ok(serde_json::Value::Array(skills::SkillService::list(root.as_deref())))
}

#[tauri::command]
pub fn read_skill(id: String, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    let root = state.workspace.lock().ok().and_then(|ws| ws.get_root());
    skills::SkillService::read(&id, root.as_deref())
}

#[tauri::command]
pub fn list_community_skills() -> Result<serde_json::Value, String> {
    Ok(serde_json::Value::Array(skills::SkillService::community_catalog()))
}

#[tauri::command]
pub async fn skills_fetch_community_registry(url: Option<String>) -> Result<serde_json::Value, String> {
    Ok(serde_json::Value::Array(skills::SkillService::fetch_community_registry(url.as_deref()).await))
}

#[tauri::command]
pub async fn skills_install_from_url(url: String) -> Result<serde_json::Value, String> {
    skills::SkillService::install_from_url(&url).await
}

#[tauri::command]
pub fn skills_import_local_folder(path: String) -> Result<serde_json::Value, String> {
    skills::SkillService::import_local_folder(&path)
}

#[tauri::command]
pub fn install_community_skill(pack_id: String) -> Result<serde_json::Value, String> {
    skills::SkillService::install_community_pack(&pack_id)
}

#[tauri::command]
pub fn create_custom_skill(
    id: String,
    name: String,
    description: String,
    when_to_use: String,
    body: String,
    is_workspace: Option<bool>,
    state: State<'_, AppState>,
) -> Result<serde_json::Value, String> {
    let root = state.workspace.lock().ok().and_then(|ws| ws.get_root());
    skills::SkillService::create_custom_skill(
        &id,
        &name,
        &description,
        &when_to_use,
        &body,
        is_workspace.unwrap_or(false),
        root.as_deref(),
    )
}

#[tauri::command]
pub fn install_skill_from_folder(path: String) -> Result<serde_json::Value, String> {
    skills::SkillService::install_from_folder(&path)
}

#[tauri::command]
pub fn delete_skill(id: String) -> Result<serde_json::Value, String> {
    skills::SkillService::delete(&id)
}

#[tauri::command]
pub fn set_skill_enabled(id: String, enabled: bool) -> Result<serde_json::Value, String> {
    skills::SkillService::set_enabled(&id, enabled)
}

#[tauri::command]
pub fn persona_get_state() -> Result<persona::PersonaEngineState, String> {
    persona::persona_get_state()
}

#[tauri::command]
pub fn persona_set_active(persona_id: String) -> Result<persona::PersonaEngineState, String> {
    persona::persona_set_active(persona_id)
}

#[tauri::command]
pub fn persona_record_feedback(
    message_id: String,
    is_positive: bool,
    feedback_tag: Option<String>,
    note: Option<String>,
) -> Result<persona::PersonaEngineState, String> {
    persona::persona_record_feedback(message_id, is_positive, feedback_tag, note)
}

#[tauri::command]
pub fn persona_toggle_surveys(enabled: Option<bool>) -> Result<persona::PersonaEngineState, String> {
    persona::persona_toggle_surveys(enabled)
}

#[tauri::command]
pub fn persona_submit_survey(
    answers: Vec<String>,
    descriptive_note: Option<String>,
) -> Result<persona::PersonaEngineState, String> {
    persona::persona_submit_survey(answers, descriptive_note)
}

#[tauri::command]
pub fn persona_synthesize_deep_profile(
    interview_log: Vec<persona::InterviewTurn>,
    user_notes: Option<String>,
) -> Result<persona::PersonaEngineState, String> {
    persona::persona_synthesize_deep_profile(interview_log, user_notes)
}

#[tauri::command]
pub fn persona_reset_auto() -> Result<persona::PersonaEngineState, String> {
    persona::persona_reset_auto()
}

#[tauri::command]
pub fn persona_record_turn_completed() -> Result<persona::TurnSurveyTriggerCheck, String> {
    persona::persona_record_turn_completed()
}
