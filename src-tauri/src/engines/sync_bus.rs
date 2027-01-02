//! Orbital X — Bidirectional Real-Time Synchronization Bus
//!
//! Broadcasts typed workspace, VFS, Git worktree, terminal test, LSP, Spec Tree,
//! Task DAG, Memory, and Speculative Worker events over Tauri (`orbital:sync-bus`)
//! so Monaco, File Explorer, Status Bar, and the Execution Inspector stay 100% live.

use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

pub const SYNC_BUS_EVENT_NAME: &str = "orbital:sync-bus";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncEventKind {
    FileMutated,
    VfsDiffResolved,
    WorktreeSwitched,
    TerminalTestCompleted,
    LspDiagnosticsUpdated,
    SpecTreeUpdated,
    TaskDagUpdated,
    MemoryLearned,
    SpeculativeMetricsUpdated,
    OrchestratorPhaseChanged,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncBusEvent {
    pub seq: u64,
    pub kind: SyncEventKind,
    pub source: String,
    pub target_path: Option<String>,
    pub summary: String,
    pub payload: serde_json::Value,
    pub timestamp_ms: u64,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Default)]
pub struct SyncBusState {
    next_seq: u64,
    history: VecDeque<SyncBusEvent>,
}

impl SyncBusState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record_event(
        &mut self,
        kind: SyncEventKind,
        source: impl Into<String>,
        target_path: Option<String>,
        summary: impl Into<String>,
        payload: serde_json::Value,
    ) -> SyncBusEvent {
        self.next_seq += 1;
        let ev = SyncBusEvent {
            seq: self.next_seq,
            kind,
            source: source.into(),
            target_path,
            summary: summary.into(),
            payload,
            timestamp_ms: now_ms(),
        };
        if self.history.len() >= 256 {
            self.history.pop_front();
        }
        self.history.push_back(ev.clone());
        ev
    }

    pub fn recent(&self, limit: usize) -> Vec<SyncBusEvent> {
        self.history
            .iter()
            .rev()
            .take(limit.max(1))
            .cloned()
            .collect()
    }
}

pub fn emit_sync_event(
    app: Option<&AppHandle>,
    bus: &mut SyncBusState,
    kind: SyncEventKind,
    source: impl Into<String>,
    target_path: Option<String>,
    summary: impl Into<String>,
    payload: serde_json::Value,
) -> SyncBusEvent {
    let ev = bus.record_event(kind, source, target_path, summary, payload);
    if let Some(handle) = app {
        let _ = handle.emit(SYNC_BUS_EVENT_NAME, &ev);
    }
    ev
}
