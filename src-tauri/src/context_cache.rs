use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MIN_POOL_GB: u32 = 1;
pub const MAX_POOL_GB: u32 = 4;

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RamContextChunk {
    pub session_id: String,
    pub chunk_id: String,
    pub kind: String,
    pub file_path: Option<String>,
    pub keywords: Vec<String>,
    pub summary: String,
    pub content: String,
    pub byte_size: usize,
    pub importance: u8,
    pub last_accessed_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RamCacheStats {
    pub enabled: bool,
    pub alloc_gb: u32,
    pub budget_bytes: usize,
    pub used_bytes: usize,
    pub budget_mb: u64,
    pub used_mb: f64,
    pub chunk_count: usize,
    pub recall_hits: u64,
    pub evictions: u64,
    pub tokens_saved_from_vram: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RamRecallHit {
    pub session_id: String,
    pub chunk_id: String,
    pub kind: String,
    pub file_path: Option<String>,
    pub summary: String,
    pub content: String,
    pub score: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FlushReport {
    pub chunks_flushed: usize,
    pub freed_bytes: usize,
    pub freed_mb: f64,
    pub files_written: Vec<String>,
}

pub struct RamContextStore {
    enabled: bool,
    alloc_gb: u32,
    budget_bytes: usize,
    used_bytes: usize,
    recall_hits: u64,
    evictions: u64,
    tokens_saved_from_vram: u64,
    chunks: HashMap<String, RamContextChunk>,
}

impl RamContextStore {
    pub fn new(enabled: bool, alloc_gb: u32) -> Self {
        let clamped_gb = if alloc_gb == 0 { 1 } else { alloc_gb.clamp(MIN_POOL_GB, MAX_POOL_GB) };
        let budget_bytes = if enabled {
            (clamped_gb as usize).saturating_mul(1024 * 1024 * 1024)
        } else {
            0
        };
        Self {
            enabled,
            alloc_gb: clamped_gb,
            budget_bytes,
            used_bytes: 0,
            recall_hits: 0,
            evictions: 0,
            tokens_saved_from_vram: 0,
            chunks: HashMap::new(),
        }
    }

    pub fn configure(&mut self, enabled: bool, alloc_gb: u32) {
        let clamped_gb = if alloc_gb == 0 { 1 } else { alloc_gb.clamp(MIN_POOL_GB, MAX_POOL_GB) };
        self.enabled = enabled;
        self.alloc_gb = clamped_gb;
        self.budget_bytes = if enabled {
            (clamped_gb as usize).saturating_mul(1024 * 1024 * 1024)
        } else {
            0
        };
        if !enabled {
            self.chunks.clear();
            self.used_bytes = 0;
        } else {
            self.evict_until_within_budget();
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    pub fn alloc_gb(&self) -> u32 {
        self.alloc_gb
    }

    /// Exports all in-memory context chunks to searchable Markdown/JSON files inside
    /// `C:\OrbitalX\knowledge\<subdir>\` and `<workspace>/.orbital/knowledge/` (if open).
    pub fn flush_to_knowledge_dir(
        &self,
        subdir: &str,
        workspace_root: Option<&std::path::Path>,
    ) -> Result<FlushReport, String> {
        if self.chunks.is_empty() {
            return Ok(FlushReport {
                chunks_flushed: 0,
                freed_bytes: 0,
                freed_mb: 0.0,
                files_written: Vec::new(),
            });
        }

        let ts = chrono::Local::now().format("%Y%m%d-%H%M%S").to_string();
        let core_dir = crate::commands::system::orbital_core_dir()
            .join("knowledge")
            .join(subdir);
        std::fs::create_dir_all(&core_dir).map_err(|e| e.to_string())?;

        let mut sorted: Vec<&RamContextChunk> = self.chunks.values().collect();
        sorted.sort_by(|a, b| b.importance.cmp(&a.importance).then(b.last_accessed_ms.cmp(&a.last_accessed_ms)));

        let mut md = String::new();
        md.push_str(&format!("# Orbital X Context Knowledge Snapshot ({})\n\n", ts));
        md.push_str(&format!("- Source Pool: `ram_context_store` ({} chunks, {:.2} MB)\n\n", sorted.len(), (self.used_bytes as f64) / (1024.0 * 1024.0)));

        let mut json_entries = Vec::with_capacity(sorted.len());
        for chunk in &sorted {
            let fp = chunk.file_path.as_deref().unwrap_or("none");
            let body_preview = if chunk.content.len() > 6000 {
                format!("{}\n... [truncated]", &chunk.content[..6000])
            } else {
                chunk.content.clone()
            };
            md.push_str(&format!(
                "## [{}] `{}` ({})\n- **Summary:** {}\n- **Keywords:** {}\n\n```text\n{}\n```\n\n",
                chunk.kind,
                fp,
                chunk.chunk_id,
                chunk.summary,
                chunk.keywords.join(", "),
                body_preview
            ));
            json_entries.push(serde_json::json!({
                "chunk_id": chunk.chunk_id,
                "session_id": chunk.session_id,
                "kind": chunk.kind,
                "file_path": chunk.file_path,
                "keywords": chunk.keywords,
                "summary": chunk.summary,
                "content": body_preview,
                "importance": chunk.importance,
            }));
        }

        let mut files_written = Vec::new();
        let md_path = core_dir.join(format!("snapshot-{}.md", ts));
        crate::portable::safe_atomic_write(&md_path, md.as_bytes())
            .map_err(|e| format!("Failed writing knowledge markdown: {}", e))?;
        files_written.push(md_path.to_string_lossy().to_string());

        let json_path = core_dir.join(format!("snapshot-{}.json", ts));
        if let Ok(jb) = serde_json::to_vec_pretty(&json_entries) {
            if crate::portable::safe_atomic_write(&json_path, &jb).is_ok() {
                files_written.push(json_path.to_string_lossy().to_string());
            }
        }

        if let Some(ws) = workspace_root {
            let ws_kdir = ws.join(".orbital").join("knowledge");
            if std::fs::create_dir_all(&ws_kdir).is_ok() {
                let ws_md = ws_kdir.join(format!("ram-snapshot-{}.md", ts));
                if crate::portable::safe_atomic_write(&ws_md, md.as_bytes()).is_ok() {
                    files_written.push(ws_md.to_string_lossy().to_string());
                }
            }
        }

        let freed_bytes = self.used_bytes;
        Ok(FlushReport {
            chunks_flushed: sorted.len(),
            freed_bytes,
            freed_mb: ((freed_bytes as f64) / (1024.0 * 1024.0) * 100.0).round() / 100.0,
            files_written,
        })
    }

    /// Immediately clears all cached chunks and shrinks heap backing capacity to 0.
    pub fn purge_and_shrink(&mut self) -> (usize, usize) {
        let count = self.chunks.len();
        let freed = self.used_bytes;
        self.chunks.clear();
        self.chunks.shrink_to_fit();
        self.used_bytes = 0;
        self.tokens_saved_from_vram = 0;
        (count, freed)
    }

    pub fn record_vram_tokens_saved(&mut self, tokens: u64) {
        self.tokens_saved_from_vram = self.tokens_saved_from_vram.saturating_add(tokens);
    }

    pub fn stats(&self) -> RamCacheStats {
        RamCacheStats {
            enabled: self.enabled,
            alloc_gb: self.alloc_gb,
            budget_bytes: self.budget_bytes,
            used_bytes: self.used_bytes,
            budget_mb: (self.budget_bytes as u64) / (1024 * 1024),
            used_mb: ((self.used_bytes as f64) / (1024.0 * 1024.0) * 100.0).round() / 100.0,
            chunk_count: self.chunks.len(),
            recall_hits: self.recall_hits,
            evictions: self.evictions,
            tokens_saved_from_vram: self.tokens_saved_from_vram,
        }
    }

    pub fn store_chunk(
        &mut self,
        session_id: String,
        chunk_id: String,
        kind: String,
        file_path: Option<String>,
        keywords: Vec<String>,
        summary: String,
        content: String,
        importance: u8,
    ) -> bool {
        if !self.enabled || self.budget_bytes == 0 || content.is_empty() {
            return false;
        }
        let key = format!("{}::{}", session_id, chunk_id);
        let byte_size = content.len() + summary.len() + file_path.as_ref().map(|p| p.len()).unwrap_or(0);
        // Never allow a single pathological item > 50% of budget to wipe everything
        if byte_size > self.budget_bytes / 2 {
            return false;
        }

        if let Some(old) = self.chunks.remove(&key) {
            self.used_bytes = self.used_bytes.saturating_sub(old.byte_size);
        }

        let chunk = RamContextChunk {
            session_id,
            chunk_id,
            kind,
            file_path,
            keywords,
            summary,
            content,
            byte_size,
            importance: importance.clamp(1, 5),
            last_accessed_ms: now_ms(),
        };
        self.used_bytes = self.used_bytes.saturating_add(byte_size);
        self.chunks.insert(key, chunk);
        self.evict_until_within_budget();
        true
    }

    fn evict_until_within_budget(&mut self) {
        while self.used_bytes > self.budget_bytes && !self.chunks.is_empty() {
            // Importance-weighted LRU: lowest importance first, oldest last_accessed_ms tie-break
            let victim_key = self
                .chunks
                .iter()
                .min_by_key(|(_, c)| (c.importance, c.last_accessed_ms))
                .map(|(k, _)| k.clone());
            match victim_key {
                Some(k) => {
                    if let Some(removed) = self.chunks.remove(&k) {
                        self.used_bytes = self.used_bytes.saturating_sub(removed.byte_size);
                        self.evictions += 1;
                    }
                }
                None => break,
            }
        }
    }

    pub fn clear_session(&mut self, session_id: &str) {
        let prefix = format!("{}::", session_id);
        let keys: Vec<String> = self
            .chunks
            .keys()
            .filter(|k| k.starts_with(&prefix))
            .cloned()
            .collect();
        for k in keys {
            if let Some(removed) = self.chunks.remove(&k) {
                self.used_bytes = self.used_bytes.saturating_sub(removed.byte_size);
            }
        }
    }

    pub fn recall(
        &mut self,
        query_or_path: &str,
        session_id: Option<&str>,
        limit: usize,
    ) -> Vec<RamRecallHit> {
        self.recall_with_exclusions(query_or_path, session_id, limit, &[])
    }

    pub fn recall_with_exclusions(
        &mut self,
        query_or_path: &str,
        session_id: Option<&str>,
        limit: usize,
        exclude_ids: &[String],
    ) -> Vec<RamRecallHit> {
        if !self.enabled || self.chunks.is_empty() {
            return Vec::new();
        }
        let q = query_or_path.trim().to_ascii_lowercase();
        if q.is_empty() {
            return Vec::new();
        }
        let q_norm_path = q.replace('\\', "/");
        let q_tokens: HashSet<String> = q
            .split(|c: char| !c.is_alphanumeric() && c != '_' && c != '.' && c != '/')
            .filter(|t| t.len() >= 2)
            .map(|t| t.to_string())
            .collect();
        let excluded: HashSet<String> = exclude_ids
            .iter()
            .map(|e| e.trim().replace('\\', "/").to_ascii_lowercase())
            .filter(|e| !e.is_empty())
            .collect();

        let ts = now_ms();
        let mut scored: Vec<(u32, String)> = Vec::new();

        for (key, chunk) in &self.chunks {
            // Subagent namespace isolation: a subagent session ("subagent_*") may only recall its own
            // chunks or non-subagent shared workspace chunks — never sibling subagent findings.
            if let Some(req_sid) = session_id {
                if req_sid.starts_with("subagent_") {
                    let is_own = chunk.session_id == req_sid;
                    let is_shared_workspace = !chunk.session_id.starts_with("subagent_")
                        && !chunk.chunk_id.starts_with("subagent_");
                    if !is_own && !is_shared_workspace {
                        continue;
                    }
                }
            }
            if !excluded.is_empty() {
                let cid_norm = chunk.chunk_id.trim().to_ascii_lowercase();
                let fp_ex = chunk
                    .file_path
                    .as_deref()
                    .map(|p| p.trim().replace('\\', "/").to_ascii_lowercase())
                    .unwrap_or_default();
                if excluded.contains(&cid_norm)
                    || (!fp_ex.is_empty() && excluded.contains(&fp_ex))
                {
                    continue;
                }
            }

            let mut score: u32 = 0;
            if let Some(sid) = session_id {
                if !sid.is_empty() && chunk.session_id == sid {
                    score += 5;
                }
            }
            if let Some(ref fp) = chunk.file_path {
                let fp_lower = fp.replace('\\', "/").to_ascii_lowercase();
                let base = fp_lower.rsplit('/').next().unwrap_or(&fp_lower);
                if fp_lower == q_norm_path || base == q_norm_path {
                    score += 60;
                } else if fp_lower.ends_with(&q_norm_path)
                    || q_norm_path.ends_with(&fp_lower)
                    || fp_lower.contains(&q_norm_path)
                {
                    score += 35;
                } else {
                    for tok in &q_tokens {
                        if tok.len() >= 3 && base == tok {
                            score += 45;
                            break;
                        } else if tok.len() >= 3 && fp_lower.contains(tok) {
                            score += 20;
                        }
                    }
                }
            }
            for kw in &chunk.keywords {
                let kl = kw.to_ascii_lowercase();
                if kl == q || q_tokens.contains(&kl) {
                    score += 18;
                } else if kl.contains(&q) || q.contains(&kl) {
                    score += 8;
                }
            }
            if score < 30 {
                let summary_lower = chunk.summary.to_ascii_lowercase();
                for tok in &q_tokens {
                    if summary_lower.contains(tok) {
                        score += 6;
                    }
                }
            }
            if score < 14 {
                let head_lower: String = chunk.content.chars().take(600).collect::<String>().to_ascii_lowercase();
                for tok in &q_tokens {
                    if tok.len() >= 4 && head_lower.contains(tok) {
                        score += 5;
                    }
                }
            }
            if score >= 12 {
                score += chunk.importance as u32 * 2;
                scored.push((score, key.clone()));
            }
        }

        scored.sort_by(|a, b| b.0.cmp(&a.0));
        let cap = limit.clamp(1, 12);
        let mut results = Vec::new();
        for (score, key) in scored.into_iter().take(cap) {
            if let Some(chunk) = self.chunks.get_mut(&key) {
                chunk.last_accessed_ms = ts;
                self.recall_hits += 1;
                results.push(RamRecallHit {
                    session_id: chunk.session_id.clone(),
                    chunk_id: chunk.chunk_id.clone(),
                    kind: chunk.kind.clone(),
                    file_path: chunk.file_path.clone(),
                    summary: chunk.summary.clone(),
                    content: chunk.content.clone(),
                    score,
                });
            }
        }
        results
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_ram_store_recall_and_eviction() {
        let mut store = RamContextStore::new(true, 1);
        assert!(store.is_enabled());
        // Override small budget directly to exercise importance-weighted LRU eviction deterministically
        store.budget_bytes = 250;
        assert!(store.store_chunk(
            "s1".into(),
            "c_low".into(),
            "file_snapshot".into(),
            Some("src/old.rs".into()),
            vec!["old".into()],
            "old file".into(),
            "x".repeat(120),
            1
        ));
        assert!(store.store_chunk(
            "s1".into(),
            "c_high".into(),
            "compacted_turns".into(),
            Some("src/hero.js".into()),
            vec!["hero".into(), "billing".into()],
            "hero component summary".into(),
            "y".repeat(120),
            5
        ));
        // Inserting a 3rd chunk exceeds 250 bytes -> evicts importance=1 ("c_low")
        assert!(store.store_chunk(
            "s1".into(),
            "c_mid".into(),
            "ast_graph".into(),
            Some("src/app.js".into()),
            vec!["app".into()],
            "app ast".into(),
            "z".repeat(80),
            3
        ));
        assert_eq!(store.stats().evictions, 1);
        let hits = store.recall("hero.js", Some("s1"), 4);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].chunk_id, "c_high");

        // Token-based natural language query matches path & respects exclusions
        let nlp_hits = store.recall_with_exclusions("fix styling in app.js", Some("s1"), 4, &["c_high".into()]);
        assert_eq!(nlp_hits.len(), 1);
        assert_eq!(nlp_hits[0].chunk_id, "c_mid");
        let suppressed = store.recall_with_exclusions("hero.js", Some("s1"), 4, &["src/hero.js".into()]);
        assert!(suppressed.is_empty());
    }
}
