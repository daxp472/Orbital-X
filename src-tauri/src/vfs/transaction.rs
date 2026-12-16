use std::collections::HashMap;
use std::path::{Path, PathBuf};
use crate::vfs::diff_bridge::VfsDiffBridge;
use crate::vfs::overlay::VfsOverlay;
use crate::vfs::types::{VfsCheckpoint, VfsCommitSummary, VfsFileDiff, VfsFileEntry};

pub struct VfsTransactionManager {
    checkpoints: Vec<(VfsCheckpoint, HashMap<String, VfsFileEntry>)>,
}

impl VfsTransactionManager {
    pub fn new() -> Self {
        Self {
            checkpoints: Vec::new(),
        }
    }

    /// Creates a named checkpoint snapshot of current dirty overlay state.
    pub fn create_checkpoint(&mut self, overlay: &VfsOverlay, description: &str) -> VfsCheckpoint {
        let id = format!("ckpt_{}", uuid::Uuid::new_v4().simple());
        let now = chrono::Utc::now().timestamp_millis();
        let dirty = overlay.get_dirty_entries();
        let dirty_files: Vec<String> = dirty.into_iter().map(|(p, _)| p).collect();

        let snapshot = overlay.raw_entries().clone();
        let checkpoint = VfsCheckpoint {
            id: id.clone(),
            timestamp: now,
            description: description.to_string(),
            dirty_files,
        };

        self.checkpoints.push((checkpoint.clone(), snapshot));
        checkpoint
    }

    /// Rolls back the overlay to the specified checkpoint ID, discarding later changes.
    pub fn rollback_to_checkpoint(&mut self, overlay: &mut VfsOverlay, checkpoint_id: &str) -> Result<(), String> {
        let pos = self
            .checkpoints
            .iter()
            .position(|(ckpt, _)| ckpt.id == checkpoint_id)
            .ok_or_else(|| format!("Checkpoint '{}' not found", checkpoint_id))?;

        let (_, snapshot) = &self.checkpoints[pos];
        overlay.restore_entries(snapshot.clone());
        self.checkpoints.truncate(pos + 1);
        Ok(())
    }

    /// Lists all active checkpoint snapshots.
    pub fn list_checkpoints(&self) -> Vec<VfsCheckpoint> {
        self.checkpoints.iter().map(|(ckpt, _)| ckpt.clone()).collect()
    }

    /// Discards all shadow changes and rolls back to clean disk baseline.
    pub fn rollback_all(&mut self, overlay: &mut VfsOverlay) {
        overlay.discard_all();
        self.checkpoints.clear();
    }

    /// Alias for commit_atomic.
    pub fn commit_all(&mut self, overlay: &mut VfsOverlay) -> Result<VfsCommitSummary, String> {
        self.commit_atomic(overlay)
    }

    /// Gathers diffs for all current dirty or deleted files against their disk baselines.
    pub fn compute_all_diffs(&self, overlay: &VfsOverlay) -> Vec<VfsFileDiff> {
        let dirty = overlay.get_dirty_entries();
        dirty
            .iter()
            .map(|(path, entry)| VfsDiffBridge::compute_file_diff(path, entry))
            .collect()
    }

    /// Atomically commits all dirty files to physical disk with automatic backup.
    pub fn commit_atomic(&mut self, overlay: &mut VfsOverlay) -> Result<VfsCommitSummary, String> {
        let dirty_entries = overlay.get_dirty_entries();
        if dirty_entries.is_empty() {
            return Ok(VfsCommitSummary {
                committed_files: Vec::new(),
                created_files: Vec::new(),
                deleted_files: Vec::new(),
                total_additions: 0,
                total_deletions: 0,
                backup_dir: None,
            });
        }

        let root = overlay.root_path().to_path_buf();
        let ts = chrono::Local::now().format("%Y%m%d_%H%M%S");
        let backup_dir = root.join(".orbital").join("vfs_backups").join(format!("backup_{}", ts));
        let mut backup_created = false;

        let mut committed = Vec::new();
        let mut created = Vec::new();
        let mut deleted = Vec::new();
        let mut total_add = 0;
        let mut total_del = 0;
        let mut rollback_snapshots: Vec<(std::path::PathBuf, Option<Vec<u8>>)> = Vec::new();

        for (rel_path, entry) in dirty_entries {
            let disk_path = root.join(&rel_path);
            let prev_bytes = if disk_path.is_file() {
                std::fs::read(&disk_path).ok()
            } else {
                None
            };
            rollback_snapshots.push((disk_path, prev_bytes));

            match Self::commit_entry_to_disk(
                &root,
                &rel_path,
                entry,
                &backup_dir,
                &mut backup_created,
            ) {
                Ok((is_del, is_new, add, del)) => {
                    total_add += add;
                    total_del += del;
                    if is_del {
                        deleted.push(rel_path);
                    } else if is_new {
                        created.push(rel_path);
                    } else {
                        committed.push(rel_path);
                    }
                }
                Err(err) => {
                    // Roll back every file already touched on disk in reverse order and preserve overlay
                    for (rb_path, rb_bytes) in rollback_snapshots.into_iter().rev() {
                        match rb_bytes {
                            Some(bytes) => {
                                if let Some(parent) = rb_path.parent() {
                                    let _ = std::fs::create_dir_all(parent);
                                }
                                let _ = crate::portable::safe_atomic_write(&rb_path, &bytes);
                            }
                            None => {
                                if rb_path.exists() {
                                    let _ = std::fs::remove_file(&rb_path);
                                }
                            }
                        }
                    }
                    return Err(format!(
                        "Atomic VFS commit rolled back after failure on '{}': {}",
                        rel_path, err
                    ));
                }
            }
        }

        // Clear overlay only after all entries committed cleanly
        overlay.discard_all();
        self.checkpoints.clear();

        Ok(VfsCommitSummary {
            committed_files: committed,
            created_files: created,
            deleted_files: deleted,
            total_additions: total_add,
            total_deletions: total_del,
            backup_dir: if backup_created {
                Some(backup_dir.to_string_lossy().to_string())
            } else {
                None
            },
        })
    }

    /// Atomically commits a single staged shadow file to physical disk with backup.
    pub fn commit_file(&mut self, overlay: &mut VfsOverlay, path: &Path) -> Result<VfsCommitSummary, String> {
        let taken = overlay.take_dirty_entry(path)?;
        let Some((rel_path, entry)) = taken else {
            return Ok(VfsCommitSummary {
                committed_files: Vec::new(),
                created_files: Vec::new(),
                deleted_files: Vec::new(),
                total_additions: 0,
                total_deletions: 0,
                backup_dir: None,
            });
        };

        let root = overlay.root_path().to_path_buf();
        let ts = chrono::Local::now().format("%Y%m%d_%H%M%S");
        let backup_dir = root.join(".orbital").join("vfs_backups").join(format!("backup_{}", ts));
        let mut backup_created = false;

        let (is_del, is_new, add, del) = Self::commit_entry_to_disk(
            &root,
            &rel_path,
            &entry,
            &backup_dir,
            &mut backup_created,
        )?;

        Ok(VfsCommitSummary {
            committed_files: if !is_del && !is_new { vec![rel_path.clone()] } else { Vec::new() },
            created_files: if !is_del && is_new { vec![rel_path.clone()] } else { Vec::new() },
            deleted_files: if is_del { vec![rel_path] } else { Vec::new() },
            total_additions: add,
            total_deletions: del,
            backup_dir: if backup_created {
                Some(backup_dir.to_string_lossy().to_string())
            } else {
                None
            },
        })
    }

    /// Rolls back uncommitted shadow changes for a single file.
    pub fn rollback_file(&mut self, overlay: &mut VfsOverlay, path: &Path) -> Result<bool, String> {
        Ok(overlay.discard_file(path)?.unwrap_or(false))
    }

    fn commit_entry_to_disk(
        root: &Path,
        rel_path: &str,
        entry: &VfsFileEntry,
        backup_dir: &Path,
        backup_created: &mut bool,
    ) -> Result<(bool, bool, usize, usize), String> {
        let target_disk_path = root.join(rel_path);
        let diff = VfsDiffBridge::compute_file_diff(rel_path, entry);

        if target_disk_path.is_file() {
            if !*backup_created {
                std::fs::create_dir_all(backup_dir).map_err(|e| {
                    format!("Failed to create VFS backup directory: {}", e)
                })?;
                *backup_created = true;
            }
            let backup_file = backup_dir.join(rel_path);
            if let Some(parent) = backup_file.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let _ = std::fs::copy(&target_disk_path, &backup_file);
        }

        if entry.is_deleted {
            if target_disk_path.exists() {
                if let Ok(meta) = std::fs::metadata(&target_disk_path) {
                    let mut perms = meta.permissions();
                    if perms.readonly() {
                        perms.set_readonly(false);
                        let _ = std::fs::set_permissions(&target_disk_path, perms);
                    }
                }
                std::fs::remove_file(&target_disk_path)
                    .map_err(|e| format!("Failed to delete file '{}': {}", rel_path, e))?;
            }
            return Ok((true, false, diff.additions, diff.deletions));
        }

        let is_new = !target_disk_path.exists();
        if let Some(parent) = target_disk_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| {
                format!("Failed to create parent directory for '{}': {}", rel_path, e)
            })?;
        }

        let tmp_file = parent_dir(&target_disk_path).join(format!(
            ".orbital_tmp_{}_{}.tmp",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));

        std::fs::write(&tmp_file, &entry.content)
            .map_err(|e| format!("Failed to write tmp file for '{}': {}", rel_path, e))?;

        if let Err(_err) = std::fs::rename(&tmp_file, &target_disk_path) {
            #[cfg(windows)]
            {
                let _ = std::fs::remove_file(&target_disk_path);
                if let Err(e2) = std::fs::rename(&tmp_file, &target_disk_path) {
                    let _ = std::fs::remove_file(&tmp_file);
                    return Err(format!("Atomic commit rename failed for '{}': {}", rel_path, e2));
                }
            }
            #[cfg(not(windows))]
            {
                let _ = std::fs::remove_file(&tmp_file);
                return Err(format!("Atomic commit rename failed for '{}': {}", rel_path, _err));
            }
        }

        Ok((false, is_new, diff.additions, diff.deletions))
    }
}

fn parent_dir(p: &Path) -> PathBuf {
    p.parent().unwrap_or_else(|| Path::new(".")).to_path_buf()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_per_file_commit_and_rollback() {
        let root = std::env::temp_dir().join(format!("ox_vfs_test_{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root).unwrap();
        let existing_path = root.join("existing.txt");
        std::fs::write(&existing_path, b"hello\n").unwrap();

        let mut overlay = VfsOverlay::new(root.clone());
        let mut tx = VfsTransactionManager::new();

        overlay.write(Path::new("existing.txt"), b"hello world\n".to_vec()).unwrap();
        overlay.write(Path::new("brand_new.txt"), b"new file\n".to_vec()).unwrap();

        // Rollback only brand_new.txt -> returns true (was new in shadow)
        let was_new = tx.rollback_file(&mut overlay, Path::new("brand_new.txt")).unwrap();
        assert!(was_new);
        assert!(!root.join("brand_new.txt").exists());

        // Commit only existing.txt
        let summary = tx.commit_file(&mut overlay, Path::new("existing.txt")).unwrap();
        assert_eq!(summary.committed_files, vec!["existing.txt".to_string()]);
        assert_eq!(std::fs::read_to_string(&existing_path).unwrap(), "hello world\n");

        let _ = std::fs::remove_dir_all(&root);
    }
}
