//! Orbital X — Speculative Dual-Model Pipeline for Local Ollama & LM Studio
//!
//! Coordinates a Fast Speculative Worker (<= 4B model for <150ms FIM completions,
//! context summarization, relevance scoring, and fast diff merges) alongside the
//! Primary Architect/Coder model (7B–32B+ for complex multi-file reasoning), plus
//! proactive RAM pre-warming so subsequent agent turns incur 0ms disk/AST wait.

use crate::context_cache::RamContextStore;
use crate::engines::index_engine::WorkspaceIndexEngine;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DualModelPairing {
    pub fast_worker_model: String,
    pub primary_coder_model: String,
    pub dual_mode_active: bool,
    pub fast_worker_role: String,
    pub primary_role: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SpeculativeTelemetry {
    pub fast_worker_model: String,
    pub primary_model: String,
    pub fast_worker_latency_ms: u64,
    pub primary_tok_per_sec: f64,
    pub prefetch_hits: u64,
    pub last_prefetched_files: Vec<String>,
    pub dual_mode_active: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefetchReport {
    pub elapsed_ms: f64,
    pub prefetched_files: Vec<String>,
    pub chunks_stored: usize,
}

fn estimated_param_size_b(model_name: &str) -> f64 {
    let low = model_name.to_lowercase();
    for (needle, size) in [
        ("0.5b", 0.5),
        ("1b", 1.0),
        ("1.3b", 1.3),
        ("1.5b", 1.5),
        ("1.7b", 1.7),
        ("2b", 2.0),
        ("3b", 3.0),
        ("3.8b", 3.8),
        ("4b", 4.0),
        ("mini", 3.8),
        ("7b", 7.0),
        ("8b", 8.0),
        ("9b", 9.0),
        ("14b", 14.0),
        ("22b", 22.0),
        ("27b", 27.0),
        ("32b", 32.0),
        ("70b", 70.0),
        ("72b", 72.0),
    ] {
        if low.contains(needle) {
            return size;
        }
    }
    7.0
}

fn is_fast_coder_model(model_name: &str) -> bool {
    let low = model_name.to_lowercase();
    let size = estimated_param_size_b(model_name);
    size <= 4.1
        || low.contains("qwen2.5-coder:1.5b")
        || low.contains("qwen2.5-coder:3b")
        || low.contains("llama3.2:3b")
        || low.contains("llama3.2:1b")
        || low.contains("deepseek-coder:1.3b")
}

/// Automatically pairs an installed sub-4B fast speculative worker with a primary reasoning model.
/// Falls back cleanly to single-model execution when only one local model is installed.
pub fn select_dual_model_pairing(
    installed_models: &[String],
    preferred_primary: Option<&str>,
) -> DualModelPairing {
    let unique: Vec<String> = {
        let mut seen = HashSet::new();
        let mut list = Vec::new();
        for m in installed_models {
            let trimmed = m.trim();
            if !trimmed.is_empty() && seen.insert(trimmed.to_lowercase()) {
                list.push(trimmed.to_string());
            }
        }
        list
    };

    if unique.is_empty() {
        let fallback = preferred_primary.unwrap_or("qwen3:latest").to_string();
        return DualModelPairing {
            fast_worker_model: fallback.clone(),
            primary_coder_model: fallback,
            dual_mode_active: false,
            fast_worker_role: "FIM + Summarization + Diff Apply".into(),
            primary_role: "Primary Architecture & Logic".into(),
            reason: "No installed model list provided; using primary model for both roles".into(),
        };
    }

    // Choose primary coder: explicit installed preference, else largest reasoning/coder model
    let primary = preferred_primary
        .and_then(|pref| {
            unique
                .iter()
                .find(|m| m.eq_ignore_ascii_case(pref) || m.to_lowercase().starts_with(&pref.to_lowercase()))
                .cloned()
        })
        .unwrap_or_else(|| {
            unique
                .iter()
                .max_by(|a, b| {
                    let score_a = estimated_param_size_b(a) + if a.to_lowercase().contains("coder") || a.to_lowercase().contains("qwen3") { 5.0 } else { 0.0 };
                    let score_b = estimated_param_size_b(b) + if b.to_lowercase().contains("coder") || b.to_lowercase().contains("qwen3") { 5.0 } else { 0.0 };
                    score_a.partial_cmp(&score_b).unwrap_or(std::cmp::Ordering::Equal)
                })
                .cloned()
                .unwrap_or_else(|| unique[0].clone())
        });

    // Pick fastest sub-4B worker distinct from primary (preferring coder-tuned <=4B first)
    let mut fast_candidates: Vec<&String> = unique
        .iter()
        .filter(|m| !m.eq_ignore_ascii_case(&primary) && is_fast_coder_model(m))
        .collect();

    fast_candidates.sort_by(|a, b| {
        let a_coder = a.to_lowercase().contains("coder");
        let b_coder = b.to_lowercase().contains("coder");
        b_coder.cmp(&a_coder).then_with(|| {
            estimated_param_size_b(a)
                .partial_cmp(&estimated_param_size_b(b))
                .unwrap_or(std::cmp::Ordering::Equal)
        })
    });

    if let Some(fast) = fast_candidates.first() {
        DualModelPairing {
            fast_worker_model: (*fast).clone(),
            primary_coder_model: primary,
            dual_mode_active: true,
            fast_worker_role: "<150ms FIM + Compaction Summarizer + Fast Diff Apply".into(),
            primary_role: "Deep Multi-File Architecture & Complex Reasoning".into(),
            reason: "Paired sub-4B fast worker with larger primary model for zero-stall execution".into(),
        }
    } else {
        DualModelPairing {
            fast_worker_model: primary.clone(),
            primary_coder_model: primary,
            dual_mode_active: false,
            fast_worker_role: "Unified Worker".into(),
            primary_role: "Unified Architect & Coder".into(),
            reason: "Single model active (install a <=3B model like qwen2.5-coder:1.5b to unlock dual speculative acceleration)".into(),
        }
    }
}

/// Proactively pre-warms likely next-step code slices into `RamContextStore` while the model
/// streams or the user reviews a diff, eliminating disk I/O wait on the next turn.
pub fn prefetch_speculative_context(
    workspace_root: &Path,
    candidate_paths: &[String],
    index_engine: Option<&WorkspaceIndexEngine>,
    ram_cache: &mut RamContextStore,
    session_id: &str,
) -> PrefetchReport {
    let t0 = Instant::now();
    let mut prefetched_files = Vec::new();
    let mut chunks_stored = 0usize;

    for raw_rel in candidate_paths.iter().take(6) {
        let rel = raw_rel.trim().replace('\\', "/");
        if rel.is_empty() {
            continue;
        }
        let abs = if Path::new(&rel).is_absolute() {
            PathBuf::from(&rel)
        } else {
            workspace_root.join(&rel)
        };
        let Ok(content) = std::fs::read_to_string(&abs) else {
            continue;
        };
        if content.trim().is_empty() {
            continue;
        }
        if let Some(idx) = index_engine {
            idx.upsert_file(&rel, &content);
        }

        let slice: String = content.lines().take(160).collect::<Vec<_>>().join("\n");
        let base = Path::new(&rel)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(&rel)
            .to_string();
        let stored = ram_cache.store_chunk(
            session_id.to_string(),
            format!("spec_prefetch_{}", rel.replace('/', "_")),
            "speculative_prefetch".to_string(),
            Some(rel.clone()),
            vec![rel.clone(), base],
            format!("Speculative pre-warm: {} ({} lines)", rel, content.lines().count()),
            slice,
            4,
        );
        if stored {
            chunks_stored += 1;
        }
        prefetched_files.push(rel);
    }

    PrefetchReport {
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
        prefetched_files,
        chunks_stored,
    }
}
