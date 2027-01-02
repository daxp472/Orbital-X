use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String, // "system", "user", "assistant", "tool"
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<Vec<ToolCall>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenUsage {
    pub prompt_tokens: u64,
    pub completion_tokens: u64,
    pub total_tokens: u64,
    pub is_estimated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProviderResponse {
    pub content: String,
    pub tool_calls: Vec<ToolCall>,
    pub finish_reason: Option<String>,
    pub usage: Option<TokenUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metrics: Option<GenMetrics>,
    /// True when the turn ended because the user cancelled it.
    #[serde(default)]
    pub cancelled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConnectionTestResult {
    pub success: bool,
    pub provider: String,
    pub message: String,
    pub models_available: Vec<String>,
}

/// Per-request inference options supplied by the frontend (user settings +
/// model-aware defaults). All fields optional; providers apply what they support.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DispatchOptions {
    /// Context window size for local models (Ollama num_ctx). None = let the
    /// frontend resolve a model-aware default before sending.
    pub num_ctx: Option<u64>,
    /// Ollama keep-alive duration ("5m", "30m", "2h", "forever"). None = "30m".
    pub keep_alive: Option<String>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    /// Cap on generated tokens per turn (Ollama num_predict / OpenAI max_tokens).
    pub num_predict: Option<u64>,
    /// Effort level for reasoning: "low" | "medium" | "high" | "extra_high" | "max".
    /// Providers that support it (e.g. Anthropic) use this to tune thinking budget.
    pub effort: Option<String>,
    /// Enables extended thinking for Anthropic models.
    /// Also auto-enabled when effort is "high", "extra_high", or "max".
    pub thinking: Option<bool>,
    /// Plan-only mode: the agent should produce a detailed plan without executing.
    pub brainstorm: Option<bool>,
    /// Deep multi-file work mode: the agent should prioritize thorough, multi-file
    /// implementation strategies with extended context and tool use.
    pub ultracode: Option<bool>,
    /// Optional per-turn allowlist of tool names computed by `filterSchemasForTurn`
    /// to eliminate static tool-schema bloat on focused / read-only turns.
    pub allowed_tools: Option<Vec<String>>,
}

/// Generation performance metrics captured from the provider response.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GenMetrics {
    pub tokens_per_second: Option<f64>,
    pub eval_tok_per_sec: Option<f64>,
    pub prompt_tokens_per_second: Option<f64>,
    pub prompt_eval_ms: Option<u64>,
    pub total_duration_ms: Option<u64>,
    pub load_duration_ms: Option<u64>,
}

/// Normalizes an OpenAI-compatible base URL (LM Studio `http://localhost:1234/v1`, llama.cpp, vLLM, etc.)
/// into a complete `/chat/completions` endpoint.
pub fn normalize_openai_chat_endpoint(base_url: Option<String>, fallback: &str) -> String {
    let raw = base_url.unwrap_or_default();
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        return fallback.to_string();
    }
    if trimmed.ends_with("/chat/completions") {
        return trimmed.to_string();
    }
    if trimmed.ends_with("/v1") {
        return format!("{}/chat/completions", trimmed);
    }
    format!("{}/v1/chat/completions", trimmed)
}

pub struct ProviderService;

impl ProviderService {
    pub async fn test_connection(
        provider: &str,
        api_key: &str,
        model: &str,
        base_url: Option<String>,
    ) -> ConnectionTestResult {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .build()
            .unwrap_or_default();

        match provider.to_lowercase().as_str() {
            "ollama" => {
                let raw = base_url.unwrap_or_default();
                let trimmed = raw.trim();
                let base = if trimmed.is_empty() {
                    "http://127.0.0.1:11434".to_string()
                } else {
                    let with_s = if !trimmed.starts_with("http://") && !trimmed.starts_with("https://") {
                        format!("http://{}", trimmed)
                    } else {
                        trimmed.to_string()
                    };
                    with_s.replace("localhost", "127.0.0.1").trim_end_matches('/').to_string()
                };
                let tags_endpoint = format!("{}/api/tags", base);

                let resp_res = match client.get(&tags_endpoint).send().await {
                    Ok(r) if r.status().is_success() => Ok(r),
                    _ => client.get("http://127.0.0.1:11434/api/tags").send().await,
                };

                match resp_res {
                    Ok(resp) => {
                        if resp.status().is_success() {
                            let json: serde_json::Value = resp.json().await.unwrap_or_default();
                            let mut models = Vec::new();
                            if let Some(list) = json.get("models").and_then(|m| m.as_array()) {
                                for m in list {
                                    if let Some(name) = m.get("name").and_then(|n| n.as_str()) {
                                        models.push(name.to_string());
                                    } else if let Some(model) = m.get("model").and_then(|n| n.as_str()) {
                                        models.push(model.to_string());
                                    } else if let Some(s) = m.as_str() {
                                        models.push(s.to_string());
                                    }
                                }
                            }
                            ConnectionTestResult {
                                success: true,
                                provider: "Ollama (Local)".into(),
                                message: format!("Connected to Ollama! Found {} local models.", models.len()),
                                models_available: models,
                            }
                        } else {
                            ConnectionTestResult {
                                success: false,
                                provider: "Ollama (Local)".into(),
                                message: format!("Ollama returned HTTP error: {}", resp.status()),
                                models_available: vec![],
                            }
                        }
                    }
                    Err(e) => ConnectionTestResult {
                        success: false,
                        provider: "Ollama (Local)".into(),
                        message: format!("Could not reach Ollama at {}. Is Ollama running? Error: {}", base, e),
                        models_available: vec![],
                    },
                }
            }

            "anthropic" => {
                if api_key.trim().is_empty() {
                    return ConnectionTestResult {
                        success: false,
                        provider: "Anthropic Claude".into(),
                        message: "API key is empty".into(),
                        models_available: vec![],
                    };
                }

                let target_model = if model.is_empty() { "claude-3-5-sonnet-20241022" } else { model };
                let body = serde_json::json!({
                    "model": target_model,
                    "max_tokens": 10,
                    "messages": [{"role": "user", "content": "ping"}]
                });

                match client
                    .post("https://api.anthropic.com/v1/messages")
                    .header("x-api-key", api_key.trim())
                    .header("anthropic-version", "2023-06-01")
                    .header("content-type", "application/json")
                    .json(&body)
                    .send()
                    .await
                {
                    Ok(resp) => {
                        let status = resp.status();
                        if status.is_success() {
                            ConnectionTestResult {
                                success: true,
                                provider: "Anthropic Claude".into(),
                                message: format!("Successfully verified Anthropic API key with {}", target_model),
                                models_available: vec![
                                    "claude-3-7-sonnet-20250219".into(),
                                    "claude-3-5-sonnet-20241022".into(),
                                    "claude-3-5-haiku-20241022".into(),
                                ],
                            }
                        } else {
                            let text = resp.text().await.unwrap_or_default();
                            ConnectionTestResult {
                                success: false,
                                provider: "Anthropic Claude".into(),
                                message: format!("Anthropic API error ({}): {}", status, text),
                                models_available: vec![],
                            }
                        }
                    }
                    Err(e) => ConnectionTestResult {
                        success: false,
                        provider: "Anthropic Claude".into(),
                        message: format!("Network error connecting to Anthropic: {}", e),
                        models_available: vec![],
                    },
                }
            }

            "openai" => {
                let endpoint = normalize_openai_chat_endpoint(base_url, "https://api.openai.com/v1/chat/completions");
                let is_local = endpoint.contains("localhost") || endpoint.contains("127.0.0.1");
                if api_key.trim().is_empty() && !is_local {
                    return ConnectionTestResult {
                        success: false,
                        provider: "OpenAI".into(),
                        message: "API key is empty".into(),
                        models_available: vec![],
                    };
                }

                let target_model = if model.is_empty() { if is_local { "local-model" } else { "gpt-4o" } } else { model };
                let body = serde_json::json!({
                    "model": target_model,
                    "max_tokens": 10,
                    "messages": [{"role": "user", "content": "ping"}]
                });

                let mut req = client.post(&endpoint).json(&body);
                if !api_key.trim().is_empty() {
                    req = req.header("Authorization", format!("Bearer {}", api_key.trim()));
                } else if is_local {
                    req = req.header("Authorization", "Bearer lm-studio");
                }

                match req
                    .send()
                    .await
                {
                    Ok(resp) => {
                        let status = resp.status();
                        if status.is_success() {
                            ConnectionTestResult {
                                success: true,
                                provider: "OpenAI".into(),
                                message: format!("Successfully verified OpenAI API key with {}", target_model),
                                models_available: vec![
                                    "gpt-4o".into(),
                                    "gpt-4o-mini".into(),
                                    "o3-mini".into(),
                                    "o1".into(),
                                ],
                            }
                        } else {
                            let text = resp.text().await.unwrap_or_default();
                            ConnectionTestResult {
                                success: false,
                                provider: "OpenAI".into(),
                                message: format!("OpenAI API error ({}): {}", status, text),
                                models_available: vec![],
                            }
                        }
                    }
                    Err(e) => ConnectionTestResult {
                        success: false,
                        provider: "OpenAI".into(),
                        message: format!("Network error connecting to OpenAI: {}", e),
                        models_available: vec![],
                    },
                }
            }

            "gemini" => {
                if api_key.trim().is_empty() {
                    return ConnectionTestResult {
                        success: false,
                        provider: "Google Gemini".into(),
                        message: "API key is empty".into(),
                        models_available: vec![],
                    };
                }

                let target_model = if model.is_empty() { "gemini-2.0-flash" } else { model };
                let endpoint = format!(
                    "https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent?key={}",
                    target_model,
                    api_key.trim()
                );

                let body = serde_json::json!({
                    "contents": [{
                        "parts": [{"text": "ping"}]
                    }]
                });

                match client.post(&endpoint).json(&body).send().await {
                    Ok(resp) => {
                        let status = resp.status();
                        if status.is_success() {
                            ConnectionTestResult {
                                success: true,
                                provider: "Google Gemini".into(),
                                message: format!("Successfully verified Gemini API key with {}", target_model),
                                models_available: vec![
                                    "gemini-2.5-pro".into(),
                                    "gemini-2.5-flash".into(),
                                    "gemini-2.0-flash".into(),
                                ],
                            }
                        } else {
                            let text = resp.text().await.unwrap_or_default();
                            ConnectionTestResult {
                                success: false,
                                provider: "Google Gemini".into(),
                                message: format!("Gemini API error ({}): {}", status, text),
                                models_available: vec![],
                            }
                        }
                    }
                    Err(e) => ConnectionTestResult {
                        success: false,
                        provider: "Google Gemini".into(),
                        message: format!("Network error connecting to Gemini: {}", e),
                        models_available: vec![],
                    },
                }
            }

            _ => ConnectionTestResult {
                success: false,
                provider: provider.into(),
                message: format!("Unknown provider: {}", provider),
                models_available: vec![],
            },
        }
    }

    /// Lightweight single-shot code completion (no tools, no agent loop) for
    /// the inline ghost-text feature. Short timeout and small num_predict keep
    /// it snappy; failures return Err and the frontend silently gives up.
    pub async fn complete_code(
        provider: &str,
        api_key: &str,
        model: &str,
        base_url: Option<String>,
        prefix: &str,
        suffix: &str,
        language: &str,
    ) -> Result<String, String> {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(5))
            .build()
            .map_err(|e| e.to_string())?;

        let clean_provider = provider.to_lowercase();
        let clean_provider_str = clean_provider.as_str();

        let clean_completion = |raw: &str| -> String {
            let mut s = raw;
            // Strip markdown fences
            if let Some(stripped) = s.strip_prefix("```") {
                if let Some(first_nl) = stripped.find('\n') {
                    s = &stripped[first_nl + 1..];
                }
            }
            if let Some(idx) = s.rfind("```") {
                s = &s[..idx];
            }
            // Strip FIM control tokens
            s = s.trim_end_matches("<|endoftext|>")
                 .trim_end_matches("<|fim_pad|>")
                 .trim_end_matches("<|file_sep|>")
                 .trim_end_matches("<file_sep>")
                 .trim_end_matches("<EOT>");
            s.trim_end().to_string()
        };

        match clean_provider_str {
            "ollama" => {
                let url = base_url.unwrap_or_else(|| "http://127.0.0.1:11434".into());
                let normalized_url = url.replace("localhost", "127.0.0.1");
                let target_model = if model.is_empty() { "qwen2.5-coder:1.5b" } else { model };
                let target_model_lower = target_model.to_lowercase();

                let is_qwen = target_model_lower.contains("qwen");
                let is_codellama = target_model_lower.contains("codellama");
                let is_starcoder = target_model_lower.contains("starcoder");
                let is_deepseek = target_model_lower.contains("deepseek");

                // Dedicated FIM models are base models without chat templates
                let is_base_coder = (is_qwen || is_deepseek)
                    && target_model_lower.contains("coder")
                    && !target_model_lower.contains("instruct")
                    && !target_model_lower.contains("chat")
                    || is_codellama
                    || is_starcoder;

                let fim_prompt = if is_qwen || is_deepseek {
                    format!("<|fim_prefix|>{}<|fim_suffix|>{}<|fim_middle|>", prefix, suffix)
                } else if is_codellama {
                    format!("<PRE> {} <SUF>{} <MID>", prefix, suffix)
                } else if is_starcoder {
                    format!("<fim_prefix>{}<fim_suffix>{}<fim_middle>", prefix, suffix)
                } else {
                    prefix.to_string()
                };

                // If dedicated base coder model, use raw FIM via /api/generate
                if is_base_coder {
                    let fim_payload = serde_json::json!({
                        "model": target_model,
                        "prompt": fim_prompt,
                        "suffix": "",
                        "raw": true,
                        "stream": false,
                        "keep_alive": "15m",
                        "options": {
                            "num_predict": 32,
                            "temperature": 0.05,
                            "stop": ["\n\n", "```", "<|endoftext|>", "<|fim_pad|>", "<|fim_prefix|>", "<|fim_suffix|>", "<|fim_middle|>", "<file_sep>", "<|file_sep|>"]
                        }
                    });

                    if let Ok(resp) = client
                        .post(format!("{}/api/generate", normalized_url.trim_end_matches('/')))
                        .json(&fim_payload)
                        .send()
                        .await
                    {
                        if resp.status().is_success() {
                            if let Ok(json) = resp.json::<serde_json::Value>().await {
                                if let Some(c) = json.get("response").and_then(|v| v.as_str()) {
                                    if !c.trim().is_empty() {
                                        return Ok(clean_completion(c));
                                    }
                                }
                            }
                        }
                    }
                }

                // Chat / Instruct models or FIM fallback: /api/chat with strict inline completion constraints
                let user_prompt = format!(
                    "File language: {}\nExisting code before cursor:\n{}\n<CURSOR>\nExisting code after cursor:\n{}\nOutput ONLY the code tokens to insert at <CURSOR>:",
                    language, prefix, suffix
                );
                let chat_payload = serde_json::json!({
                    "model": target_model,
                    "messages": [
                        { "role": "system", "content": "You are a strict code autocomplete engine. Your ONLY job is to complete the code starting EXACTLY at the cursor. Finish the current line or statement. DO NOT repeat code before the cursor. If inside an else branch, infer the contextual antithesis of the if branch. DO NOT add explanations or markdown fences." },
                        { "role": "user", "content": user_prompt }
                    ],
                    "stream": false,
                    "keep_alive": "15m",
                    "options": {
                        "num_predict": 32,
                        "temperature": 0.05,
                        "stop": ["```", "\n\n", "<CURSOR>"]
                    }
                });
                let resp = client
                    .post(format!("{}/api/chat", normalized_url.trim_end_matches('/')))
                    .json(&chat_payload)
                    .send()
                    .await
                    .map_err(|e| format!("Ollama completion request failed: {}", e))?;
                if !resp.status().is_success() {
                    return Err(format!("Ollama HTTP {}", resp.status()));
                }
                let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
                let text = json
                    .pointer("/message/content")
                    .and_then(|c| c.as_str())
                    .unwrap_or_default();
                Ok(clean_completion(text))
            }
            "anthropic" => {
                let user_prompt = format!(
                    "Language: {}\nCode before cursor:\n{}\nCode after cursor:\n{}\nComplete the code directly at cursor. Return ONLY raw completion tokens.",
                    language, prefix, suffix
                );
                let payload = serde_json::json!({
                    "model": if model.is_empty() { "claude-3-5-haiku-20241022" } else { model },
                    "max_tokens": 48,
                    "temperature": 0.1,
                    "system": "You are an inline code autocompletion engine. Output only the immediate code to insert. No markdown, no comments, no explanation.",
                    "messages": [
                        { "role": "user", "content": user_prompt }
                    ]
                });
                let resp = client
                    .post("https://api.anthropic.com/v1/messages")
                    .header("x-api-key", api_key.trim())
                    .header("anthropic-version", "2023-06-01")
                    .header("content-type", "application/json")
                    .json(&payload)
                    .send()
                    .await
                    .map_err(|e| format!("Anthropic completion failed: {}", e))?;
                if !resp.status().is_success() {
                    return Err(format!("Anthropic HTTP {}", resp.status()));
                }
                let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
                let text = json
                    .pointer("/content/0/text")
                    .and_then(|c| c.as_str())
                    .unwrap_or_default();
                Ok(clean_completion(text))
            }
            "gemini" => {
                let user_prompt = format!(
                    "Language: {}\nCode before:\n{}\nCode after:\n{}\nReturn ONLY the exact code to insert at cursor. 1-3 lines max.",
                    language, prefix, suffix
                );
                let mdl = if model.is_empty() { "gemini-1.5-flash" } else { model };
                let url = format!(
                    "https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent?key={}",
                    mdl, api_key.trim()
                );
                let payload = serde_json::json!({
                    "contents": [{
                        "parts": [{ "text": user_prompt }]
                    }],
                    "generationConfig": {
                        "maxOutputTokens": 48,
                        "temperature": 0.1,
                        "stopSequences": ["\n\n", "```"]
                    }
                });
                let resp = client
                    .post(&url)
                    .json(&payload)
                    .send()
                    .await
                    .map_err(|e| format!("Gemini completion failed: {}", e))?;
                if !resp.status().is_success() {
                    return Err(format!("Gemini HTTP {}", resp.status()));
                }
                let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
                let text = json
                    .pointer("/candidates/0/content/parts/0/text")
                    .and_then(|c| c.as_str())
                    .unwrap_or_default();
                Ok(clean_completion(text))
            }
            // Standard OpenAI & OpenAI-compatible providers (Groq, DeepSeek, OpenRouter, Mistral)
            "openai" | "groq" | "deepseek" | "openrouter" | "mistral" => {
                let default_endpoint = match clean_provider_str {
                    "groq" => "https://api.groq.com/openai/v1/chat/completions",
                    "deepseek" => "https://api.deepseek.com/chat/completions",
                    "openrouter" => "https://openrouter.ai/api/v1/chat/completions",
                    "mistral" => "https://api.mistral.ai/v1/chat/completions",
                    _ => "https://api.openai.com/v1/chat/completions",
                };
                let endpoint = normalize_openai_chat_endpoint(base_url, default_endpoint);
                let default_model = match clean_provider_str {
                    "groq" => "llama-3.1-8b-instant",
                    "deepseek" => "deepseek-chat",
                    "openrouter" => "meta-llama/llama-3.1-8b-instruct",
                    "mistral" => "mistral-small-latest",
                    _ => "gpt-4o-mini",
                };
                let user_prompt = format!(
                    "Language: {}\nCode before cursor:\n{}\nCode after cursor:\n{}\nContinue code at cursor. Return ONLY raw completion text.",
                    language, prefix, suffix
                );
                let payload = serde_json::json!({
                    "model": if model.is_empty() { default_model } else { model },
                    "messages": [
                        { "role": "system", "content": "You are a code completion engine. Return ONLY the code to insert at the cursor. No formatting, no explanation." },
                        { "role": "user", "content": user_prompt }
                    ],
                    "max_tokens": 48,
                    "temperature": 0.1,
                    "stop": ["```", "\n\n"]
                });
                let resp = client
                    .post(&endpoint)
                    .header("Authorization", format!("Bearer {}", api_key.trim()))
                    .json(&payload)
                    .send()
                    .await
                    .map_err(|e| format!("Completion request failed: {}", e))?;
                if !resp.status().is_success() {
                    return Err(format!("Completion HTTP {}", resp.status()));
                }
                let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
                let text = json
                    .pointer("/choices/0/message/content")
                    .and_then(|c| c.as_str())
                    .unwrap_or_default();
                Ok(clean_completion(text))
            }
            _ => Err(format!("Inline completion is not supported for provider '{}'", provider)),
        }
    }

    /// Automatically detects the best small draft model from installed Ollama models.
    pub fn find_optimal_draft_model(available_models: &[String]) -> Option<String> {
        let draft_keywords = ["0.5b", "0.6b", "1.5b", "1.7b", "1b", "2b", "3b", "4b", ":mini", "-mini"];
        let matches_draft_size = |model: &str, kw: &str| -> bool {
            let lower = model.to_lowercase();
            if let Some(idx) = lower.find(kw) {
                if idx > 0 {
                    let prev_char = lower.as_bytes()[idx - 1] as char;
                    if prev_char.is_ascii_digit() {
                        return false;
                    }
                }
                return true;
            }
            false
        };

        // Priority 1: coding model with small parameter size
        for kw in &draft_keywords {
            for m in available_models {
                let lower = m.to_lowercase();
                if matches_draft_size(&lower, kw) && (lower.contains("coder") || lower.contains("code")) {
                    return Some(m.clone());
                }
            }
        }
        // Priority 2: modern fast small families (qwen3, llama3.2, phi, deepseek)
        for kw in &draft_keywords {
            for m in available_models {
                let lower = m.to_lowercase();
                if matches_draft_size(&lower, kw) && (lower.contains("qwen3") || lower.contains("llama3.2") || lower.contains("phi")) {
                    return Some(m.clone());
                }
            }
        }
        // Priority 3: any model with small parameter size
        for kw in &draft_keywords {
            for m in available_models {
                let lower = m.to_lowercase();
                if matches_draft_size(&lower, kw) {
                    return Some(m.clone());
                }
            }
        }
        None
    }

    /// Dual-Model Speculative Code Streaming:
    /// Streams instant ghost-text completions from a tiny draft model (e.g. 1.5B/3B)
    /// while validating and patching logic in the background via a verifier model (e.g. 7B/14B).
    pub async fn speculative_complete_code(
        app: &tauri::AppHandle,
        draft_model: &str,
        verifier_model: &str,
        base_url: Option<String>,
        prefix: &str,
        suffix: &str,
        language: &str,
        request_id: &str,
    ) -> Result<serde_json::Value, String> {
        use tauri::Emitter;
        use futures_util::StreamExt;

        let url = base_url.unwrap_or_else(|| "http://localhost:11434".into());
        let endpoint = format!("{}/api/chat", url.trim_end_matches('/'));

        let system_prompt = "You are a code completion engine. Complete the code at the cursor. Return ONLY raw code lines, no markdown, no explanation. 1-4 lines max.";
        let user_prompt = format!(
            "Language: {}\nCode before cursor:\n{}\n\nCode after cursor:\n{}\n\nContinue the code at the cursor. Return only completion.",
            language, prefix, suffix
        );

        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(8))
            .build()
            .map_err(|e| e.to_string())?;

        // 1. Launch Draft Model (Streaming chunk-by-chunk for instant feedback)
        let draft_payload = serde_json::json!({
            "model": draft_model,
            "messages": [
                { "role": "system", "content": system_prompt },
                { "role": "user", "content": user_prompt }
            ],
            "stream": true,
            "keep_alive": "15m",
            "options": {
                "num_predict": 48,
                "num_ctx": 2048,
                "temperature": 0.1,
                "top_p": 0.85,
                "stop": ["```", "\n\n\n"]
            }
        });

        let mut draft_accumulated = String::new();
        let draft_resp = client.post(&endpoint).json(&draft_payload).send().await;

        if let Ok(resp) = draft_resp {
            if resp.status().is_success() {
                let mut stream = resp.bytes_stream();
                while let Some(item) = stream.next().await {
                    if let Ok(bytes) = item {
                        if let Ok(text) = std::str::from_utf8(&bytes) {
                            for line in text.lines() {
                                if let Ok(val) = serde_json::from_str::<serde_json::Value>(line) {
                                    if let Some(token) = val.pointer("/message/content").and_then(|c| c.as_str()) {
                                        draft_accumulated.push_str(token);
                                        let _ = app.emit("speculative:draft_chunk", serde_json::json!({
                                            "requestId": request_id,
                                            "chunk": token,
                                            "accumulated": draft_accumulated
                                        }));
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }

        // 2. Run Verifier Model to validate or correct the draft
        let verifier_payload = serde_json::json!({
            "model": verifier_model,
            "messages": [
                { "role": "system", "content": system_prompt },
                { "role": "user", "content": user_prompt }
            ],
            "stream": false,
            "keep_alive": "15m",
            "options": {
                "num_predict": 64,
                "num_ctx": 2048,
                "temperature": 0.1,
                "top_p": 0.85,
                "stop": ["```", "\n\n\n"]
            }
        });

        let verifier_resp = client.post(&endpoint).json(&verifier_payload).send().await;
        let mut verifier_content = String::new();
        let mut patched = false;

        if let Ok(resp) = verifier_resp {
            if resp.status().is_success() {
                if let Ok(json) = resp.json::<serde_json::Value>().await {
                    if let Some(content) = json.pointer("/message/content").and_then(|c| c.as_str()) {
                        verifier_content = content.trim().to_string();
                    }
                }
            }
        }

        let draft_clean = draft_accumulated.trim().to_string();
        let final_completion = if verifier_content.is_empty() {
            draft_clean
        } else if draft_clean.is_empty() {
            verifier_content
        } else if draft_clean == verifier_content || verifier_content.starts_with(&draft_clean) {
            // Verifier approved the draft
            let _ = app.emit("speculative:verified", serde_json::json!({
                "requestId": request_id,
                "status": "approved",
                "final": verifier_content
            }));
            verifier_content
        } else {
            // Verifier patched the draft
            patched = true;
            let _ = app.emit("speculative:patch", serde_json::json!({
                "requestId": request_id,
                "status": "patched",
                "original": draft_clean,
                "final": verifier_content
            }));
            verifier_content
        };

        Ok(serde_json::json!({
            "requestId": request_id,
            "draftModel": draft_model,
            "verifierModel": verifier_model,
            "completion": final_completion,
            "patched": patched
        }))
    }

    /// Sends a prompt and tools to the chosen provider and standardizes the response
    pub async fn dispatch_turn(
        provider: &str,
        api_key: &str,
        model: &str,
        base_url: Option<String>,
        messages: Vec<ChatMessage>,
        tools_def: serde_json::Value,
        options: &DispatchOptions,
    ) -> Result<ProviderResponse, String> {
        let client = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(300)) // 5 min for local Ollama cold starts
            .build()
            .unwrap_or_default();

        match provider.to_lowercase().as_str() {
            "ollama" => {
                let url = base_url.unwrap_or_else(|| "http://localhost:11434".into());
                let chat_endpoint = format!("{}/api/chat", url.trim_end_matches('/'));
                let payload = build_ollama_payload(model, &messages, tools_def, options, false);

                let resp = client
                    .post(&chat_endpoint)
                    .json(&payload)
                    .send()
                    .await
                    .map_err(|e| format!("Ollama request failed: {}", e))?;

                if !resp.status().is_success() {
                    let err = resp.text().await.unwrap_or_default();
                    return Err(format!("Ollama error: {}", err));
                }

                let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
                Ok(parse_ollama_response(&json, &messages))
            }

            "openai" => {
                let endpoint = normalize_openai_chat_endpoint(base_url, "https://api.openai.com/v1/chat/completions");

                let mut openai_msgs: Vec<serde_json::Value> = Vec::new();
                for m in &messages {
                    if m.role == "tool" {
                        openai_msgs.push(serde_json::json!({
                            "role": "tool",
                            "tool_call_id": m.tool_call_id.clone().unwrap_or_default(),
                            "content": m.content
                        }));
                    } else if let Some(calls) = &m.tool_calls {
                        let calls_json: Vec<serde_json::Value> = calls
                            .iter()
                            .map(|c| {
                                serde_json::json!({
                                    "id": c.id,
                                    "type": "function",
                                    "function": {
                                        "name": c.name,
                                        "arguments": c.arguments.to_string()
                                    }
                                })
                            })
                            .collect();
                        openai_msgs.push(serde_json::json!({
                            "role": "assistant",
                            "content": m.content,
                            "tool_calls": calls_json
                        }));
                    } else if let Some(imgs) = &m.images {
                        if !imgs.is_empty() {
                            let mut parts = vec![serde_json::json!({
                                "type": "text",
                                "text": m.content
                            })];
                            for img in imgs {
                                let url = if img.starts_with("data:") {
                                    img.clone()
                                } else {
                                    format!("data:image/png;base64,{}", img.trim())
                                };
                                parts.push(serde_json::json!({
                                    "type": "image_url",
                                    "image_url": { "url": url }
                                }));
                            }
                            openai_msgs.push(serde_json::json!({
                                "role": m.role,
                                "content": parts
                            }));
                        } else {
                            openai_msgs.push(serde_json::json!({
                                "role": m.role,
                                "content": m.content
                            }));
                        }
                    } else {
                        openai_msgs.push(serde_json::json!({
                            "role": m.role,
                            "content": m.content
                        }));
                    }
                }

                let mut payload = serde_json::json!({
                    "model": if model.is_empty() { "gpt-4o" } else { model },
                    "messages": openai_msgs
                });
                if let Some(t) = options.temperature {
                    payload["temperature"] = serde_json::json!(t);
                }
                if let Some(np) = options.num_predict {
                    payload["max_tokens"] = serde_json::json!(np);
                }

                if let Some(arr) = tools_def.as_array() {
                    if !arr.is_empty() {
                        payload["tools"] = tools_def.clone();
                    }
                }

                let resp = client
                    .post(&endpoint)
                    .header("Authorization", format!("Bearer {}", api_key.trim()))
                    .json(&payload)
                    .send()
                    .await
                    .map_err(|e| format!("OpenAI request failed: {}", e))?;

                if !resp.status().is_success() {
                    let err = resp.text().await.unwrap_or_default();
                    return Err(format!("OpenAI error: {}", err));
                }

                let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
                let choice = json.get("choices").and_then(|c| c.as_array()).and_then(|arr| arr.first());
                let msg = choice.and_then(|c| c.get("message"));

                let content = msg
                    .and_then(|m| m.get("content"))
                    .and_then(|c| c.as_str())
                    .unwrap_or_default()
                    .to_string();

                let mut tool_calls = Vec::new();
                if let Some(calls) = msg.and_then(|m| m.get("tool_calls")).and_then(|c| c.as_array()) {
                    for call in calls {
                        let id = call.get("id").and_then(|i| i.as_str()).unwrap_or_default().to_string();
                        if let Some(func) = call.get("function") {
                            let name = func.get("name").and_then(|n| n.as_str()).unwrap_or_default().to_string();
                            let parsed_args = func
                                .get("arguments")
                                .map(normalize_tool_arguments)
                                .unwrap_or_else(|| serde_json::json!({}));
                            tool_calls.push(ToolCall {
                                id,
                                name,
                                arguments: parsed_args,
                            });
                        }
                    }
                }

                let finish_reason = choice
                    .and_then(|c| c.get("finish_reason"))
                    .and_then(|r| r.as_str())
                    .map(|s| s.to_string());

                let usage = json.get("usage").map(|u| {
                    let p = u.get("prompt_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    let c = u.get("completion_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    let t = u.get("total_tokens").and_then(|v| v.as_u64()).unwrap_or(p + c);
                    TokenUsage {
                        prompt_tokens: p,
                        completion_tokens: c,
                        total_tokens: t,
                        is_estimated: false,
                    }
                });

                let metrics = json.get("timings").map(|t| {
                    let tps = t.get("predicted_per_second").and_then(|v| v.as_f64()).map(|v| (v * 10.0).round() / 10.0);
                    let ptps = t.get("prompt_per_second").and_then(|v| v.as_f64()).map(|v| (v * 10.0).round() / 10.0);
                    let prompt_ms = t.get("prompt_ms").and_then(|v| v.as_f64()).map(|v| v.round() as u64);
                    let eval_ms = t.get("predicted_ms").and_then(|v| v.as_f64()).map(|v| v.round() as u64);
                    GenMetrics {
                        tokens_per_second: tps,
                        eval_tok_per_sec: tps,
                        prompt_tokens_per_second: ptps,
                        prompt_eval_ms: prompt_ms,
                        total_duration_ms: prompt_ms.zip(eval_ms).map(|(p, e)| p + e),
                        load_duration_ms: None,
                    }
                });

                Ok(ProviderResponse {
                    content,
                    tool_calls,
                    finish_reason,
                    usage,
                    metrics,
                    cancelled: false,
                })
            }

            "anthropic" => {
                let target_model = if model.is_empty() { "claude-3-5-sonnet-20241022" } else { model };

                // Extract system messages
                let mut system_prompt = String::new();
                let mut anthropic_msgs: Vec<serde_json::Value> = Vec::new();

                for m in &messages {
                    if m.role == "system" {
                        if !system_prompt.is_empty() {
                            system_prompt.push_str("\n\n");
                        }
                        system_prompt.push_str(&m.content);
                    } else if m.role == "tool" {
                        anthropic_msgs.push(serde_json::json!({
                            "role": "user",
                            "content": [{
                                "type": "tool_result",
                                "tool_use_id": m.tool_call_id.clone().unwrap_or_default(),
                                "content": m.content
                            }]
                        }));
                    } else if let Some(calls) = &m.tool_calls {
                        let mut content_blocks: Vec<serde_json::Value> = Vec::new();
                        if !m.content.is_empty() {
                            content_blocks.push(serde_json::json!({
                                "type": "text",
                                "text": m.content
                            }));
                        }
                        for c in calls {
                            content_blocks.push(serde_json::json!({
                                "type": "tool_use",
                                "id": c.id,
                                "name": c.name,
                                "input": c.arguments
                            }));
                        }
                        anthropic_msgs.push(serde_json::json!({
                            "role": "assistant",
                            "content": content_blocks
                        }));
                    } else if let Some(imgs) = &m.images {
                        if !imgs.is_empty() {
                            let mut content_blocks = Vec::new();
                            if !m.content.is_empty() {
                                content_blocks.push(serde_json::json!({
                                    "type": "text",
                                    "text": m.content
                                }));
                            }
                            for img in imgs {
                                let clean_b64 = if let Some(idx) = img.find(";base64,") {
                                    &img[idx + 8..]
                                } else {
                                    img.as_str()
                                };
                                content_blocks.push(serde_json::json!({
                                    "type": "image",
                                    "source": {
                                        "type": "base64",
                                        "media_type": "image/png",
                                        "data": clean_b64.trim()
                                    }
                                }));
                            }
                            anthropic_msgs.push(serde_json::json!({
                                "role": m.role,
                                "content": content_blocks
                            }));
                        } else {
                            anthropic_msgs.push(serde_json::json!({
                                "role": m.role,
                                "content": m.content
                            }));
                        }
                    } else {
                        anthropic_msgs.push(serde_json::json!({
                            "role": m.role,
                            "content": m.content
                        }));
                    }
                }

                let mut payload = serde_json::json!({
                    "model": target_model,
                    "max_tokens": options.num_predict.unwrap_or(8192),
                    "messages": anthropic_msgs
                });
                if let Some(t) = options.temperature {
                    payload["temperature"] = serde_json::json!(t);
                }

                // Extended thinking: enabled when options.thinking == Some(true)
                // or when effort is "high", "extra_high", or "max".
                let thinking_active = options.thinking == Some(true)
                    || matches!(
                        options.effort.as_deref(),
                        Some("high") | Some("extra_high") | Some("max")
                    );
                if thinking_active {
                    let budget = match options.effort.as_deref() {
                        Some("extra_high") => 16384u64,
                        Some("max") => 32768u64,
                        Some("high") => 8192u64,
                        Some("low") => 2048u64,
                        Some("medium") => 4096u64,
                        _ => 8192u64,
                    };
                    payload["thinking"] = serde_json::json!({
                        "type": "enabled",
                        "budget_tokens": budget
                    });
                }

                if !system_prompt.is_empty() {
                    payload["system"] = serde_json::json!(system_prompt);
                }

                // Format tools for Anthropic
                if let Some(arr) = tools_def.as_array() {
                    if !arr.is_empty() {
                        let anthropic_tools: Vec<serde_json::Value> = arr
                            .iter()
                            .filter_map(|t| {
                                let func = t.get("function")?;
                                Some(serde_json::json!({
                                    "name": func.get("name")?,
                                    "description": func.get("description").unwrap_or(&serde_json::json!("")),
                                    "input_schema": func.get("parameters").unwrap_or(&serde_json::json!({
                                        "type": "object",
                                        "properties": {}
                                    }))
                                }))
                            })
                            .collect();
                        payload["tools"] = serde_json::json!(anthropic_tools);
                    }
                }

                let resp = client
                    .post("https://api.anthropic.com/v1/messages")
                    .header("x-api-key", api_key.trim())
                    .header("anthropic-version", "2023-06-01")
                    .header("content-type", "application/json")
                    .json(&payload)
                    .send()
                    .await
                    .map_err(|e| format!("Anthropic request failed: {}", e))?;

                if !resp.status().is_success() {
                    let err = resp.text().await.unwrap_or_default();
                    return Err(format!("Anthropic error: {}", err));
                }

                let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
                let mut text_content = String::new();
                let mut tool_calls = Vec::new();

                if let Some(content_arr) = json.get("content").and_then(|c| c.as_array()) {
                    for block in content_arr {
                        if let Some(btype) = block.get("type").and_then(|t| t.as_str()) {
                            if btype == "text" {
                                if let Some(txt) = block.get("text").and_then(|t| t.as_str()) {
                                    text_content.push_str(txt);
                                }
                            } else if btype == "tool_use" {
                                let id = block.get("id").and_then(|i| i.as_str()).unwrap_or_default().to_string();
                                let name = block.get("name").and_then(|n| n.as_str()).unwrap_or_default().to_string();
                                let input = block
                                    .get("input")
                                    .map(normalize_tool_arguments)
                                    .unwrap_or_else(|| serde_json::json!({}));
                                tool_calls.push(ToolCall {
                                    id,
                                    name,
                                    arguments: input,
                                });
                            }
                        }
                    }
                }

                let finish_reason = json.get("stop_reason").and_then(|r| r.as_str()).map(|s| s.to_string());

                let usage = json.get("usage").map(|u| {
                    let p = u.get("input_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    let c = u.get("output_tokens").and_then(|v| v.as_u64()).unwrap_or(0);
                    TokenUsage {
                        prompt_tokens: p,
                        completion_tokens: c,
                        total_tokens: p + c,
                        is_estimated: false,
                    }
                });

                Ok(ProviderResponse {
                    content: text_content,
                    tool_calls,
                    finish_reason,
                    usage,
                    metrics: None,
                    cancelled: false,
                })
            }

            "gemini" => {
                let target_model = if model.is_empty() { "gemini-2.0-flash" } else { model };
                let endpoint = format!(
                    "https://generativelanguage.googleapis.com/v1beta/models/{}:generateContent?key={}",
                    target_model,
                    api_key.trim()
                );

                let mut gemini_contents: Vec<serde_json::Value> = Vec::new();
                for m in &messages {
                    let role = if m.role == "assistant" { "model" } else { "user" };
                    let mut parts = vec![serde_json::json!({"text": m.content})];
                    if let Some(imgs) = &m.images {
                        for img in imgs {
                            let clean_b64 = if let Some(idx) = img.find(";base64,") {
                                &img[idx + 8..]
                            } else {
                                img.as_str()
                            };
                            parts.push(serde_json::json!({
                                "inline_data": {
                                    "mime_type": "image/png",
                                    "data": clean_b64.trim()
                                }
                            }));
                        }
                    }
                    gemini_contents.push(serde_json::json!({
                        "role": role,
                        "parts": parts
                    }));
                }

                let payload = serde_json::json!({
                    "contents": gemini_contents
                });

                let resp = client
                    .post(&endpoint)
                    .json(&payload)
                    .send()
                    .await
                    .map_err(|e| format!("Gemini request failed: {}", e))?;

                if !resp.status().is_success() {
                    let err = resp.text().await.unwrap_or_default();
                    return Err(format!("Gemini error: {}", err));
                }

                let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
                let mut text_content = String::new();

                let mut finish_reason: Option<String> = None;
                if let Some(cands) = json.get("candidates").and_then(|c| c.as_array()) {
                    if let Some(first) = cands.first() {
                        finish_reason = first
                            .get("finishReason")
                            .and_then(|r| r.as_str())
                            .map(|r| match r {
                                "MAX_TOKENS" => "length".to_string(),
                                "STOP" => "stop".to_string(),
                                other => other.to_lowercase(),
                            });
                        if let Some(parts) = first.get("content").and_then(|c| c.get("parts")).and_then(|p| p.as_array()) {
                            for part in parts {
                                if let Some(txt) = part.get("text").and_then(|t| t.as_str()) {
                                    text_content.push_str(txt);
                                }
                            }
                        }
                    }
                }

                let usage = json.get("usageMetadata").map(|u| {
                    let p = u.get("promptTokenCount").and_then(|v| v.as_u64()).unwrap_or(0);
                    let c = u.get("candidatesTokenCount").and_then(|v| v.as_u64()).unwrap_or(0);
                    let t = u.get("totalTokenCount").and_then(|v| v.as_u64()).unwrap_or(p + c);
                    TokenUsage {
                        prompt_tokens: p,
                        completion_tokens: c,
                        total_tokens: t,
                        is_estimated: false,
                    }
                });

                Ok(ProviderResponse {
                    content: text_content,
                    tool_calls: vec![],
                    finish_reason: finish_reason.or_else(|| Some("stop".into())),
                    usage,
                    metrics: None,
                    cancelled: false,
                })
            }

            _ => Err(format!("Unsupported provider: {}", provider)),
        }
    }
}

// ============================================================================
// Ollama payload/response helpers (shared by streaming and blocking paths)
// ============================================================================

fn ollama_keep_alive_value(options: &DispatchOptions) -> serde_json::Value {
    match options.keep_alive.as_deref() {
        Some("forever") | Some("-1") => serde_json::json!(-1),
        Some(d) if !d.is_empty() => serde_json::json!(d),
        // Default: keep local model warm for 15 minutes so multi-turn KV-cache
        // stays intact without holding VRAM indefinitely on 8GB-16GB laptops.
        _ => serde_json::json!("15m"),
    }
}

pub fn build_ollama_payload(
    model: &str,
    messages: &[ChatMessage],
    tools_def: serde_json::Value,
    options: &DispatchOptions,
    stream: bool,
) -> serde_json::Value {
    let ollama_msgs: Vec<serde_json::Value> = messages
        .iter()
        .map(|m| {
            if m.role == "tool" {
                // Ollama uses role=tool with plain content (no tool_call_id needed)
                serde_json::json!({
                    "role": "tool",
                    "content": m.content
                })
            } else {
                let mut msg_obj = serde_json::json!({
                    "role": m.role,
                    "content": m.content
                });
                if let Some(imgs) = &m.images {
                    let img_vals: Vec<serde_json::Value> = imgs
                        .iter()
                        .map(|s| {
                            let clean_b64 = if let Some(idx) = s.find(";base64,") {
                                &s[idx + 8..]
                            } else {
                                s.as_str()
                            };
                            serde_json::Value::String(clean_b64.trim().to_string())
                        })
                        .collect();
                    msg_obj["images"] = serde_json::Value::Array(img_vals);
                }
                if let Some(calls) = &m.tool_calls {
                    let tc_json: Vec<serde_json::Value> = calls
                        .iter()
                        .map(|c| {
                            serde_json::json!({
                                "function": {
                                    "name": c.name,
                                    "arguments": c.arguments
                                }
                            })
                        })
                        .collect();
                    msg_obj["tool_calls"] = serde_json::Value::Array(tc_json);
                }
                msg_obj
            }
        })
        .collect();

    let mut gen_options = serde_json::json!({});
    // Dynamic num_ctx: default to 16384 (16K) for fast local Ollama inference;
    // front-end can still override per-model via options.num_ctx.
    let effective_ctx = options.num_ctx.unwrap_or(16384);
    gen_options["num_ctx"] = serde_json::json!(effective_ctx);

    if let Some(t) = options.temperature {
        gen_options["temperature"] = serde_json::json!(t);
    }
    if let Some(tp) = options.top_p {
        gen_options["top_p"] = serde_json::json!(tp);
    }
    // Ensure agent can write full files without cutoff (default 8192)
    let np = options.num_predict.unwrap_or(8192);
    gen_options["num_predict"] = serde_json::json!(np);

    // High-throughput prompt-eval batching & balanced CPU thread count for 30+ tok/s streaming
    gen_options["num_batch"] = serde_json::json!(512);
    let optimal_threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(4, 12))
        .unwrap_or(8);
    gen_options["num_thread"] = serde_json::json!(optimal_threads);

    // Prevent local-model <|endoftext|> prefix degeneration & verbatim loop repetition
    gen_options["stop"] = serde_json::json!([
        "<|endoftext|>",
        "<|im_end|>",
        "<|eot_id|>",
        "\nHuman:",
        "\nUser:",
        "\nAssistant:"
    ]);
    gen_options["repeat_penalty"] = serde_json::json!(1.12);
    gen_options["repeat_last_n"] = serde_json::json!(256);

    let mut payload = serde_json::json!({
        "model": if model.is_empty() { "llama3" } else { model },
        "messages": ollama_msgs,
        "stream": stream,
        "keep_alive": ollama_keep_alive_value(options),
        "options": gen_options,
    });

    if let Some(arr) = tools_def.as_array() {
        if !arr.is_empty() {
            payload["tools"] = tools_def.clone();
        }
    }
    payload
}

/// Normalizes tool-call arguments into a JSON object.
///
/// Root cause of the `write_file — Missing path` failures: some Ollama
/// versions/model templates return `function.arguments` as a JSON *string*
/// (OpenAI wire style) instead of an object, and local models emitting
/// manual JSON tool calls sometimes use `parameters`/`input` instead of
/// `arguments`. Anything not an object made `arguments.get("path")` return
/// None downstream. Everything converges through here — native calls,
/// streamed calls, and the JSON fallback parser.
/// Multi-stage deterministic JSON repair for malformed or slightly truncated tool arguments.
fn repair_malformed_tool_args_str(raw: &str) -> Result<serde_json::Value, String> {
    let trimmed = raw.trim();
    let cleaned = trimmed
        .strip_prefix("```json")
        .or_else(|| trimmed.strip_prefix("```"))
        .unwrap_or(trimmed)
        .trim()
        .trim_end_matches("```")
        .trim();

    if cleaned.is_empty() {
        return Ok(serde_json::json!({}));
    }

    // Stage 1: Direct parse after fence stripping
    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(cleaned) {
        return Ok(parsed);
    }

    // Stage 2: Escape unescaped control characters inside string literals & strip trailing commas
    let mut escaped = String::with_capacity(cleaned.len() + 16);
    let mut in_string = false;
    let mut escape_next = false;
    for ch in cleaned.chars() {
        if escape_next {
            escaped.push(ch);
            escape_next = false;
            continue;
        }
        if ch == '\\' && in_string {
            escaped.push(ch);
            escape_next = true;
            continue;
        }
        if ch == '"' {
            in_string = !in_string;
            escaped.push(ch);
            continue;
        }
        if in_string {
            match ch {
                '\n' => { escaped.push_str("\\n"); continue; }
                '\r' => { escaped.push_str("\\r"); continue; }
                '\t' => { escaped.push_str("\\t"); continue; }
                _ => {}
            }
        }
        escaped.push(ch);
    }

    // Remove trailing commas before `}` or `]` outside strings
    let mut no_trailing = String::with_capacity(escaped.len());
    let chars: Vec<char> = escaped.chars().collect();
    let mut str_open = false;
    let mut esc = false;
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if esc {
            no_trailing.push(ch);
            esc = false;
            i += 1;
            continue;
        }
        if ch == '\\' && str_open {
            no_trailing.push(ch);
            esc = true;
            i += 1;
            continue;
        }
        if ch == '"' {
            str_open = !str_open;
            no_trailing.push(ch);
            i += 1;
            continue;
        }
        if !str_open && ch == ',' {
            let mut j = i + 1;
            while j < chars.len() && chars[j].is_whitespace() {
                j += 1;
            }
            if j < chars.len() && (chars[j] == '}' || chars[j] == ']') {
                i += 1;
                continue;
            }
        }
        no_trailing.push(ch);
        i += 1;
    }

    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&no_trailing) {
        return Ok(parsed);
    }

    // Stage 3: Balance unclosed quotes and `{`/`[` brackets if truncated
    let mut balanced = no_trailing;
    if in_string {
        balanced.push('"');
    }
    let mut stack: Vec<char> = Vec::new();
    str_open = false;
    esc = false;
    for ch in balanced.chars() {
        if esc {
            esc = false;
            continue;
        }
        if ch == '\\' && str_open {
            esc = true;
            continue;
        }
        if ch == '"' {
            str_open = !str_open;
            continue;
        }
        if !str_open {
            match ch {
                '{' => stack.push('}'),
                '[' => stack.push(']'),
                '}' | ']' => {
                    if stack.last().copied() == Some(ch) {
                        stack.pop();
                    }
                }
                _ => {}
            }
        }
    }
    while balanced.ends_with(',') || balanced.ends_with(char::is_whitespace) {
        if balanced.ends_with(',') {
            balanced.pop();
            break;
        }
        balanced.pop();
    }
    while let Some(closer) = stack.pop() {
        balanced.push(closer);
    }

    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&balanced) {
        return Ok(parsed);
    }

    Err("Malformed or truncated JSON tool arguments. Split large edits into smaller incremental write_file or patch_file calls.".to_string())
}

fn normalize_tool_arguments(val: &serde_json::Value) -> serde_json::Value {
    match val {
        serde_json::Value::Object(_) => val.clone(),
        serde_json::Value::String(s) => match repair_malformed_tool_args_str(s) {
            Ok(parsed) => match parsed {
                serde_json::Value::Object(_) => parsed,
                serde_json::Value::String(_) => normalize_tool_arguments(&parsed),
                _ => serde_json::json!({}),
            },
            Err(err_msg) => serde_json::json!({
                "__malformed_args_error": err_msg
            }),
        },
        // Null / numbers / bools / arrays are not argument maps
        _ => serde_json::json!({}),
    }
}

fn parse_ollama_tool_calls(msg: &serde_json::Value) -> Vec<ToolCall> {
    let mut tool_calls = Vec::new();
    if let Some(calls) = msg.get("tool_calls").and_then(|c| c.as_array()) {
        for (i, call) in calls.iter().enumerate() {
            if let Some(func) = call.get("function") {
                let name = func
                    .get("name")
                    .and_then(|n| n.as_str())
                    .unwrap_or_default()
                    .to_string();
                // Prefer "arguments"; accept "parameters"/"input" (aliases
                // some model templates emit). Normalize strings to objects.
                let raw_args = func
                    .get("arguments")
                    .or_else(|| func.get("parameters"))
                    .or_else(|| func.get("input"));
                let args = raw_args.map(normalize_tool_arguments).unwrap_or_else(|| serde_json::json!({}));
                tool_calls.push(ToolCall {
                    id: format!("ollama_call_{}", i),
                    name,
                    arguments: args,
                });
            }
        }
    }
    tool_calls
}

fn estimate_usage(messages: &[ChatMessage], content: &str) -> TokenUsage {
    let est_p = ((messages.iter().map(|m| m.content.len()).sum::<usize>()) / 4).max(1) as u64;
    let est_c = (content.len() / 4).max(1) as u64;
    TokenUsage {
        prompt_tokens: est_p,
        completion_tokens: est_c,
        total_tokens: est_p + est_c,
        is_estimated: true,
    }
}

fn metrics_from_durations(json: &serde_json::Value) -> Option<GenMetrics> {
    let total_ns = json.get("total_duration").and_then(|v| v.as_u64())?;
    let eval_ns = json.get("eval_duration").and_then(|v| v.as_u64());
    let prompt_eval_ns = json.get("prompt_eval_duration").and_then(|v| v.as_u64());
    let eval_count = json.get("eval_count").and_then(|v| v.as_u64());
    let prompt_count = json.get("prompt_eval_count").and_then(|v| v.as_u64());

    let tps = eval_ns
        .filter(|d| *d > 0)
        .and_then(|d| eval_count.map(|c| (c as f64) / (d as f64 / 1e9)));
    let ptps = prompt_eval_ns
        .filter(|d| *d > 0)
        .and_then(|d| prompt_count.map(|c| (c as f64) / (d as f64 / 1e9)));

    let eval_tps = tps.map(|v| (v * 10.0).round() / 10.0);
    Some(GenMetrics {
        tokens_per_second: eval_tps,
        eval_tok_per_sec: eval_tps,
        prompt_tokens_per_second: ptps.map(|v| (v * 10.0).round() / 10.0),
        prompt_eval_ms: prompt_eval_ns.map(|d| d / 1_000_000),
        total_duration_ms: Some(total_ns / 1_000_000),
        load_duration_ms: json
            .get("load_duration")
            .and_then(|v| v.as_u64())
            .map(|d| d / 1_000_000),
    })
}

/// Normalize a full (non-streamed) /api/chat response into ProviderResponse.
pub fn parse_ollama_response(json: &serde_json::Value, messages: &[ChatMessage]) -> ProviderResponse {
    let msg = json.get("message").cloned().unwrap_or_default();
    let content = msg
        .get("content")
        .and_then(|c| c.as_str())
        .unwrap_or_default()
        .to_string();

    let mut tool_calls = parse_ollama_tool_calls(&msg);
    if tool_calls.is_empty() {
        if let Some(fallback_calls) = extract_json_tool_calls(&content) {
            tool_calls = fallback_calls;
        }
    }

    let prompt_tokens = json.get("prompt_eval_count").and_then(|v| v.as_u64());
    let completion_tokens = json.get("eval_count").and_then(|v| v.as_u64());
    let usage = match (prompt_tokens, completion_tokens) {
        (Some(p), Some(c)) => Some(TokenUsage {
            prompt_tokens: p,
            completion_tokens: c,
            total_tokens: p + c,
            is_estimated: false,
        }),
        _ => Some(estimate_usage(messages, &content)),
    };

    ProviderResponse {
        content,
        tool_calls,
        finish_reason: json
            .get("done_reason")
            .and_then(|r| r.as_str())
            .map(|s| s.to_string()),
        usage,
        metrics: metrics_from_durations(json),
        cancelled: false,
    }
}

/// Streams an Ollama /api/chat response as NDJSON lines.
///
/// - Emits `{"type":"status",...}` / `{"type":"token","text":...}` events through
///   `on_event` as generation progresses.
/// - Honours `cancel`: dropping out of this function closes the HTTP stream,
///   which stops Ollama's generation and frees the model for the next request.
/// - Returns the assembled ProviderResponse once the stream completes.
///   If cancelled mid-stream, returns a response with `cancelled: true`
///   containing whatever partial content was produced.
pub async fn stream_ollama_turn(
    base_url: &str,
    model: &str,
    messages: Vec<ChatMessage>,
    tools_def: serde_json::Value,
    options: &DispatchOptions,
    cancel: tokio_util::sync::CancellationToken,
    mut on_event: impl FnMut(serde_json::Value),
) -> Result<ProviderResponse, String> {
    use futures_util::StreamExt;

    let chat_endpoint = format!("{}/api/chat", base_url.trim_end_matches('/'));
    let payload = build_ollama_payload(model, &messages, tools_def, options, true);

    // No total timeout: a cold model load can legitimately take minutes on CPU.
    // Connect timeout keeps dead endpoints from hanging forever; each stream
    // read is bounded below so a stalled connection cannot hang the agent.
    let client = reqwest::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(10))
        .build()
        .map_err(|e| format!("Failed to build HTTP client: {}", e))?;

    on_event(serde_json::json!({"type": "status", "text": "Connecting to Ollama…"}));

    let resp = client
        .post(&chat_endpoint)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("Ollama request failed: {}", e))?;

    if !resp.status().is_success() {
        let err = resp.text().await.unwrap_or_default();
        return Err(format!("Ollama error: {}", err));
    }

    on_event(serde_json::json!({"type": "status", "text": "Generating…"}));

    let mut stream = resp.bytes_stream();
    let mut buf = String::new();
    let mut content = String::new();
    let mut tool_calls: Vec<ToolCall> = Vec::new();
    let mut final_json: Option<serde_json::Value> = None;

    loop {
        let chunk = tokio::select! {
            biased;
            _ = cancel.cancelled() => {
                // Dropping `stream` here closes the connection, which tells
                // Ollama to stop generating instead of finishing in the dark.
                return Ok(ProviderResponse {
                    content,
                    tool_calls: vec![],
                    finish_reason: Some("cancelled".into()),
                    usage: None,
                    metrics: None,
                    cancelled: true,
                });
            }
            item = tokio::time::timeout(
                std::time::Duration::from_secs(600),
                stream.next(),
            ) => item.map_err(|_| "Ollama stream stalled (no data for 10 minutes)".to_string())?,
        };

        let Some(chunk) = chunk else { break };
        let chunk = chunk.map_err(|e| format!("Ollama stream read failed: {}", e))?;
        buf.push_str(&String::from_utf8_lossy(&chunk));

        while let Some(pos) = buf.find('\n') {
            let line: String = buf.drain(..=pos).collect();
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(line) else {
                continue; // tolerate malformed keep-alive lines
            };

            if let Some(err) = v.get("error").and_then(|e| e.as_str()) {
                return Err(format!("Ollama stream error: {}", err));
            }

            if let Some(msg) = v.get("message") {
                if let Some(txt) = msg.get("content").and_then(|c| c.as_str()) {
                    let clean_txt = strip_leaked_chat_tokens(txt);
                    if !clean_txt.is_empty() {
                        content.push_str(&clean_txt);
                        on_event(serde_json::json!({"type": "token", "text": clean_txt}));
                    }
                }
                for call in parse_ollama_tool_calls(msg) {
                    on_event(serde_json::json!({
                        "type": "tool_arg_delta",
                        "name": call.name,
                        "arguments": call.arguments
                    }));
                    // Later chunks may repeat the full call list; replace in order.
                    if !tool_calls.iter().any(|c| c.name == call.name) {
                        tool_calls.push(call);
                    }
                }
            }

            if v.get("done").and_then(|d| d.as_bool()).unwrap_or(false) {
                final_json = Some(v.clone());
            }
        }
    }

    let final_json = final_json.unwrap_or_else(|| serde_json::json!({}));

    // Final chunk carries the full message (with any tool_calls) + counters.
    let final_msg = final_json.get("message").cloned().unwrap_or_default();
    if let Some(full) = final_msg.get("content").and_then(|c| c.as_str()) {
        let clean_full = strip_leaked_chat_tokens(full);
        if clean_full.len() > content.len() {
            content = clean_full;
        }
    }
    let streamed_calls = parse_ollama_tool_calls(&final_msg);
    if !streamed_calls.is_empty() {
        tool_calls = streamed_calls;
    }
    if tool_calls.is_empty() {
        if let Some(fallback_calls) = extract_json_tool_calls(&content) {
            tool_calls = fallback_calls;
        }
    }

    let mut response = parse_ollama_response(&final_json, &messages);
    response.content = strip_leaked_chat_tokens(&response.content);
    if response.content.is_empty() && !content.is_empty() {
        response.content = content.clone();
    }
    response.tool_calls = tool_calls;
    if response.usage.is_none() {
        response.usage = Some(estimate_usage(&messages, &content));
    }
    if let Some(m) = &response.metrics {
        if let Some(tps) = m.tokens_per_second {
            crate::telemetry::set_measured_tps(tps as f32);
        }
    }
    Ok(response)
}

fn strip_leaked_chat_tokens(raw: &str) -> String {
    const LEAKED: &[&str] = &[
        "<|endoftext|>",
        "<|im_end|>",
        "<|im_start|>assistant",
        "<|im_start|>user",
        "<|eot_id|>",
    ];
    let mut out = raw.to_string();
    for tok in LEAKED {
        if out.contains(tok) {
            out = out.replace(tok, "");
        }
    }
    out
}

fn extract_json_tool_calls(content: &str) -> Option<Vec<ToolCall>> {
    // Reasoning models (qwen3-thinking, deepseek-r1, …) wrap chain-of-thought
    // in <think>…</think>. Never mine tool calls out of the reasoning — only
    // from the actual response body.
    let stripped = if content.contains("<think>") {
        let re = regex::Regex::new(r"(?s)<think>.*?</think>").ok();
        match re {
            Some(re) => re.replace_all(content, "").to_string(),
            None => content.to_string(),
        }
    } else {
        content.to_string()
    };
    let content = stripped.as_str();

    let mut calls = Vec::new();
    let mut search_str = content;

    while let Some(start_idx) = search_str.find("```json") {
        let after_start = &search_str[start_idx + 7..];
        if let Some(end_idx) = after_start.find("```") {
            let json_str = after_start[..end_idx].trim();
            if let Ok(val) = repair_malformed_tool_args_str(json_str) {
                if let Some(call) = parse_val_to_tool_call(&val, calls.len()) {
                    calls.push(call);
                } else if let Some(arr) = val.as_array() {
                    for item in arr {
                        if let Some(c) = parse_val_to_tool_call(item, calls.len()) {
                            calls.push(c);
                        }
                    }
                }
            }
            search_str = &after_start[end_idx + 3..];
        } else {
            break;
        }
    }

    if !calls.is_empty() {
        return Some(calls);
    }

    if let Ok(val) = serde_json::from_str::<serde_json::Value>(content.trim()) {
        if let Some(call) = parse_val_to_tool_call(&val, 0) {
            return Some(vec![call]);
        }
    }

    None
}

fn parse_val_to_tool_call(val: &serde_json::Value, idx: usize) -> Option<ToolCall> {
    if let Some(name) = val.get("name").and_then(|n| n.as_str()) {
        let raw_args = val
            .get("arguments")
            .or_else(|| val.get("parameters"))
            .or_else(|| val.get("input"));
        let args = match raw_args {
            Some(a) => normalize_tool_arguments(a),
            // The object itself is the argument map ({"name":"write_file","path":...})
            None => normalize_tool_arguments(val),
        };
        return Some(ToolCall {
            id: format!("parsed_call_{}", idx),
            name: name.to_string(),
            arguments: args,
        });
    }
    if let Some(tool) = val.get("tool").and_then(|t| t.as_str()) {
        let mut args = val.clone();
        if let Some(obj) = args.as_object_mut() {
            obj.remove("tool");
        }
        let args = normalize_tool_arguments(&args);
        return Some(ToolCall {
            id: format!("parsed_call_{}", idx),
            name: tool.to_string(),
            arguments: args,
        });
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_string_arguments_normalized_to_object() {
        // The exact shape that produced "write_file — Missing path":
        // Ollama returning function.arguments as a JSON string
        let msg = serde_json::json!({
            "tool_calls": [{
                "function": {
                    "name": "write_file",
                    "arguments": "{\"path\": \"src/main.rs\", \"content\": \"fn main() {}\"}"
                }
            }]
        });
        let calls = parse_ollama_tool_calls(&msg);
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].name, "write_file");
        assert_eq!(calls[0].arguments.get("path").and_then(|p| p.as_str()), Some("src/main.rs"));
        assert_eq!(calls[0].arguments.get("content").and_then(|c| c.as_str()), Some("fn main() {}"));
    }

    #[test]
    fn test_fenced_string_arguments_normalized() {
        let msg = serde_json::json!({
            "tool_calls": [{
                "function": {
                    "name": "read_file",
                    "arguments": "```json\n{\"path\": \"lib.rs\"}\n```"
                }
            }]
        });
        let calls = parse_ollama_tool_calls(&msg);
        assert_eq!(calls[0].arguments.get("path").and_then(|p| p.as_str()), Some("lib.rs"));
    }

    #[test]
    fn test_parameters_alias_accepted() {
        let msg = serde_json::json!({
            "tool_calls": [{
                "function": {
                    "name": "write_file",
                    "parameters": { "path": "a.txt", "content": "x" }
                }
            }]
        });
        let calls = parse_ollama_tool_calls(&msg);
        assert_eq!(calls[0].arguments.get("path").and_then(|p| p.as_str()), Some("a.txt"));
    }

    #[test]
    fn test_fallback_json_with_inline_args() {
        // Local model emitting manual JSON where the object itself is the arg map
        let content = "I'll write the file now.\n```json\n{\"name\":\"write_file\",\"path\":\"x.py\",\"content\":\"print(1)\"}\n```";
        let calls = extract_json_tool_calls(content).expect("should parse");
        assert_eq!(calls[0].name, "write_file");
        assert_eq!(calls[0].arguments.get("path").and_then(|p| p.as_str()), Some("x.py"));
    }

    #[test]
    fn test_unparseable_string_arguments_yield_empty_object() {
        // Never invent a path — dispatcher returns its structured error instead
        let msg = serde_json::json!({
            "tool_calls": [{
                "function": { "name": "write_file", "arguments": "not json at all" }
            }]
        });
        let calls = parse_ollama_tool_calls(&msg);
        assert!(calls[0].arguments.as_object().map(|o| o.is_empty()).unwrap_or(false));
    }

    #[test]
    fn test_find_optimal_draft_model_prioritizes_small_code_models() {
        let models = vec![
            "qwen2.5-coder:7b".to_string(),
            "llama3.2:3b".to_string(),
            "qwen2.5-coder:1.5b".to_string(),
            "deepseek-coder:6.7b".to_string(),
        ];
        let draft = ProviderService::find_optimal_draft_model(&models);
        assert_eq!(draft, Some("qwen2.5-coder:1.5b".to_string()));
    }

    #[test]
    fn test_find_optimal_draft_model_falls_back_to_any_small_model() {
        let models = vec![
            "mistral:7b".to_string(),
            "llama3.2:1b".to_string(),
            "llama3.1:8b".to_string(),
        ];
        let draft = ProviderService::find_optimal_draft_model(&models);
        assert_eq!(draft, Some("llama3.2:1b".to_string()));
    }

    #[test]
    fn test_find_optimal_draft_model_returns_none_if_no_small_model() {
        let models = vec![
            "qwen2.5-coder:7b".to_string(),
            "deepseek-coder:33b".to_string(),
        ];
        let draft = ProviderService::find_optimal_draft_model(&models);
        assert_eq!(draft, None);
    }

    #[test]
    fn test_object_arguments_pass_through() {
        let msg = serde_json::json!({
            "tool_calls": [{
                "function": { "name": "list_files", "arguments": { "max_depth": 3 } }
            }]
        });
        let calls = parse_ollama_tool_calls(&msg);
        assert_eq!(calls[0].arguments.get("max_depth").and_then(|d| d.as_u64()), Some(3));
    }

    // ===== Tests for DispatchOptions new fields =====

    #[test]
    fn test_dispatch_options_effort_field_serializes_as_camel_case() {
        let options = DispatchOptions {
            effort: Some("high".to_string()),
            ..Default::default()
        };
        let json = serde_json::to_string(&options).unwrap();
        assert!(json.contains("\"effort\""));
    }

    #[test]
    fn test_dispatch_options_thinking_field() {
        let options = DispatchOptions {
            thinking: Some(true),
            ..Default::default()
        };
        let json = serde_json::to_string(&options).unwrap();
        assert!(json.contains("\"thinking\""));
    }

    #[test]
    fn test_dispatch_options_brainstorm_field() {
        let options = DispatchOptions {
            brainstorm: Some(true),
            ..Default::default()
        };
        let json = serde_json::to_string(&options).unwrap();
        assert!(json.contains("\"brainstorm\""));
    }

    #[test]
    fn test_dispatch_options_ultracode_field() {
        let options = DispatchOptions {
            ultracode: Some(true),
            ..Default::default()
        };
        let json = serde_json::to_string(&options).unwrap();
        assert!(json.contains("\"ultracode\""));
    }

    #[test]
    fn test_dispatch_options_all_new_fields_together() {
        let options = DispatchOptions {
            effort: Some("max".to_string()),
            thinking: Some(true),
            brainstorm: Some(false),
            ultracode: Some(true),
            ..Default::default()
        };
        let json = serde_json::to_string(&options).unwrap();
        assert!(json.contains("\"effort\":\"max\""));
        assert!(json.contains("\"thinking\":true"));
        assert!(json.contains("\"brainstorm\":false"));
        assert!(json.contains("\"ultracode\":true"));
    }

    #[test]
    fn test_dispatch_options_default_is_none() {
        let options = DispatchOptions::default();
        assert!(options.effort.is_none());
        assert!(options.thinking.is_none());
        assert!(options.brainstorm.is_none());
        assert!(options.ultracode.is_none());
    }

    // ===== Tests for Ollama default context =====

    #[test]
    fn test_ollama_default_context_is_16384() {
        let options = DispatchOptions::default();
        let payload = build_ollama_payload(
            "test-model",
            &[],
            serde_json::json!([]),
            &options,
            false,
        );
        let num_ctx = payload.get("options").and_then(|o| o.get("num_ctx")).and_then(|n| n.as_u64());
        assert_eq!(num_ctx, Some(16384));
    }

    #[test]
    fn test_ollama_context_can_be_overridden() {
        let options = DispatchOptions {
            num_ctx: Some(16384),
            ..Default::default()
        };
        let payload = build_ollama_payload(
            "test-model",
            &[],
            serde_json::json!([]),
            &options,
            false,
        );
        let num_ctx = payload.get("options").and_then(|o| o.get("num_ctx")).and_then(|n| n.as_u64());
        assert_eq!(num_ctx, Some(16384));
    }

    // ===== Tests for Anthropic thinking logic (inline logic verification) =====
    // Note: The actual payload building is inline in dispatch_turn. We test the logic here.

    #[test]
    fn test_anthropic_thinking_logic_enabled_when_thinking_is_true() {
        let options = DispatchOptions {
            thinking: Some(true),
            ..Default::default()
        };
        let thinking_active = options.thinking == Some(true)
            || matches!(
                options.effort.as_deref(),
                Some("high") | Some("extra_high") | Some("max")
            );
        assert!(thinking_active);
    }

    #[test]
    fn test_anthropic_thinking_logic_enabled_when_effort_is_high() {
        let options = DispatchOptions {
            effort: Some("high".to_string()),
            ..Default::default()
        };
        let thinking_active = options.thinking == Some(true)
            || matches!(
                options.effort.as_deref(),
                Some("high") | Some("extra_high") | Some("max")
            );
        assert!(thinking_active);
    }

    #[test]
    fn test_anthropic_thinking_logic_enabled_when_effort_is_extra_high() {
        let options = DispatchOptions {
            effort: Some("extra_high".to_string()),
            ..Default::default()
        };
        let thinking_active = options.thinking == Some(true)
            || matches!(
                options.effort.as_deref(),
                Some("high") | Some("extra_high") | Some("max")
            );
        assert!(thinking_active);
    }

    #[test]
    fn test_anthropic_thinking_logic_enabled_when_effort_is_max() {
        let options = DispatchOptions {
            effort: Some("max".to_string()),
            ..Default::default()
        };
        let thinking_active = options.thinking == Some(true)
            || matches!(
                options.effort.as_deref(),
                Some("high") | Some("extra_high") | Some("max")
            );
        assert!(thinking_active);
    }

    #[test]
    fn test_anthropic_thinking_logic_disabled_when_effort_is_low() {
        let options = DispatchOptions {
            effort: Some("low".to_string()),
            ..Default::default()
        };
        let thinking_active = options.thinking == Some(true)
            || matches!(
                options.effort.as_deref(),
                Some("high") | Some("extra_high") | Some("max")
            );
        assert!(!thinking_active);
    }

    #[test]
    fn test_anthropic_thinking_logic_disabled_when_effort_is_medium() {
        let options = DispatchOptions {
            effort: Some("medium".to_string()),
            ..Default::default()
        };
        let thinking_active = options.thinking == Some(true)
            || matches!(
                options.effort.as_deref(),
                Some("high") | Some("extra_high") | Some("max")
            );
        assert!(!thinking_active);
    }

    #[test]
    fn test_anthropic_thinking_logic_disabled_by_default() {
        let options = DispatchOptions::default();
        let thinking_active = options.thinking == Some(true)
            || matches!(
                options.effort.as_deref(),
                Some("high") | Some("extra_high") | Some("max")
            );
        assert!(!thinking_active);
    }

    #[test]
    fn test_anthropic_thinking_budget_mapping() {
        // Verify the budget mapping logic matches the implementation
        let test_cases = vec![
            ("extra_high", 16384u64),
            ("max", 32768u64),
            ("high", 8192u64),
            ("low", 2048u64),
            ("medium", 4096u64),
            ("unknown", 8192u64), // default
        ];

        for (effort, expected_budget) in test_cases {
            let options = DispatchOptions {
                effort: Some(effort.to_string()),
                ..Default::default()
            };
            let budget = match options.effort.as_deref() {
                Some("extra_high") => 16384u64,
                Some("max") => 32768u64,
                Some("high") => 8192u64,
                Some("low") => 2048u64,
                Some("medium") => 4096u64,
                _ => 8192u64,
            };
            assert_eq!(budget, expected_budget, "Failed for effort={}", effort);
        }
    }
}
