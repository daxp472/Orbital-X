use crate::{
    isolation::runner::SandboxStatus,
    mcp::config::{load_merged_config, workspace_mcp_config_path},
    policy::{AgentMode, PolicyEngine},
    portable::{DirWriteProbe, DiskSpaceInfo},
    skills::SkillService,
    AppState,
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::PathBuf;
use tauri::State;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorResult {
    pub timestamp: String,
    pub overall_status: String, // "healthy" | "degraded" | "unhealthy"
    pub checks: Vec<DoctorCheck>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorCheck {
    pub name: String,
    pub category: String,
    pub status: String, // "ok" | "warning" | "error" | "unavailable"
    pub message: String,
    pub details: Option<serde_json::Value>,
}

impl DoctorCheck {
    fn ok(name: &str, category: &str, message: &str) -> Self {
        Self {
            name: name.to_string(),
            category: category.to_string(),
            status: "ok".to_string(),
            message: message.to_string(),
            details: None,
        }
    }

    fn warning(name: &str, category: &str, message: &str) -> Self {
        Self {
            name: name.to_string(),
            category: category.to_string(),
            status: "warning".to_string(),
            message: message.to_string(),
            details: None,
        }
    }

    fn error(name: &str, category: &str, message: &str) -> Self {
        Self {
            name: name.to_string(),
            category: category.to_string(),
            status: "error".to_string(),
            message: message.to_string(),
            details: None,
        }
    }

    fn unavailable(name: &str, category: &str, message: &str) -> Self {
        Self {
            name: name.to_string(),
            category: category.to_string(),
            status: "unavailable".to_string(),
            message: message.to_string(),
            details: None,
        }
    }

    fn with_details(mut self, details: serde_json::Value) -> Self {
        self.details = Some(details);
        self
    }
}

fn current_workspace_root(state: &State<'_, AppState>) -> Option<PathBuf> {
    state.workspace.try_lock().ok().and_then(|w| w.get_root())
}

#[tauri::command]
pub async fn run_orbital_doctor(state: State<'_, AppState>) -> Result<DoctorResult, String> {
    let mut checks = Vec::new();
    let ws_root = current_workspace_root(&state);

    // 1. Provider / API Key Status
    checks.extend(check_providers(&state).await);

    // 2. LSP Status
    checks.extend(check_lsp(&state).await);

    // 3. MCP Config Validity
    checks.extend(check_mcp_config(&ws_root));

    // 4. Sandbox + PolicyEngine Mode
    checks.extend(check_sandbox_and_policy(&state).await);

    // 5. VFS Uncommitted Changes
    checks.extend(check_vfs(&state).await);

    // 6. Rules / Skill Syntax
    checks.extend(check_skills(&ws_root));

    // 7. RAM Context Spillover Pool
    checks.push(check_ram_cache(&state));

    // 8. Daily Diagnostic Logs & 7-Day Retention
    checks.push(check_daily_logs(&state));

    // 9. Portable USB Mode, Data-Directory Writeability & Disk Space
    checks.extend(check_portable_storage(&state).await);

    // Compute overall status
    let has_error = checks.iter().any(|c| c.status == "error");
    let has_warning = checks.iter().any(|c| c.status == "warning");
    let overall_status = if has_error {
        "unhealthy"
    } else if has_warning {
        "degraded"
    } else {
        "healthy"
    };

    Ok(DoctorResult {
        timestamp: chrono::Local::now().to_rfc3339(),
        overall_status: overall_status.to_string(),
        checks,
    })
}

async fn check_providers(_state: &State<'_, AppState>) -> Vec<DoctorCheck> {
    let mut checks = Vec::new();

    // Anthropic
    let anthropic_key = std::env::var("ANTHROPIC_API_KEY").ok().filter(|s| !s.trim().is_empty());
    if anthropic_key.is_some() {
        checks.push(DoctorCheck::ok(
            "anthropic_key",
            "providers",
            "ANTHROPIC_API_KEY is set",
        ));
    } else {
        checks.push(DoctorCheck::warning(
            "anthropic_key",
            "providers",
            "ANTHROPIC_API_KEY not set (required for Anthropic models)",
        ));
    }

    // OpenAI
    let openai_key = std::env::var("OPENAI_API_KEY").ok().filter(|s| !s.trim().is_empty());
    if openai_key.is_some() {
        checks.push(DoctorCheck::ok(
            "openai_key",
            "providers",
            "OPENAI_API_KEY is set",
        ));
    } else {
        checks.push(DoctorCheck::warning(
            "openai_key",
            "providers",
            "OPENAI_API_KEY not set (required for OpenAI models)",
        ));
    }

    // Gemini
    let gemini_key = std::env::var("GEMINI_API_KEY").ok().filter(|s| !s.trim().is_empty());
    if gemini_key.is_some() {
        checks.push(DoctorCheck::ok(
            "gemini_key",
            "providers",
            "GEMINI_API_KEY is set",
        ));
    } else {
        checks.push(DoctorCheck::warning(
            "gemini_key",
            "providers",
            "GEMINI_API_KEY not set (required for Gemini models)",
        ));
    }

    // Ollama connectivity test
    match test_ollama_connection().await {
        Ok(models) => {
            checks.push(DoctorCheck::ok(
                "ollama_connection",
                "providers",
                &format!("Ollama reachable at http://127.0.0.1:11434 ({} models)", models.len()),
            ).with_details(serde_json::json!({"models": models})));
        }
        Err(e) => {
            checks.push(DoctorCheck::unavailable(
                "ollama_connection",
                "providers",
                &format!("Ollama not reachable: {}", e),
            ));
        }
    }

    checks
}

async fn test_ollama_connection() -> Result<Vec<String>, String> {
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(3))
        .connect_timeout(std::time::Duration::from_secs(2))
        .build()
        .map_err(|e| e.to_string())?;

    let resp = client
        .get("http://127.0.0.1:11434/api/tags")
        .send()
        .await
        .map_err(|e| format!("Connection failed: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status()));
    }

    let json: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let mut models = Vec::new();
    if let Some(list) = json.get("models").and_then(|m| m.as_array()) {
        for m in list {
            if let Some(name) = m.get("name").and_then(|n| n.as_str()) {
                models.push(name.to_string());
            } else if let Some(model) = m.get("model").and_then(|n| n.as_str()) {
                models.push(model.to_string());
            }
        }
    }
    Ok(models)
}

async fn check_lsp(state: &State<'_, AppState>) -> Vec<DoctorCheck> {
    let mut checks = Vec::new();
    let lsp_manager = state.lsp_manager.clone();
    let statuses = lsp_manager.list_statuses();

    if statuses.is_empty() {
        checks.push(DoctorCheck::warning(
            "lsp_servers",
            "lsp",
            "No LSP servers detected for current workspace",
        ));
        return checks;
    }

    for status in statuses {
        let check_status = match status.status.as_str() {
            "ready" => "ok",
            "idle" | "starting" => "warning",
            "unavailable" | "error" => "error",
            _ => "warning",
        };

        let message = match status.status.as_str() {
            "ready" => format!("{} is ready ({} open docs, {} diagnostics)", status.server_name, status.open_documents, status.diagnostic_count),
            "idle" => format!("{} is idle", status.server_name),
            "starting" => format!("{} is starting...", status.server_name),
            "unavailable" => format!("{} is unavailable: {}", status.server_name, status.error.clone().unwrap_or_else(|| "Unknown error".to_string())),
            "error" => format!("{} error: {}", status.server_name, status.error.clone().unwrap_or_else(|| "Unknown error".to_string())),
            _ => format!("{} status: {}", status.server_name, status.status),
        };

        let check = match check_status {
            "ok" => DoctorCheck::ok(&format!("lsp_{}", status.server_name), "lsp", &message),
            "warning" => DoctorCheck::warning(&format!("lsp_{}", status.server_name), "lsp", &message),
            "error" => DoctorCheck::error(&format!("lsp_{}", status.server_name), "lsp", &message),
            _ => DoctorCheck::warning(&format!("lsp_{}", status.server_name), "lsp", &message),
        };

        checks.push(check.with_details(serde_json::json!({
            "language": format!("{:?}", status.language),
            "server_name": status.server_name,
            "command": status.command,
            "status": status.status,
            "error": status.error,
            "open_documents": status.open_documents,
            "diagnostic_count": status.diagnostic_count,
        })));
    }

    checks
}

fn check_mcp_config(ws_root: &Option<PathBuf>) -> Vec<DoctorCheck> {
    let mut checks = Vec::new();

    // Global MCP config
    let global_path = crate::mcp::config::global_mcp_config_path();
    let global_config = load_merged_config(None);

    if global_config.mcp_servers.is_empty() {
        checks.push(DoctorCheck::warning(
            "mcp_global_config",
            "mcp",
            "No global MCP servers configured",
        ));
    } else {
        let mut server_details = Vec::new();
        for (name, cfg) in &global_config.mcp_servers {
            let status = if cfg.disabled { "disabled" } else { "configured" };
            server_details.push(serde_json::json!({
                "name": name,
                "transport": format!("{:?}", cfg.resolved_transport()),
                "status": status,
                "auto_approve": cfg.auto_approve,
            }));
        }
        checks.push(DoctorCheck::ok(
            "mcp_global_config",
            "mcp",
            &format!("{} global MCP server(s) configured", global_config.mcp_servers.len()),
        ).with_details(serde_json::json!({"servers": server_details})));
    }

    // Workspace MCP config
    if let Some(root) = ws_root {
        let ws_path = workspace_mcp_config_path(root);
        if ws_path.exists() {
            let ws_config = load_merged_config(Some(root));
            let mut server_details = Vec::new();
            for (name, cfg) in &ws_config.mcp_servers {
                let status = if cfg.disabled { "disabled" } else { "configured" };
                server_details.push(serde_json::json!({
                    "name": name,
                    "transport": format!("{:?}", cfg.resolved_transport()),
                    "status": status,
                    "auto_approve": cfg.auto_approve,
                }));
            }
            checks.push(DoctorCheck::ok(
                "mcp_workspace_config",
                "mcp",
                &format!("{} workspace MCP server(s) configured", ws_config.mcp_servers.len()),
            ).with_details(serde_json::json!({"servers": server_details})));
        } else {
            checks.push(DoctorCheck::ok(
                "mcp_workspace_config",
                "mcp",
                "No workspace MCP config (optional)",
            ));
        }
    }

    // Validate JSON syntax of config files
    for (label, path) in [
        ("global", global_path),
        ("workspace", ws_root.as_ref().map(|p: &PathBuf| workspace_mcp_config_path(p.as_path())).unwrap_or_default()),
    ] {
        if path.exists() {
            let content = std::fs::read_to_string(&path).unwrap_or_default();
            if let Err(e) = serde_json::from_str::<serde_json::Value>(&content) {
                checks.push(DoctorCheck::error(
                    &format!("mcp_{}_config_syntax", label),
                    "mcp",
                    &format!("{} MCP config has invalid JSON: {}", label, e),
                ));
            }
        }
    }

    checks
}

async fn check_sandbox_and_policy(state: &State<'_, AppState>) -> Vec<DoctorCheck> {
    let mut checks = Vec::new();

    // Agent mode
    let mode = state.active_mode.try_read().map(|g| *g).unwrap_or(AgentMode::Dev);
    checks.push(DoctorCheck::ok(
        "agent_mode",
        "policy",
        &format!("Active mode: {:?}", mode),
    ).with_details(serde_json::json!({"mode": format!("{:?}", mode)})));

    // Sandbox status
    let iso_engine = state.isolation_engine.try_read().ok().and_then(|g| g.as_ref().cloned());
    if let Some(engine) = iso_engine {
        let sandbox_status: SandboxStatus = engine.get_status().await;
        checks.push(DoctorCheck::ok(
            "sandbox_status",
            "policy",
            &format!("Sandbox active: {} ({} MB max memory, {}% CPU, {} max processes, {} staged files)",
                sandbox_status.platform,
                sandbox_status.max_memory_mb,
                sandbox_status.max_cpu_percent,
                sandbox_status.max_active_processes,
                sandbox_status.active_staging_files),
        ).with_details(serde_json::json!({
            "is_active": sandbox_status.is_active,
            "platform": sandbox_status.platform,
            "max_memory_mb": sandbox_status.max_memory_mb,
            "max_cpu_percent": sandbox_status.max_cpu_percent,
            "max_active_processes": sandbox_status.max_active_processes,
            "active_staging_files": sandbox_status.active_staging_files,
        })));
    } else {
        checks.push(DoctorCheck::unavailable(
            "sandbox_status",
            "policy",
            "Isolation engine not initialized",
        ));
    }

    // Check PolicyEngine behavior for current mode
    let test_tools = vec!["read_file", "write_file", "run_command", "delete_file"];
    let mut policy_details = HashMap::new();
    for tool in test_tools {
        let dec = PolicyEngine::evaluate(mode, tool, "test", false);
        policy_details.insert(tool.to_string(), serde_json::json!({
            "allowed": dec.allowed,
            "requires_approval": dec.requires_approval,
            "risk": format!("{:?}", dec.risk),
            "reason": dec.reason,
        }));
    }
    checks.push(DoctorCheck::ok(
        "policy_evaluation",
        "policy",
        &format!("PolicyEngine evaluated for {:?} mode", mode),
    ).with_details(serde_json::json!({"tool_decisions": policy_details})));

    checks
}

async fn check_vfs(state: &State<'_, AppState>) -> Vec<DoctorCheck> {
    let mut checks = Vec::new();

    let vfs_engine = state.vfs.try_read().ok().and_then(|g| g.as_ref().cloned());
    if let Some(vfs) = vfs_engine {
        let status = vfs.get_status().await;
        if status.dirty_count > 0 {
            checks.push(DoctorCheck::warning(
                "vfs_uncommitted_changes",
                "vfs",
                &format!("{} uncommitted file(s) in VFS shadow layer", status.dirty_count),
            ).with_details(serde_json::json!({
                "dirty_count": status.dirty_count,
                "dirty_files": status.dirty_files,
                "checkpoint_count": status.checkpoint_count,
            })));
        } else {
            checks.push(DoctorCheck::ok(
                "vfs_uncommitted_changes",
                "vfs",
                "No uncommitted changes in VFS shadow layer",
            ).with_details(serde_json::json!({
                "dirty_count": 0,
                "checkpoint_count": status.checkpoint_count,
            })));
        }
    } else {
        checks.push(DoctorCheck::unavailable(
            "vfs_uncommitted_changes",
            "vfs",
            "VFS engine not initialized",
        ));
    }

    checks
}

fn check_skills(ws_root: &Option<PathBuf>) -> Vec<DoctorCheck> {
    let mut checks = Vec::new();

    let skills = SkillService::list(ws_root.as_deref());
    if skills.is_empty() {
        checks.push(DoctorCheck::warning(
            "skills_loaded",
            "skills",
            "No skills loaded (workspace agent.md, .orbital/skills/*, or global skills)",
        ));
    } else {
        let mut skill_details = Vec::new();
        let mut parse_errors = 0;
        for skill in &skills {
            let id = skill["id"].as_str().unwrap_or("unknown").to_string();
            let name = skill["name"].as_str().unwrap_or("unnamed").to_string();
            let scope = skill["scope"].as_str().unwrap_or("unknown").to_string();
            let enabled = skill["enabled"].as_bool().unwrap_or(true);

            // Try to read the full skill to validate syntax
            let read_result = SkillService::read(&id, ws_root.as_deref());
            let has_body = read_result.is_ok() && read_result.as_ref().map(|v| v["body"].as_str().unwrap_or("").len() > 0).unwrap_or(false);
            let parse_ok = read_result.is_ok();

            if !parse_ok {
                parse_errors += 1;
            }

            skill_details.push(serde_json::json!({
                "id": id,
                "name": name,
                "scope": scope,
                "enabled": enabled,
                "parse_ok": parse_ok,
                "has_body": has_body,
            }));
        }

        if parse_errors > 0 {
            checks.push(DoctorCheck::error(
                "skills_syntax",
                "skills",
                &format!("{} skill(s) have syntax/parse errors", parse_errors),
            ).with_details(serde_json::json!({"skills": skill_details})));
        } else {
            checks.push(DoctorCheck::ok(
                "skills_syntax",
                "skills",
                &format!("All {} skill(s) parse successfully", skills.len()),
            ).with_details(serde_json::json!({"skills": skill_details})));
        }
    }

    // Validate SKILL.md frontmatter for all discovered skills
    let mut frontmatter_errors = 0;
    let mut total_skills = 0;

    // Check workspace skills
    if let Some(root) = ws_root {
        let ws_skills_dir = root.join(".orbital").join("skills");
        if let Ok(entries) = std::fs::read_dir(&ws_skills_dir) {
            for entry in entries.filter_map(|e| e.ok()) {
                if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    total_skills += 1;
                    let skill_md = entry.path().join("SKILL.md");
                    if skill_md.exists() {
                        let content = std::fs::read_to_string(&skill_md).unwrap_or_default();
                        if !validate_skill_frontmatter(&content) {
                            frontmatter_errors += 1;
                        }
                    }
                }
            }
        }
    }

    // Check global skills
    let global_skills_dir = crate::portable::orbital_data_dir().join("skills");
    if let Ok(entries) = std::fs::read_dir(&global_skills_dir) {
        for entry in entries.filter_map(|e| e.ok()) {
            if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                total_skills += 1;
                let skill_md = entry.path().join("SKILL.md");
                if skill_md.exists() {
                    let content = std::fs::read_to_string(&skill_md).unwrap_or_default();
                    if !validate_skill_frontmatter(&content) {
                        frontmatter_errors += 1;
                    }
                }
            }
        }
    }

    if frontmatter_errors > 0 {
        checks.push(DoctorCheck::error(
            "skills_frontmatter",
            "skills",
            &format!("{} of {} skill(s) have invalid YAML frontmatter", frontmatter_errors, total_skills),
        ));
    } else if total_skills > 0 {
        checks.push(DoctorCheck::ok(
            "skills_frontmatter",
            "skills",
            &format!("All {} skill(s) have valid YAML frontmatter", total_skills),
        ));
    }

    checks
}

fn validate_skill_frontmatter(content: &str) -> bool {
    let trimmed = content.trim_start();
    let rest = match trimmed.strip_prefix("---") {
        Some(r) => r,
        None => return false, // No frontmatter start
    };
    let end = match rest.find("\n---") {
        Some(e) => e,
        None => return false, // No frontmatter end
    };
    let frontmatter = &rest[..end];

    // Check for required fields
    let has_name = frontmatter.lines().any(|l| l.trim().starts_with("name:"));
    let has_description = frontmatter.lines().any(|l| l.trim().starts_with("description:"));
    let has_when_to_use = frontmatter.lines().any(|l| l.trim().starts_with("whenToUse:"))
        || frontmatter.lines().any(|l| l.trim().starts_with("when_to_use:"));

    has_name && has_description && has_when_to_use
}

fn check_ram_cache(state: &State<'_, AppState>) -> DoctorCheck {
    let ram = crate::commands::system::get_system_ram_info().ok();
    let stats = state.context_cache.try_read().ok().map(|s| s.stats());
    match (ram, stats) {
        (Some(r), Some(st)) => {
            if st.enabled {
                let used_label = if st.used_bytes < 1024 * 1024 {
                    format!("{:.1} KB", (st.used_bytes as f64) / 1024.0)
                } else {
                    format!("{:.1} MB", st.used_mb)
                };
                DoctorCheck::ok(
                    "ram_context_pool",
                    "memory",
                    &format!(
                        "Active ({} GB alloc: {} / {} MB used, {} chunks, {} hits, {} tok saved · {:.1} GB system RAM)",
                        st.alloc_gb, used_label, st.budget_mb, st.chunk_count, st.recall_hits, st.tokens_saved_from_vram, r.total_ram_gb
                    ),
                )
            } else if r.total_ram_gb >= 20.0 {
                DoctorCheck::warning(
                    "ram_context_pool",
                    "memory",
                    &format!(
                        "Disabled ({:.1} GB system RAM detected — {} GB pool recommended in Settings → Performance/Memory)",
                        r.total_ram_gb, r.recommended_pool_gb
                    ),
                )
            } else {
                DoctorCheck::ok(
                    "ram_context_pool",
                    "memory",
                    &format!("Disabled ({:.1} GB system RAM detected)", r.total_ram_gb),
                )
            }
        }
        _ => DoctorCheck::warning("ram_context_pool", "memory", "RAM context pool stats unavailable"),
    }
}

fn check_daily_logs(state: &State<'_, AppState>) -> DoctorCheck {
    match state.daily_logger.try_lock() {
        Ok(dlog) => {
            let st = dlog.status();
            let details = serde_json::json!({
                "logs_root_dir": st.logs_root_dir,
                "today_dir": st.today_dir,
                "crash_logs_dir": st.crash_logs_dir,
                "agentic_log_path": st.agentic_log_path,
                "app_audit_log_path": st.app_audit_log_path,
                "retention_days": st.retention_days,
                "last_cleanup_removed": st.last_cleanup_removed,
                "writable": st.writable,
            });
            if st.writable {
                DoctorCheck::ok(
                    "daily_logs_retention",
                    "diagnostics",
                    &format!(
                        "Active ({}, {}-day retention; crash-logs preserved)",
                        st.today_dir, st.retention_days
                    ),
                )
                .with_details(details)
            } else {
                DoctorCheck::warning(
                    "daily_logs_retention",
                    "diagnostics",
                    &format!("Daily logs directory not writable: {}", st.today_dir),
                )
                .with_details(details)
            }
        }
        Err(_) => DoctorCheck::warning(
            "daily_logs_retention",
            "diagnostics",
            "Daily logs lock busy — skipped non-blocking check",
        ),
    }
}

/// Below this much free space on the data drive, `/doctor` reports a warning.
const DISK_SPACE_WARN_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB
/// Below this much free space on the data drive, `/doctor` reports an error.
const DISK_SPACE_ERROR_BYTES: u64 = 200 * 1024 * 1024; // 200 MiB

/// Raw facts gathered off the async runtime for the portable/storage checks.
struct PortableStorageFacts {
    is_portable: bool,
    lock_active: bool,
    data_dir: DirWriteProbe,
    crash_logs_dir: DirWriteProbe,
    disk: Option<DiskSpaceInfo>,
}

async fn check_portable_storage(state: &State<'_, AppState>) -> Vec<DoctorCheck> {
    // Prefer the crash-log directory the logger is actually using; fall back to the default.
    let crash_logs_dir = state
        .daily_logger
        .try_lock()
        .ok()
        .map(|dlog| PathBuf::from(dlog.status().crash_logs_dir))
        .filter(|p| !p.as_os_str().is_empty());

    // File-system probes and disk enumeration can stall on slow or detached USB drives,
    // so run them on the blocking pool instead of the async runtime.
    let facts = tokio::task::spawn_blocking(move || {
        let status = crate::portable::get_status();
        let data_dir = PathBuf::from(&status.data_dir);
        let crash_dir = crash_logs_dir.unwrap_or_else(|| {
            crate::commands::system::orbital_core_dir().join("crash-logs")
        });
        PortableStorageFacts {
            is_portable: status.is_portable,
            lock_active: status.lock_active,
            data_dir: crate::portable::probe_dir_writable(&data_dir),
            crash_logs_dir: crate::portable::probe_dir_writable(&crash_dir),
            disk: crate::portable::disk_space_for(&data_dir),
        }
    })
    .await;

    match facts {
        Ok(facts) => build_portable_storage_checks(&facts),
        Err(e) => vec![DoctorCheck::warning(
            "portable_mode",
            "storage",
            &format!("Storage diagnostics could not run: {}", e),
        )],
    }
}

fn build_portable_storage_checks(facts: &PortableStorageFacts) -> Vec<DoctorCheck> {
    let mut checks = Vec::new();

    // Portable USB mode
    let removable = facts.disk.as_ref().map(|d| d.is_removable);
    let mode_details = serde_json::json!({
        "is_portable": facts.is_portable,
        "data_dir": facts.data_dir.path,
        "lock_active": facts.lock_active,
        "removable_drive": removable,
        "host_platform": std::env::consts::OS,
        "host_arch": std::env::consts::ARCH,
    });
    let mode_check = if facts.is_portable {
        let drive = match removable {
            Some(true) => "removable drive",
            Some(false) => "fixed drive",
            None => "unknown drive",
        };
        DoctorCheck::ok(
            "portable_mode",
            "storage",
            &format!("Portable USB mode active ({}, data at {})", drive, facts.data_dir.path),
        )
    } else {
        DoctorCheck::ok(
            "portable_mode",
            "storage",
            &format!("Standard install mode (data at {})", facts.data_dir.path),
        )
    };
    checks.push(mode_check.with_details(mode_details));

    // Data directory writeability
    let data_details = serde_json::to_value(&facts.data_dir).unwrap_or(serde_json::Value::Null);
    let data_check = if facts.data_dir.writable {
        DoctorCheck::ok("data_dir_writable", "storage", "Data directory is writable")
    } else if !facts.data_dir.exists && !facts.is_portable {
        DoctorCheck::warning(
            "data_dir_writable",
            "storage",
            &format!("Data directory does not exist yet: {}", facts.data_dir.path),
        )
    } else {
        DoctorCheck::error(
            "data_dir_writable",
            "storage",
            &format!(
                "Data directory is not writable ({}): settings, memory and sessions cannot be saved",
                facts.data_dir.error.as_deref().unwrap_or("unknown error")
            ),
        )
    };
    checks.push(data_check.with_details(data_details));

    // Crash-log directory writeability
    let crash_details = serde_json::to_value(&facts.crash_logs_dir).unwrap_or(serde_json::Value::Null);
    let crash_check = if facts.crash_logs_dir.writable {
        DoctorCheck::ok("crash_logs_writable", "storage", "Crash-log directory is writable")
    } else {
        DoctorCheck::warning(
            "crash_logs_writable",
            "storage",
            &format!(
                "Crash-log directory is not writable ({}): crash reports will be lost",
                facts.crash_logs_dir.error.as_deref().unwrap_or("unknown error")
            ),
        )
    };
    checks.push(crash_check.with_details(crash_details));

    // Free disk space on the data drive
    let disk_check = match &facts.disk {
        Some(disk) => {
            let message = format!(
                "{} free of {} on {}",
                format_bytes(disk.available_bytes),
                format_bytes(disk.total_bytes),
                disk.mount_point
            );
            let check = if disk.available_bytes < DISK_SPACE_ERROR_BYTES {
                DoctorCheck::error("disk_space", "storage", &format!("Critically low disk space: {}", message))
            } else if disk.available_bytes < DISK_SPACE_WARN_BYTES {
                DoctorCheck::warning("disk_space", "storage", &format!("Low disk space: {}", message))
            } else {
                DoctorCheck::ok("disk_space", "storage", &message)
            };
            check.with_details(serde_json::to_value(disk).unwrap_or(serde_json::Value::Null))
        }
        None => DoctorCheck::unavailable(
            "disk_space",
            "storage",
            "Could not determine free space for the data directory's drive",
        ),
    };
    checks.push(disk_check);

    checks
}

fn format_bytes(bytes: u64) -> String {
    const GIB: f64 = 1024.0 * 1024.0 * 1024.0;
    const MIB: f64 = 1024.0 * 1024.0;
    let b = bytes as f64;
    if b >= GIB {
        format!("{:.1} GB", b / GIB)
    } else {
        format!("{:.0} MB", b / MIB)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_skill_frontmatter_valid() {
        let content = r#"---
name: Test Skill
description: A test skill
whenToUse: For testing
---
Body content"#;
        assert!(validate_skill_frontmatter(content));
    }

    #[test]
    fn test_validate_skill_frontmatter_missing_fields() {
        let content = r#"---
name: Test Skill
---
Body content"#;
        assert!(!validate_skill_frontmatter(content));
    }

    #[test]
    fn test_validate_skill_frontmatter_no_frontmatter() {
        let content = "Just body content";
        assert!(!validate_skill_frontmatter(content));
    }

    fn probe(writable: bool, exists: bool) -> DirWriteProbe {
        DirWriteProbe {
            path: "/data/.orbital".into(),
            exists,
            writable,
            error: if writable { None } else { Some("Read-only file system".into()) },
        }
    }

    fn disk(available_bytes: u64, is_removable: bool) -> Option<DiskSpaceInfo> {
        Some(DiskSpaceInfo {
            mount_point: "/data".into(),
            available_bytes,
            total_bytes: 64 * 1024 * 1024 * 1024,
            is_removable,
        })
    }

    fn find<'a>(checks: &'a [DoctorCheck], name: &str) -> &'a DoctorCheck {
        checks.iter().find(|c| c.name == name).expect("check present")
    }

    #[test]
    fn test_portable_storage_all_healthy() {
        let facts = PortableStorageFacts {
            is_portable: true,
            lock_active: true,
            data_dir: probe(true, true),
            crash_logs_dir: probe(true, true),
            disk: disk(10 * DISK_SPACE_WARN_BYTES, true),
        };
        let checks = build_portable_storage_checks(&facts);
        assert_eq!(checks.len(), 4);
        assert!(checks.iter().all(|c| c.status == "ok" && c.category == "storage"));
        assert!(find(&checks, "portable_mode").message.contains("Portable USB mode active (removable drive"));
    }

    #[test]
    fn test_portable_storage_read_only_portable_drive_is_error() {
        let facts = PortableStorageFacts {
            is_portable: true,
            lock_active: false,
            data_dir: probe(false, true),
            crash_logs_dir: probe(false, true),
            disk: disk(10 * DISK_SPACE_WARN_BYTES, true),
        };
        let checks = build_portable_storage_checks(&facts);
        assert_eq!(find(&checks, "data_dir_writable").status, "error");
        assert!(find(&checks, "data_dir_writable").message.contains("Read-only file system"));
        assert_eq!(find(&checks, "crash_logs_writable").status, "warning");
    }

    #[test]
    fn test_portable_storage_missing_data_dir_in_standard_mode_is_warning() {
        let facts = PortableStorageFacts {
            is_portable: false,
            lock_active: false,
            data_dir: probe(false, false),
            crash_logs_dir: probe(true, true),
            disk: disk(10 * DISK_SPACE_WARN_BYTES, false),
        };
        let checks = build_portable_storage_checks(&facts);
        assert!(find(&checks, "portable_mode").message.starts_with("Standard install mode"));
        assert_eq!(find(&checks, "data_dir_writable").status, "warning");
    }

    #[test]
    fn test_portable_storage_disk_space_thresholds() {
        let status_for = |available: u64| {
            let facts = PortableStorageFacts {
                is_portable: false,
                lock_active: false,
                data_dir: probe(true, true),
                crash_logs_dir: probe(true, true),
                disk: disk(available, false),
            };
            find(&build_portable_storage_checks(&facts), "disk_space").status.clone()
        };
        assert_eq!(status_for(DISK_SPACE_WARN_BYTES), "ok");
        assert_eq!(status_for(DISK_SPACE_WARN_BYTES - 1), "warning");
        assert_eq!(status_for(DISK_SPACE_ERROR_BYTES - 1), "error");
    }

    #[test]
    fn test_portable_storage_unknown_disk_is_unavailable() {
        let facts = PortableStorageFacts {
            is_portable: true,
            lock_active: false,
            data_dir: probe(true, true),
            crash_logs_dir: probe(true, true),
            disk: None,
        };
        let checks = build_portable_storage_checks(&facts);
        assert_eq!(find(&checks, "disk_space").status, "unavailable");
        assert!(find(&checks, "portable_mode").message.contains("unknown drive"));
    }

    #[test]
    fn test_format_bytes() {
        assert_eq!(format_bytes(512 * 1024 * 1024), "512 MB");
        assert_eq!(format_bytes(3 * 1024 * 1024 * 1024), "3.0 GB");
    }

    #[test]
    fn test_doctor_check_creation() {
        let check = DoctorCheck::ok("test", "category", "message");
        assert_eq!(check.status, "ok");
        assert_eq!(check.name, "test");
        assert_eq!(check.category, "category");
        assert_eq!(check.message, "message");
    }
}
