//! Orbital X — Unified Hybrid Memory, Call-Graph & Auto-Learning Engine
//!
//! Persists four structured knowledge classes into `<state_root>/<workspace_hash>/memory_graph.json`:
//!   1. `ArchitecturalFact` — framework versions, schemas, conventions, invariants
//!   2. `VerifiedCommand`   — exact passing build/lint/typecheck/test commands
//!   3. `EpisodicCorrection` — session outcomes + automatic learning from Reject / manual edits
//!   4. `DependencyEdge`    — caller -> callee & file -> import edges updated incrementally
//!
//! Maintains an in-memory BM25 inverted term index + path/symbol maps for `<5ms` recall.

use crate::engines::spec_tree_engine::compute_workspace_hash;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MemoryClass {
    ArchitecturalFact,
    VerifiedCommand,
    EpisodicCorrection,
}

impl MemoryClass {
    pub fn as_str(&self) -> &'static str {
        match self {
            MemoryClass::ArchitecturalFact => "architectural_fact",
            MemoryClass::VerifiedCommand => "verified_command",
            MemoryClass::EpisodicCorrection => "episodic_correction",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HybridMemoryEntry {
    pub id: String,
    pub class: MemoryClass,
    pub title: String,
    pub content: String,
    pub file_paths: Vec<String>,
    pub symbols: Vec<String>,
    pub importance: u8,
    pub pinned: bool,
    pub hit_count: u64,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub struct GraphDependencyEdge {
    pub source_file: String,
    pub target_file_or_symbol: String,
    pub kind: String, // "imports" | "calls"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedMemoryGraph {
    pub version: u32,
    pub workspace_hash: String,
    pub workspace_root: String,
    pub entries: Vec<HybridMemoryEntry>,
    pub edges: Vec<GraphDependencyEdge>,
    pub updated_at_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HybridMemoryHit {
    pub entry: HybridMemoryEntry,
    pub score: f64,
    pub matched_by: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HybridMemoryQueryResult {
    pub elapsed_ms: f64,
    pub hits: Vec<HybridMemoryHit>,
    pub related_edges: Vec<GraphDependencyEdge>,
    pub total_entries: usize,
    pub total_edges: usize,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn redact_secrets_strict(raw: &str) -> String {
    let mut s = raw.to_string();
    for pat in [
        r"sk-[A-Za-z0-9_-]{16,}",
        r"AIza[0-9A-Za-z_-]{18,}",
        r"ghp_[A-Za-z0-9]{18,}",
        r"gho_[A-Za-z0-9]{18,}",
        r"github_pat_[A-Za-z0-9_]{18,}",
        r"AKIA[0-9A-Z]{16}",
        r"(?i)bearer\s+[A-Za-z0-9._-]{16,}",
    ] {
        if let Ok(re) = Regex::new(pat) {
            s = re.replace_all(&s, "[REDACTED_SECRET]").to_string();
        }
    }
    s
}

fn tokenize_text(raw: &str) -> Vec<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    for ch in raw.chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' {
            cur.push(ch.to_ascii_lowercase());
        } else if !cur.is_empty() {
            if cur.len() >= 2 {
                tokens.push(std::mem::take(&mut cur));
            } else {
                cur.clear();
            }
        }
    }
    if cur.len() >= 2 {
        tokens.push(cur);
    }
    tokens
}

fn normalize_path_key(raw: &str) -> String {
    raw.trim()
        .replace('\\', "/")
        .trim_start_matches("./")
        .to_lowercase()
}

pub struct MemoryGraphEngine {
    workspace_root: PathBuf,
    state_dir: PathBuf,
    data: PersistedMemoryGraph,
    /// Inverted BM25 index: term -> Vec<(entry_index, term_freq)>
    inverted_index: HashMap<String, Vec<(usize, u32)>>,
    doc_lengths: Vec<usize>,
    avg_doc_len: f64,
    edge_by_source: HashMap<String, Vec<usize>>,
    edge_by_target: HashMap<String, Vec<usize>>,
}

impl MemoryGraphEngine {
    pub fn new(workspace_root: PathBuf, base_state_dir: PathBuf) -> Self {
        let ws_hash = compute_workspace_hash(&workspace_root);
        let state_dir = base_state_dir.join(&ws_hash);
        let file = state_dir.join("memory_graph.json");

        let mut data = fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<PersistedMemoryGraph>(&bytes).ok())
            .unwrap_or_else(|| PersistedMemoryGraph {
                version: 1,
                workspace_hash: ws_hash.clone(),
                workspace_root: workspace_root.to_string_lossy().replace('\\', "/"),
                entries: Vec::new(),
                edges: Vec::new(),
                updated_at_ms: now_ms(),
            });

        data.workspace_hash = ws_hash;
        data.workspace_root = workspace_root.to_string_lossy().replace('\\', "/");

        let mut eng = Self {
            workspace_root,
            state_dir,
            data,
            inverted_index: HashMap::new(),
            doc_lengths: Vec::new(),
            avg_doc_len: 1.0,
            edge_by_source: HashMap::new(),
            edge_by_target: HashMap::new(),
        };
        eng.rebuild_in_memory_indices();
        eng
    }

    fn rebuild_in_memory_indices(&mut self) {
        self.inverted_index.clear();
        self.doc_lengths.clear();
        self.edge_by_source.clear();
        self.edge_by_target.clear();

        let mut total_len = 0usize;
        for (doc_idx, entry) in self.data.entries.iter().enumerate() {
            let combined = format!(
                "{} {} {} {}",
                entry.title,
                entry.content,
                entry.file_paths.join(" "),
                entry.symbols.join(" ")
            );
            let toks = tokenize_text(&combined);
            total_len += toks.len();
            self.doc_lengths.push(toks.len().max(1));

            let mut tf: HashMap<String, u32> = HashMap::new();
            for t in toks {
                *tf.entry(t).or_insert(0) += 1;
            }
            for (term, count) in tf {
                self.inverted_index.entry(term).or_default().push((doc_idx, count));
            }
        }
        self.avg_doc_len = if self.data.entries.is_empty() {
            1.0
        } else {
            (total_len as f64 / self.data.entries.len() as f64).max(1.0)
        };

        for (i, edge) in self.data.edges.iter().enumerate() {
            self.edge_by_source
                .entry(normalize_path_key(&edge.source_file))
                .or_default()
                .push(i);
            self.edge_by_target
                .entry(normalize_path_key(&edge.target_file_or_symbol))
                .or_default()
                .push(i);
        }
    }

    pub fn persist(&self) -> Result<(), String> {
        fs::create_dir_all(&self.state_dir)
            .map_err(|e| format!("Failed creating memory state dir: {}", e))?;
        let path = self.state_dir.join("memory_graph.json");
        let tmp = path.with_extension("json.tmp");
        let bytes = serde_json::to_vec_pretty(&self.data)
            .map_err(|e| format!("Serialize memory graph error: {}", e))?;
        fs::write(&tmp, &bytes).map_err(|e| format!("Write memory graph tmp failed: {}", e))?;
        fs::rename(&tmp, &path)
            .or_else(|_| {
                let _ = fs::remove_file(&path);
                fs::rename(&tmp, &path)
            })
            .map_err(|e| format!("Rename memory graph failed: {}", e))
    }

    pub fn upsert_memory(
        &mut self,
        class: MemoryClass,
        title: &str,
        content: &str,
        file_paths: Vec<String>,
        symbols: Vec<String>,
        importance: u8,
        pinned: bool,
    ) -> Result<HybridMemoryEntry, String> {
        let safe_title = redact_secrets_strict(title.trim());
        let safe_content = redact_secrets_strict(content.trim());
        let now = now_ms();
        let norm_title = safe_title.to_lowercase();

        if let Some(existing) = self
            .data
            .entries
            .iter_mut()
            .find(|e| e.class == class && e.title.to_lowercase() == norm_title)
        {
            existing.content = safe_content;
            if !file_paths.is_empty() {
                existing.file_paths = file_paths;
            }
            if !symbols.is_empty() {
                existing.symbols = symbols;
            }
            existing.importance = existing.importance.max(importance.clamp(1, 5));
            existing.pinned = existing.pinned || pinned;
            existing.updated_at_ms = now;
            let saved = existing.clone();
            self.data.updated_at_ms = now;
            self.rebuild_in_memory_indices();
            self.persist()?;
            return Ok(saved);
        }

        let entry = HybridMemoryEntry {
            id: format!("mem_{}_{}", class.as_str(), uuid::Uuid::new_v4().simple()),
            class,
            title: safe_title,
            content: safe_content,
            file_paths,
            symbols,
            importance: importance.clamp(1, 5),
            pinned,
            hit_count: 0,
            created_at_ms: now,
            updated_at_ms: now,
        };
        self.data.entries.push(entry.clone());
        // Cap non-pinned low-importance entries cleanly
        if self.data.entries.len() > 500 {
            if let Some(drop_idx) = self
                .data
                .entries
                .iter()
                .enumerate()
                .filter(|(_, e)| !e.pinned)
                .min_by_key(|(_, e)| (e.importance, e.updated_at_ms))
                .map(|(i, _)| i)
            {
                self.data.entries.remove(drop_idx);
            }
        }
        self.data.updated_at_ms = now;
        self.rebuild_in_memory_indices();
        self.persist()?;
        Ok(entry)
    }

    pub fn set_pinned(&mut self, id: &str, pinned: bool) -> Result<bool, String> {
        let Some(entry) = self.data.entries.iter_mut().find(|e| e.id == id) else {
            return Ok(false);
        };
        entry.pinned = pinned;
        entry.updated_at_ms = now_ms();
        self.data.updated_at_ms = entry.updated_at_ms;
        self.persist()?;
        Ok(true)
    }

    pub fn delete_entry(&mut self, id: &str) -> Result<bool, String> {
        let before = self.data.entries.len();
        self.data.entries.retain(|e| e.id != id);
        if self.data.entries.len() == before {
            return Ok(false);
        }
        self.data.updated_at_ms = now_ms();
        self.rebuild_in_memory_indices();
        self.persist()?;
        Ok(true)
    }

    pub fn list_entries(&self) -> Vec<HybridMemoryEntry> {
        let mut out = self.data.entries.clone();
        out.sort_by(|a, b| {
            b.pinned
                .cmp(&a.pinned)
                .then_with(|| b.importance.cmp(&a.importance))
                .then_with(|| b.updated_at_ms.cmp(&a.updated_at_ms))
        });
        out
    }

    /// Incrementally replaces outgoing dependency edges for a single file whenever edited.
    pub fn update_file_edges(
        &mut self,
        source_file: &str,
        imports: &[String],
        calls: &[String],
    ) -> Result<usize, String> {
        let clean_src = source_file
            .trim()
            .replace('\\', "/")
            .trim_start_matches(&self.workspace_root.to_string_lossy().replace('\\', "/"))
            .trim_start_matches('/')
            .to_string();
        let src_key = normalize_path_key(&clean_src);
        self.data
            .edges
            .retain(|e| normalize_path_key(&e.source_file) != src_key);

        let mut added = 0usize;
        let mut seen = HashSet::new();
        for imp in imports.iter().take(32) {
            let t = imp.trim();
            if t.is_empty() {
                continue;
            }
            let edge = GraphDependencyEdge {
                source_file: clean_src.clone(),
                target_file_or_symbol: t.to_string(),
                kind: "imports".to_string(),
            };
            if seen.insert(edge.clone()) {
                self.data.edges.push(edge);
                added += 1;
            }
        }
        for c in calls.iter().take(32) {
            let t = c.trim();
            if t.is_empty() {
                continue;
            }
            let edge = GraphDependencyEdge {
                source_file: clean_src.clone(),
                target_file_or_symbol: t.to_string(),
                kind: "calls".to_string(),
            };
            if seen.insert(edge.clone()) {
                self.data.edges.push(edge);
                added += 1;
            }
        }

        self.data.updated_at_ms = now_ms();
        self.rebuild_in_memory_indices();
        self.persist()?;
        Ok(added)
    }

    /// Automatically extracts a concise, secret-redacted User Correction Memory
    /// whenever the user Rejects an AI change or manually overrides accepted code.
    pub fn record_user_rejection_feedback(
        &mut self,
        file_path: &str,
        action: &str,
        rejected_content: &str,
        preferred_content: Option<&str>,
    ) -> Result<HybridMemoryEntry, String> {
        let base_name = Path::new(file_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(file_path);

        let rej_preview = Self::extract_distinctive_snippet(rejected_content, preferred_content.unwrap_or(""));
        let pref_preview = preferred_content
            .map(|p| Self::extract_distinctive_snippet(p, rejected_content))
            .filter(|s| !s.is_empty());

        let summary = match pref_preview {
            Some(pref) => format!(
                "User {} `{}` in `{}`. Rejected pattern: `{}`; prefer pattern: `{}`.",
                action, file_path, base_name, rej_preview, pref
            ),
            None => format!(
                "User {} AI edit on `{}`. Avoid pattern `{}` when modifying `{}`.",
                action, file_path, rej_preview, base_name
            ),
        };

        let title = format!("User Correction: {} ({})", base_name, action);
        self.upsert_memory(
            MemoryClass::EpisodicCorrection,
            &title,
            &summary,
            vec![file_path.replace('\\', "/")],
            vec![base_name.to_string()],
            5,
            false,
        )
    }

    fn extract_distinctive_snippet(primary: &str, compare_against: &str) -> String {
        let other_lines: HashSet<&str> = compare_against.lines().map(|l| l.trim()).collect();
        for line in primary.lines() {
            let trimmed = line.trim();
            if trimmed.len() >= 8 && !other_lines.contains(trimmed) {
                return redact_secrets_strict(&trimmed.chars().take(120).collect::<String>());
            }
        }
        redact_secrets_strict(
            &primary
                .trim()
                .replace('\n', " ")
                .chars()
                .take(120)
                .collect::<String>(),
        )
    }

    /// Sub-5ms hybrid BM25 + path/symbol + pinned boost query across all memory classes & dependency edges.
    pub fn query_hybrid(
        &mut self,
        query: &str,
        active_file: Option<&str>,
        top_k: usize,
    ) -> HybridMemoryQueryResult {
        let t0 = Instant::now();
        let q_tokens = tokenize_text(query);
        let active_norm = active_file.map(normalize_path_key).unwrap_or_default();
        let n_docs = self.data.entries.len();

        let mut scores: Vec<f64> = vec![0.0; n_docs];
        let k1 = 1.2;
        let b = 0.75;

        if n_docs > 0 {
            for term in &q_tokens {
                if let Some(postings) = self.inverted_index.get(term) {
                    let df = postings.len() as f64;
                    let idf = (((n_docs as f64) - df + 0.5) / (df + 0.5) + 1.0).ln().max(0.1);
                    for &(doc_idx, tf) in postings {
                        let dl = self.doc_lengths[doc_idx] as f64;
                        let tf_f = tf as f64;
                        let bm25 = idf * (tf_f * (k1 + 1.0)) / (tf_f + k1 * (1.0 - b + b * (dl / self.avg_doc_len)));
                        scores[doc_idx] += bm25;
                    }
                }
            }
        }

        let mut ranked: Vec<(usize, f64, String)> = Vec::new();
        for (idx, entry) in self.data.entries.iter().enumerate() {
            let mut score = scores[idx];
            let mut reasons = Vec::new();
            if score > 0.0 {
                reasons.push("bm25");
            }
            if !active_norm.is_empty()
                && entry
                    .file_paths
                    .iter()
                    .any(|p| normalize_path_key(p) == active_norm)
            {
                score += 4.5;
                reasons.push("file_match");
            }
            if entry.pinned {
                score += 3.0;
                reasons.push("pinned");
            }
            if entry.class == MemoryClass::EpisodicCorrection && score > 0.0 {
                score += 1.5;
            }
            score += (entry.importance as f64) * 0.25;

            if score > 0.5 || entry.pinned {
                ranked.push((idx, score, reasons.join("+")));
            }
        }

        ranked.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        let limit = top_k.max(1);
        let mut hits = Vec::with_capacity(limit.min(ranked.len()));
        for (doc_idx, score, matched_by) in ranked.into_iter().take(limit) {
            self.data.entries[doc_idx].hit_count += 1;
            hits.push(HybridMemoryHit {
                entry: self.data.entries[doc_idx].clone(),
                score: (score * 100.0).round() / 100.0,
                matched_by: if matched_by.is_empty() {
                    "importance".to_string()
                } else {
                    matched_by
                },
            });
        }

        // Gather immediate call/import edges related to active_file or query tokens
        let mut edge_indices = BTreeSet::new();
        if !active_norm.is_empty() {
            if let Some(list) = self.edge_by_source.get(&active_norm) {
                edge_indices.extend(list.iter().copied());
            }
            if let Some(list) = self.edge_by_target.get(&active_norm) {
                edge_indices.extend(list.iter().copied());
            }
        }
        for tok in q_tokens.iter().take(4) {
            if let Some(list) = self.edge_by_target.get(tok) {
                edge_indices.extend(list.iter().copied());
            }
        }
        let related_edges = edge_indices
            .into_iter()
            .filter_map(|i| self.data.edges.get(i).cloned())
            .take(12)
            .collect();

        HybridMemoryQueryResult {
            elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
            hits,
            related_edges,
            total_entries: self.data.entries.len(),
            total_edges: self.data.edges.len(),
        }
    }
}
