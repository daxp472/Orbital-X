// ==========================================================================
// Orbital X — Bidirectional Real-Time Synchronization Bus (state-sync.js)
//
// Keeps Monaco buffers, VFS diff overlay, File Explorer, Git Worktrees,
// Terminal tests, LSP diagnostics, Spec Tree, Task DAG, Speculative Worker
// telemetry, and Hybrid Memory 100% synchronized in real time.
// ==========================================================================

import { state } from '../state/store.js';
import { invoke } from './tauri.js';

export const SYNC_EVENT_KINDS = Object.freeze({
  FILE_MUTATED: 'file_mutated',
  VFS_DIFF_RESOLVED: 'vfs_diff_resolved',
  WORKTREE_SWITCHED: 'worktree_switched',
  TERMINAL_TEST_COMPLETED: 'terminal_test_completed',
  LSP_DIAGNOSTICS_UPDATED: 'lsp_diagnostics_updated',
  SPEC_TREE_UPDATED: 'spec_tree_updated',
  TASK_DAG_UPDATED: 'task_dag_updated',
  MEMORY_LEARNED: 'memory_learned',
  SPECULATIVE_METRICS_UPDATED: 'speculative_metrics_updated',
  ORCHESTRATOR_PHASE_CHANGED: 'orchestrator_phase_changed',
});

const listeners = new Map(); // kind | '*' -> Set<Function>
const recentlyAcceptedFiles = new Map(); // normPath -> { filePath, acceptedContent, timestamp }
let initialized = false;
let tauriBusWired = false;

function ensureSyncState() {
  if (!state.sync) {
    state.sync = {
      specTree: null,
      orchestrator: null,
      speculativeTelemetry: null,
      hybridMemories: [],
      recentEvents: [],
    };
  }
  return state.sync;
}

function normPath(p) {
  return String(p || '').trim().replace(/\\/g, '/').toLowerCase();
}

export function subscribeSyncEvent(kindOrWildcard, handler) {
  const key = kindOrWildcard || '*';
  if (!listeners.has(key)) listeners.set(key, new Set());
  listeners.get(key).add(handler);
  return () => listeners.get(key)?.delete(handler);
}

function notifySubscribers(eventObj) {
  const syncState = ensureSyncState();
  syncState.recentEvents.unshift(eventObj);
  if (syncState.recentEvents.length > 80) {
    syncState.recentEvents.length = 80;
  }

  for (const fn of listeners.get('*') || []) {
    try { fn(eventObj); } catch (e) { console.warn('[SyncBus] subscriber error:', e); }
  }
  for (const fn of listeners.get(eventObj.kind) || []) {
    try { fn(eventObj); } catch (e) { console.warn('[SyncBus] subscriber error:', e); }
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent('orbital:sync-bus-ui', { detail: eventObj }));
  }
}

export async function publishSyncEvent({
  kind,
  source = 'frontend',
  targetPath = null,
  summary = '',
  payload = {},
  persistToRust = true,
} = {}) {
  const localEv = {
    seq: Date.now(),
    kind,
    source,
    targetPath,
    summary,
    payload,
    timestampMs: Date.now(),
  };
  notifySubscribers(localEv);
  if (persistToRust) {
    try {
      await invoke('emit_frontend_sync_event', {
        kind,
        source,
        targetPath,
        summary,
        payload,
      });
    } catch (_) {}
  }
  return localEv;
}

export async function refreshSyncSnapshots() {
  const syncState = ensureSyncState();
  const [specRes, orchRes, specTelRes, memRes] = await Promise.allSettled([
    invoke('get_spec_tree_snapshot'),
    invoke('get_orchestrator_snapshot'),
    invoke('get_speculative_telemetry'),
    invoke('list_hybrid_memories'),
  ]);
  if (specRes.status === 'fulfilled' && specRes.value?.tree) {
    syncState.specTree = specRes.value.tree;
  }
  if (orchRes.status === 'fulfilled' && orchRes.value) {
    syncState.orchestrator = orchRes.value;
  }
  if (specTelRes.status === 'fulfilled' && specTelRes.value) {
    syncState.speculativeTelemetry = specTelRes.value;
  }
  if (memRes.status === 'fulfilled' && Array.isArray(memRes.value)) {
    syncState.hybridMemories = memRes.value;
  }
  return syncState;
}

export function trackAcceptedAiEdit(filePath, acceptedContent) {
  if (!filePath || typeof acceptedContent !== 'string') return;
  recentlyAcceptedFiles.set(normPath(filePath), {
    filePath,
    acceptedContent,
    timestamp: Date.now(),
  });
}

async function handleManualPostAcceptOverride(filePath, newContent) {
  const key = normPath(filePath);
  const rec = recentlyAcceptedFiles.get(key);
  if (!rec) return;
  // Only treat edits within 5 minutes of accepting as an explicit override preference
  if (Date.now() - rec.timestamp > 5 * 60 * 1000) {
    recentlyAcceptedFiles.delete(key);
    return;
  }
  if (typeof newContent === 'string' && newContent.trim() && newContent !== rec.acceptedContent) {
    recentlyAcceptedFiles.delete(key);
    try {
      await invoke('record_user_rejection_feedback', {
        filePath,
        action: 'edited manually after accepting',
        rejectedContent: rec.acceptedContent,
        preferredContent: newContent,
      });
    } catch (_) {}
  }
}

export function initStateSyncBus() {
  ensureSyncState();
  if (initialized) return;
  initialized = true;

  // Bind Tauri Rust -> Frontend push listener
  if (!tauriBusWired && typeof window !== 'undefined' && (window.__TAURI__?.event?.listen || window.__TAURI_INTERNALS__)) {
    tauriBusWired = true;
    const bindListen = window.__TAURI__?.event?.listen
      ? window.__TAURI__.event.listen.bind(window.__TAURI__.event)
      : (ev, cb) => import('@tauri-apps/api/event').then((m) => m.listen(ev, cb));
    bindListen('orbital:sync-bus', (ev) => {
      const payload = ev?.payload;
      if (!payload || !payload.kind) return;
      notifySubscribers(payload);
      if (
        payload.kind === SYNC_EVENT_KINDS.SPEC_TREE_UPDATED ||
        payload.kind === SYNC_EVENT_KINDS.TASK_DAG_UPDATED ||
        payload.kind === SYNC_EVENT_KINDS.MEMORY_LEARNED ||
        payload.kind === SYNC_EVENT_KINDS.ORCHESTRATOR_PHASE_CHANGED ||
        payload.kind === SYNC_EVENT_KINDS.SPECULATIVE_METRICS_UPDATED
      ) {
        refreshSyncSnapshots().catch(() => {});
      }
    }).catch(() => { tauriBusWired = false; });
  }

  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;

  window.addEventListener('orbital:file-written', (e) => {
    const path = e.detail?.path || null;
    if (path) {
      invoke('mark_spec_file_status', {
        filePath: path,
        status: 'modified_pending_review',
      }).catch(() => {});
    }
    publishSyncEvent({
      kind: SYNC_EVENT_KINDS.FILE_MUTATED,
      source: 'vfs_or_editor',
      targetPath: path,
      summary: path ? `Modified ${path}` : 'Workspace file mutated',
      payload: e.detail || {},
      persistToRust: false,
    });
  });

  window.addEventListener('orbital:vfs-file-resolved', (e) => {
    const detail = e.detail || {};
    const status = detail.action === 'accepted' ? 'verified' : 'unverified';
    if (detail.path) {
      invoke('mark_spec_file_status', { filePath: detail.path, status }).catch(() => {});
    }
    publishSyncEvent({
      kind: SYNC_EVENT_KINDS.VFS_DIFF_RESOLVED,
      source: 'vfs_review',
      targetPath: detail.path || null,
      summary: `${detail.action || 'resolved'} ${detail.all ? 'all files' : (detail.path || '')}`,
      payload: detail,
      persistToRust: false,
    });
  });

  window.addEventListener('orbital:user-saved-file', (e) => {
    const { path, content } = e.detail || {};
    if (path && typeof content === 'string') {
      handleManualPostAcceptOverride(path, content);
    }
  });

  window.addEventListener('orbital:worktree-switched', (e) => {
    refreshSyncSnapshots().catch(() => {});
    publishSyncEvent({
      kind: SYNC_EVENT_KINDS.WORKTREE_SWITCHED,
      source: 'git_worktree',
      targetPath: e.detail?.path || null,
      summary: `Switched worktree ${e.detail?.branch || ''}`,
      payload: e.detail || {},
    });
  });

  window.addEventListener('orbital:lsp-diagnostics-updated', (e) => {
    const { path, errorCount } = e.detail || {};
    if (path) {
      invoke('mark_spec_file_status', {
        filePath: path,
        status: Number(errorCount) > 0 ? 'failing_tests' : 'verified',
      }).catch(() => {});
    }
    publishSyncEvent({
      kind: SYNC_EVENT_KINDS.LSP_DIAGNOSTICS_UPDATED,
      source: 'lsp',
      targetPath: path || null,
      summary: `LSP diagnostics (${errorCount ?? 0} error(s))`,
      payload: e.detail || {},
    });
  });

  window.addEventListener('orbital:test-run-completed', (e) => {
    const { passed, command, summary } = e.detail || {};
    publishSyncEvent({
      kind: SYNC_EVENT_KINDS.TERMINAL_TEST_COMPLETED,
      source: 'test_engine',
      targetPath: null,
      summary: summary || (passed ? 'Tests passed' : 'Tests failed'),
      payload: { passed: Boolean(passed), command },
    });
  });
}
