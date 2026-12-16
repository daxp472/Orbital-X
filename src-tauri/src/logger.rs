use chrono::{Local, NaiveDate};
use serde::{Deserialize, Serialize};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const MAX_RETENTION_DAYS: i64 = 7;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DailyLogStatus {
    pub logs_root_dir: String,
    pub today_dir: String,
    pub crash_logs_dir: String,
    pub agentic_log_path: String,
    pub app_audit_log_path: String,
    pub retention_days: i64,
    pub last_cleanup_removed: usize,
    pub writable: bool,
    pub buffered_bytes: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AgenticLogEntry {
    pub event_type: String,
    pub interaction_type: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub mode: Option<String>,
    pub num_ctx: Option<u64>,
    pub flags: Option<String>,
    pub prompt_summary: Option<String>,
    pub vram_percent: Option<f64>,
    pub ram_used_mb: Option<f64>,
    pub ram_hits: Option<u64>,
    pub finish_reason: Option<String>,
    pub tokens_in: Option<u64>,
    pub tokens_out: Option<u64>,
    pub tok_per_sec: Option<f64>,
    pub protocol: Option<String>,
    pub tool_calls_summary: Option<String>,
    pub xml_blocks_count: Option<usize>,
    pub tool_name: Option<String>,
    pub target_path: Option<String>,
    pub policy_decision: Option<String>,
    pub task_id: Option<String>,
    pub task_title: Option<String>,
    pub old_status: Option<String>,
    pub new_status: Option<String>,
    pub outcome: Option<String>,
    pub error: Option<String>,
    pub details: Option<String>,
}

pub struct DailyLogManager {
    logs_root: PathBuf,
    crash_logs_dir: PathBuf,
    current_date: String,
    session_time_tag: String,
    agentic_buf: String,
    audit_buf: String,
    last_cleanup_removed: usize,
    writable: bool,
}

impl DailyLogManager {
    pub fn new(logs_root: PathBuf, crash_logs_dir: PathBuf) -> Self {
        let now = Local::now();
        let current_date = now.format("%Y-%m-%d").to_string();
        let session_time_tag = now.format("%H-%M-%S").to_string();
        let today_dir = logs_root.join(&current_date);
        let writable = fs::create_dir_all(&today_dir).is_ok();

        let mut mgr = Self {
            logs_root,
            crash_logs_dir,
            current_date,
            session_time_tag,
            agentic_buf: String::with_capacity(4096),
            audit_buf: String::with_capacity(4096),
            last_cleanup_removed: 0,
            writable,
        };

        let header = format!(
            "========================================================================\n\
             Orbital X Diagnostic Log — Started {} {}\n\
             ========================================================================\n",
            mgr.current_date, mgr.session_time_tag
        );
        mgr.agentic_buf.push_str(&header);
        mgr.audit_buf.push_str(&header);
        mgr.last_cleanup_removed = mgr.cleanup_expired_daily_logs();
        mgr.flush_all();
        mgr
    }

    pub fn today_dir(&self) -> PathBuf {
        self.logs_root.join(&self.current_date)
    }

    pub fn agentic_log_path(&self) -> PathBuf {
        self.today_dir()
            .join(format!("agentic_{}.txt", self.session_time_tag))
    }

    pub fn app_audit_log_path(&self) -> PathBuf {
        self.today_dir()
            .join(format!("app_audit_{}.txt", self.session_time_tag))
    }

    /// Dynamically rolls over to a new YYYY-MM-DD subfolder if the local clock crosses midnight.
    fn ensure_current_date(&mut self) {
        let now = Local::now();
        let today = now.format("%Y-%m-%d").to_string();
        if today != self.current_date {
            self.flush_all();
            self.current_date = today;
            self.session_time_tag = now.format("%H-%M-%S").to_string();
            let dir = self.today_dir();
            self.writable = fs::create_dir_all(&dir).is_ok();
            let rollover = format!(
                "========================================================================\n\
                 Orbital X Daily Rollover — {} {}\n\
                 ========================================================================\n",
                self.current_date, self.session_time_tag
            );
            self.agentic_buf.push_str(&rollover);
            self.audit_buf.push_str(&rollover);
        } else if !self.today_dir().exists() {
            self.writable = fs::create_dir_all(self.today_dir()).is_ok();
        }
    }

    pub fn log_agentic(&mut self, entry: AgenticLogEntry, flush_immediately: bool) {
        self.ensure_current_date();
        let ts = Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        let mut lines = Vec::new();
        lines.push(format!("[{}] [AGENTIC:{}]", ts, entry.event_type));

        if entry.interaction_type.is_some()
            || entry.provider.is_some()
            || entry.model.is_some()
            || entry.mode.is_some()
            || entry.num_ctx.is_some()
        {
            lines.push(format!(
                "  Type: {} | Mode: {} | Provider: {} | Model: {} | numCtx: {} | Flags: {}",
                entry.interaction_type.as_deref().unwrap_or("-"),
                entry.mode.as_deref().unwrap_or("-"),
                entry.provider.as_deref().unwrap_or("-"),
                entry.model.as_deref().unwrap_or("-"),
                entry.num_ctx.map(|n| n.to_string()).unwrap_or_else(|| "-".into()),
                entry.flags.as_deref().unwrap_or("-")
            ));
        }
        if let Some(prompt) = entry.prompt_summary.as_deref().filter(|s| !s.is_empty()) {
            lines.push(format!("  Prompt: {}", sanitize_single_line(prompt, 1200)));
        }
        if entry.vram_percent.is_some() || entry.ram_used_mb.is_some() || entry.ram_hits.is_some() {
            lines.push(format!(
                "  Memory: VRAM={:.1}% | RAM_Pool={:.2} MB | RAM_Hits={}",
                entry.vram_percent.unwrap_or(0.0),
                entry.ram_used_mb.unwrap_or(0.0),
                entry.ram_hits.unwrap_or(0)
            ));
        }
        if entry.finish_reason.is_some()
            || entry.protocol.is_some()
            || entry.tokens_in.is_some()
            || entry.tokens_out.is_some()
            || entry.tool_calls_summary.is_some()
            || entry.xml_blocks_count.is_some()
        {
            let clean_tc = entry.tool_calls_summary.as_deref().map(redact_secrets);
            lines.push(format!(
                "  LLM_Response: finish_reason={} | protocol={} | in={} | out={} | tok/s={:.1} | tool_calls={} | xml_blocks={}",
                entry.finish_reason.as_deref().unwrap_or("-"),
                entry.protocol.as_deref().unwrap_or("-"),
                entry.tokens_in.map(|n| n.to_string()).unwrap_or_else(|| "-".into()),
                entry.tokens_out.map(|n| n.to_string()).unwrap_or_else(|| "-".into()),
                entry.tok_per_sec.unwrap_or(0.0),
                clean_tc.as_deref().unwrap_or("0"),
                entry.xml_blocks_count.unwrap_or(0)
            ));
        }
        if entry.task_id.is_some() || entry.task_title.is_some() || entry.new_status.is_some() {
            lines.push(format!(
                "  Task: {} (\"{}\") | {} -> {}",
                entry.task_id.as_deref().unwrap_or("-"),
                entry.task_title.as_deref().unwrap_or("-"),
                entry.old_status.as_deref().unwrap_or("-"),
                entry.new_status.as_deref().unwrap_or("-")
            ));
        }
        if entry.tool_name.is_some() || entry.target_path.is_some() || entry.policy_decision.is_some() {
            lines.push(format!(
                "  Tool: {} | Target: {} | Policy: {} | Outcome: {}",
                entry.tool_name.as_deref().unwrap_or("-"),
                entry.target_path.as_deref().unwrap_or("-"),
                entry.policy_decision.as_deref().unwrap_or("-"),
                entry.outcome.as_deref().unwrap_or("-")
            ));
        } else if let Some(outcome) = entry.outcome.as_deref().filter(|s| !s.is_empty()) {
            lines.push(format!("  Outcome: {}", sanitize_single_line(outcome, 600)));
        }
        if let Some(err) = entry.error.as_deref().filter(|s| !s.is_empty()) {
            lines.push(format!("  ERROR: {}", sanitize_single_line(err, 800)));
        }
        if let Some(details) = entry.details.as_deref().filter(|s| !s.is_empty()) {
            lines.push(format!("  Details: {}", sanitize_multiline(details, 1500)));
        }
        lines.push(String::new());

        self.agentic_buf.push_str(&lines.join("\n"));
        if flush_immediately || entry.error.is_some() {
            self.flush_agentic();
        }
    }

    pub fn log_audit(
        &mut self,
        category: &str,
        action: &str,
        details: Option<&str>,
        flush_immediately: bool,
    ) {
        self.ensure_current_date();
        let ts = Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        let detail_part = details
            .map(|d| d.trim())
            .filter(|d| !d.is_empty())
            .map(|d| format!(" | {}", sanitize_single_line(d, 700)))
            .unwrap_or_default();
        self.audit_buf
            .push_str(&format!("[{}] [{}] {}{}\n", ts, category, action, detail_part));
        if flush_immediately {
            self.flush_audit();
        }
    }

    pub fn flush_agentic(&mut self) {
        if self.agentic_buf.is_empty() {
            return;
        }
        let path = self.agentic_log_path();
        if write_append(&path, &self.agentic_buf) {
            self.agentic_buf.clear();
            self.writable = true;
        } else {
            self.writable = false;
        }
    }

    pub fn flush_audit(&mut self) {
        if self.audit_buf.is_empty() {
            return;
        }
        let path = self.app_audit_log_path();
        if write_append(&path, &self.audit_buf) {
            self.audit_buf.clear();
            self.writable = true;
        } else {
            self.writable = false;
        }
    }

    pub fn flush_all(&mut self) {
        self.flush_agentic();
        self.flush_audit();
    }

    /// Deletes daily log folders in `C:\OrbitalX\logs\` strictly older than 7 days.
    /// Never touches `C:\OrbitalX\crash-logs\`.
    pub fn cleanup_expired_daily_logs(&mut self) -> usize {
        let today = Local::now().date_naive();
        let removed = cleanup_expired_daily_logs_at(&self.logs_root, &self.crash_logs_dir, today);
        self.last_cleanup_removed = removed;
        removed
    }

    pub fn status(&self) -> DailyLogStatus {
        DailyLogStatus {
            logs_root_dir: self.logs_root.to_string_lossy().to_string(),
            today_dir: self.today_dir().to_string_lossy().to_string(),
            crash_logs_dir: self.crash_logs_dir.to_string_lossy().to_string(),
            agentic_log_path: self.agentic_log_path().to_string_lossy().to_string(),
            app_audit_log_path: self.app_audit_log_path().to_string_lossy().to_string(),
            retention_days: MAX_RETENTION_DAYS,
            last_cleanup_removed: self.last_cleanup_removed,
            writable: self.writable,
            buffered_bytes: self.agentic_buf.len() + self.audit_buf.len(),
        }
    }
}

pub fn cleanup_expired_daily_logs_at(
    logs_root: &Path,
    crash_logs_dir: &Path,
    today: NaiveDate,
) -> usize {
    let Ok(entries) = fs::read_dir(logs_root) else {
        return 0;
    };

    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        // Safety guard: never touch crash-logs even if misconfigured
        if path == crash_logs_dir {
            continue;
        }
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Ok(folder_date) = NaiveDate::parse_from_str(name, "%Y-%m-%d") else {
            continue;
        };
        if today.signed_duration_since(folder_date).num_days() > MAX_RETENTION_DAYS {
            if fs::remove_dir_all(&path).is_ok() {
                removed += 1;
            }
        }
    }
    removed
}

pub fn spawn_background_flush_task(logger: Arc<Mutex<DailyLogManager>>) {
    tauri::async_runtime::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_millis(1500));
        loop {
            interval.tick().await;
            if let Ok(mut guard) = logger.lock() {
                guard.flush_all();
            }
        }
    });
}

fn write_append(path: &Path, content: &str) -> bool {
    if let Some(parent) = path.parent() {
        if fs::create_dir_all(parent).is_err() {
            return false;
        }
    }
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut f| f.write_all(content.as_bytes()))
        .is_ok()
}

pub fn redact_secrets(input: &str) -> String {
    let mut out = input.to_string();
    // 1. Bearer <token>
    let mut result = String::with_capacity(out.len());
    let mut idx = 0usize;
    let bytes = out.as_bytes();
    while idx < bytes.len() {
        let rest = &out[idx..];
        if rest.starts_with("Bearer ") {
            let tok_start = idx + 7;
            let tok_len = out[tok_start..]
                .find(|c: char| !(c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-'))
                .unwrap_or(out.len() - tok_start);
            if tok_len >= 8 {
                result.push_str("Bearer [REDACTED_SECRET]");
                idx = tok_start + tok_len;
                continue;
            }
        }
        // 2. sk-..., AIza..., ghp_...
        let prefix_len = if rest.starts_with("sk-") {
            Some((3usize, 16usize))
        } else if rest.starts_with("AIza") {
            Some((4usize, 20usize))
        } else if rest.starts_with("ghp_") {
            Some((4usize, 20usize))
        } else {
            None
        };
        if let Some((plen, min_tail)) = prefix_len {
            let prev_ok = idx == 0
                || !out[..idx]
                    .chars()
                    .next_back()
                    .map(|c| c.is_ascii_alphanumeric() || c == '_')
                    .unwrap_or(false);
            if prev_ok {
                let tail = &out[idx + plen..];
                let tail_len = tail
                    .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
                    .unwrap_or(tail.len());
                if tail_len >= min_tail {
                    result.push_str("[REDACTED_SECRET]");
                    idx = idx + plen + tail_len;
                    continue;
                }
            }
        }
        if let Some(ch) = rest.chars().next() {
            result.push(ch);
            idx += ch.len_utf8();
        } else {
            break;
        }
    }
    out = result;
    out
}

fn sanitize_single_line(input: &str, max_chars: usize) -> String {
    let redacted = redact_secrets(input);
    let single = redacted.replace(['\r', '\n'], " ");
    let trimmed = single.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_string()
    } else {
        let cut: String = trimmed.chars().take(max_chars).collect();
        format!("{}…", cut)
    }
}

fn sanitize_multiline(input: &str, max_chars: usize) -> String {
    let redacted = redact_secrets(input);
    let trimmed = redacted.trim();
    if trimmed.chars().count() <= max_chars {
        trimmed.to_string()
    } else {
        let cut: String = trimmed.chars().take(max_chars).collect();
        format!("{}… [truncated]", cut)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retention_cleanup_deletes_older_than_7_days_and_preserves_crash_logs() {
        let tmp = std::env::temp_dir().join(format!(
            "orbital_logger_test_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let logs_root = tmp.join("logs");
        let crash_logs = tmp.join("crash-logs");
        fs::create_dir_all(logs_root.join("2026-12-01")).unwrap();
        fs::create_dir_all(logs_root.join("2026-12-06")).unwrap();
        fs::create_dir_all(logs_root.join("2026-12-07")).unwrap();
        fs::create_dir_all(logs_root.join("2026-12-14")).unwrap();
        fs::create_dir_all(&crash_logs).unwrap();
        fs::write(crash_logs.join("crash-1.log"), "keep me").unwrap();

        let today = NaiveDate::from_ymd_opt(2026, 12, 14).unwrap();
        let removed = cleanup_expired_daily_logs_at(&logs_root, &crash_logs, today);

        assert_eq!(removed, 2);
        assert!(!logs_root.join("2026-12-01").exists());
        assert!(!logs_root.join("2026-12-06").exists());
        assert!(logs_root.join("2026-12-07").exists());
        assert!(logs_root.join("2026-12-14").exists());
        assert!(crash_logs.join("crash-1.log").exists());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn daily_log_manager_writes_both_txt_files() {
        let tmp = std::env::temp_dir().join(format!(
            "orbital_logger_write_test_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let logs_root = tmp.join("logs");
        let crash_logs = tmp.join("crash-logs");
        let mut mgr = DailyLogManager::new(logs_root.clone(), crash_logs);
        mgr.log_agentic(
            AgenticLogEntry {
                event_type: "TOOL_EXEC".into(),
                provider: Some("ollama".into()),
                model: Some("qwen3:latest".into()),
                mode: Some("Dev".into()),
                tool_name: Some("write_file".into()),
                target_path: Some("src/main.js".into()),
                outcome: Some("staged".into()),
                ..Default::default()
            },
            true,
        );
        mgr.log_audit("SETTINGS", "Saved config.json", Some("theme=cobalt"), true);

        let agentic_text = fs::read_to_string(mgr.agentic_log_path()).unwrap();
        let audit_text = fs::read_to_string(mgr.app_audit_log_path()).unwrap();
        assert!(agentic_text.contains("[AGENTIC:TOOL_EXEC]"));
        assert!(agentic_text.contains("write_file"));
        assert!(audit_text.contains("[SETTINGS] Saved config.json"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
