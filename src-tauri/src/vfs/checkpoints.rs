use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileBaselineSnapshot {
    pub path: String,
    pub existed: bool,
    pub original_content: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TurnCheckpointRecord {
    pub checkpoint_id: String,
    pub turn_index: usize,
    pub session_id: String,
    pub message_id: String,
    pub timestamp: u64,
    pub prompt_summary: String,
    pub workspace_root: String,
    pub files: Vec<FileBaselineSnapshot>,
    pub conversation_snapshot: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CheckpointListItem {
    pub checkpoint_id: String,
    pub turn_index: usize,
    pub session_id: String,
    pub message_id: String,
    pub timestamp: u64,
    pub prompt_summary: String,
    pub files_touched: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestoredFileResult {
    pub path: String,
    pub action: String, // "restored" | "deleted"
    pub content: Option<String>,
}

#[derive(Debug, Default)]
pub struct CheckpointStore {
    pub active_checkpoint: Option<TurnCheckpointRecord>,
    pub active_unreviewed_baselines: HashMap<String, FileBaselineSnapshot>,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn normalize_rel_path(workspace_root: &Path, raw_path: &str) -> String {
    let mut p = raw_path.trim().replace('\\', "/");
    let root_str = workspace_root
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_string();
    if !root_str.is_empty() && p.to_ascii_lowercase().starts_with(&(root_str.to_ascii_lowercase() + "/")) {
        p = p[root_str.len() + 1..].to_string();
    }
    p.trim_start_matches("./").trim_start_matches('/').to_string()
}

fn fnv1a_64_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{:016x}", hash)
}

pub fn checkpoints_dir_for_root(workspace_root: &Path) -> PathBuf {
    let base = if cfg!(windows) {
        PathBuf::from(r"C:\OrbitalX\checkpoints")
    } else {
        dirs::home_dir()
            .unwrap_or_else(|| PathBuf::from("."))
            .join(".orbitalx")
            .join("checkpoints")
    };
    let norm_root = workspace_root
        .to_string_lossy()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    let hash = if norm_root.is_empty() {
        "default".to_string()
    } else {
        format!("ws_{}", fnv1a_64_hex(&norm_root))
    };
    base.join(hash)
}

fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("Failed to create checkpoint dir: {}", e))?;
    }
    let tmp = path.with_extension("json.tmp");
    let json = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    fs::write(&tmp, json).map_err(|e| format!("Failed to write checkpoint temp: {}", e))?;
    if path.exists() {
        let _ = fs::remove_file(path);
    }
    fs::rename(&tmp, path).map_err(|e| format!("Failed to finalize checkpoint file: {}", e))?;
    Ok(())
}

pub fn safe_restore_file_on_disk(workspace_root: &Path, snap: &FileBaselineSnapshot) -> Result<RestoredFileResult, String> {
    let full_path = workspace_root.join(&snap.path);
    if snap.existed {
        if let Some(ref content) = snap.original_content {
            if let Some(parent) = full_path.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            if full_path.exists() {
                if let Ok(meta) = fs::metadata(&full_path) {
                    let mut perms = meta.permissions();
                    if perms.readonly() {
                        perms.set_readonly(false);
                        let _ = fs::set_permissions(&full_path, perms);
                    }
                }
            }
            let tmp = full_path.with_extension("ox_restore.tmp");
            fs::write(&tmp, content.as_bytes()).map_err(|e| format!("Failed to write restore temp: {}", e))?;
            if full_path.exists() {
                let _ = fs::remove_file(&full_path);
            }
            fs::rename(&tmp, &full_path).map_err(|e| format!("Failed to restore '{}': {}", snap.path, e))?;
            return Ok(RestoredFileResult {
                path: snap.path.clone(),
                action: "restored".to_string(),
                content: Some(content.clone()),
            });
        }
        Ok(RestoredFileResult {
            path: snap.path.clone(),
            action: "restored".to_string(),
            content: None,
        })
    } else {
        if full_path.exists() {
            if let Ok(meta) = fs::metadata(&full_path) {
                let mut perms = meta.permissions();
                if perms.readonly() {
                    perms.set_readonly(false);
                    let _ = fs::set_permissions(&full_path, perms);
                }
            }
            fs::remove_file(&full_path).map_err(|e| format!("Failed to remove '{}': {}", snap.path, e))?;
            // Clean up empty newly-created parent folders up to workspace_root
            let mut cur = full_path.parent();
            while let Some(dir) = cur {
                if dir == workspace_root {
                    break;
                }
                if fs::read_dir(dir).map(|mut it| it.next().is_none()).unwrap_or(false) {
                    let _ = fs::remove_dir(dir);
                    cur = dir.parent();
                } else {
                    break;
                }
            }
        }
        Ok(RestoredFileResult {
            path: snap.path.clone(),
            action: "deleted".to_string(),
            content: None,
        })
    }
}

impl CheckpointStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn begin_turn_checkpoint(
        &mut self,
        workspace_root: &Path,
        session_id: String,
        message_id: String,
        turn_index: usize,
        prompt_summary: String,
        conversation_snapshot: Option<serde_json::Value>,
    ) -> Result<TurnCheckpointRecord, String> {
        let ts = now_ms();
        let checkpoint_id = format!("ckpt_{}_{}", ts, turn_index);
        let record = TurnCheckpointRecord {
            checkpoint_id: checkpoint_id.clone(),
            turn_index,
            session_id,
            message_id,
            timestamp: ts,
            prompt_summary,
            workspace_root: workspace_root.to_string_lossy().to_string(),
            files: Vec::new(),
            conversation_snapshot,
        };
        let path = checkpoints_dir_for_root(workspace_root).join(format!("{}.json", checkpoint_id));
        atomic_write_json(&path, &record)?;
        self.active_checkpoint = Some(record.clone());
        Ok(record)
    }

    /// Records the exact pre-edit disk state of `raw_path` before any mutation occurs.
    /// Safe to call multiple times for the same file in one turn; the earliest baseline wins.
    pub fn record_pre_edit_baseline(&mut self, workspace_root: &Path, raw_path: &str) {
        let rel = normalize_rel_path(workspace_root, raw_path);
        if rel.is_empty() {
            return;
        }
        let key = rel.to_ascii_lowercase();
        let full_path = workspace_root.join(&rel);

        let snap = if let Some(existing) = self.active_unreviewed_baselines.get(&key) {
            existing.clone()
        } else {
            let existed = full_path.exists();
            let original_content = if existed {
                fs::read_to_string(&full_path).ok()
            } else {
                None
            };
            let created = FileBaselineSnapshot {
                path: rel.clone(),
                existed,
                original_content,
            };
            self.active_unreviewed_baselines.insert(key.clone(), created.clone());
            created
        };

        if let Some(ref mut ckpt) = self.active_checkpoint {
            let already_in_ckpt = ckpt
                .files
                .iter()
                .any(|f| f.path.eq_ignore_ascii_case(&rel));
            if !already_in_ckpt {
                ckpt.files.push(snap);
                let ckpt_path = checkpoints_dir_for_root(workspace_root)
                    .join(format!("{}.json", ckpt.checkpoint_id));
                let _ = atomic_write_json(&ckpt_path, ckpt);
            }
        }
    }

    pub fn get_unreviewed_baseline(&self, workspace_root: &Path, raw_path: &str) -> Option<FileBaselineSnapshot> {
        let key = normalize_rel_path(workspace_root, raw_path).to_ascii_lowercase();
        self.active_unreviewed_baselines.get(&key).cloned()
    }

    pub fn clear_unreviewed_baseline(&mut self, workspace_root: &Path, raw_path: &str) {
        let key = normalize_rel_path(workspace_root, raw_path).to_ascii_lowercase();
        self.active_unreviewed_baselines.remove(&key);
    }

    pub fn clear_all_unreviewed_baselines(&mut self) {
        self.active_unreviewed_baselines.clear();
    }

    pub fn take_all_unreviewed_baselines(&mut self) -> Vec<FileBaselineSnapshot> {
        self.active_unreviewed_baselines.drain().map(|(_, v)| v).collect()
    }

    pub fn load_all_checkpoints(workspace_root: &Path) -> Vec<TurnCheckpointRecord> {
        let dir = checkpoints_dir_for_root(workspace_root);
        let Ok(entries) = fs::read_dir(&dir) else {
            return Vec::new();
        };
        let mut list = Vec::new();
        for entry in entries.flatten() {
            let p = entry.path();
            if p.extension().and_then(|s| s.to_str()) == Some("json") {
                if let Ok(raw) = fs::read_to_string(&p) {
                    if let Ok(rec) = serde_json::from_str::<TurnCheckpointRecord>(&raw) {
                        list.push(rec);
                    }
                }
            }
        }
        list.sort_by(|a, b| a.timestamp.cmp(&b.timestamp).then(a.turn_index.cmp(&b.turn_index)));
        list
    }

    pub fn list_checkpoint_items(workspace_root: &Path, session_id: Option<&str>) -> Vec<CheckpointListItem> {
        Self::load_all_checkpoints(workspace_root)
            .into_iter()
            .filter(|c| session_id.map(|sid| c.session_id == sid).unwrap_or(true))
            .map(|c| CheckpointListItem {
                checkpoint_id: c.checkpoint_id,
                turn_index: c.turn_index,
                session_id: c.session_id,
                message_id: c.message_id,
                timestamp: c.timestamp,
                prompt_summary: c.prompt_summary,
                files_touched: c.files.into_iter().map(|f| f.path).collect(),
            })
            .collect()
    }

    pub fn restore_to_checkpoint(
        &mut self,
        workspace_root: &Path,
        checkpoint_id: &str,
    ) -> Result<(TurnCheckpointRecord, Vec<RestoredFileResult>), String> {
        let all = Self::load_all_checkpoints(workspace_root);
        let Some(target_pos) = all.iter().position(|c| c.checkpoint_id == checkpoint_id) else {
            return Err(format!("Checkpoint '{}' not found", checkpoint_id));
        };
        let target = all[target_pos].clone();

        // Collect earliest pre-turn baseline for every file touched in target..end
        // Iterating from newest down to target so the earliest snapshot overwrites later ones.
        let mut earliest_by_path: HashMap<String, FileBaselineSnapshot> = HashMap::new();
        for ckpt in all[target_pos..].iter().rev() {
            for f in &ckpt.files {
                earliest_by_path.insert(f.path.to_ascii_lowercase(), f.clone());
            }
        }

        let mut restored_files = Vec::new();
        for (_, snap) in earliest_by_path {
            let res = safe_restore_file_on_disk(workspace_root, &snap)?;
            restored_files.push(res);
        }

        // Remove rolled-back checkpoint files (target and all subsequent turns)
        let dir = checkpoints_dir_for_root(workspace_root);
        for ckpt in &all[target_pos..] {
            let p = dir.join(format!("{}.json", ckpt.checkpoint_id));
            let _ = fs::remove_file(p);
        }

        self.active_checkpoint = None;
        self.active_unreviewed_baselines.clear();

        Ok((target, restored_files))
    }
}
