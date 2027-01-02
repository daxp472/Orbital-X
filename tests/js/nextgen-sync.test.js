import assert from 'node:assert/strict';
import { test } from 'node:test';

function setupBrowserEnv() {
  const mem = new Map();
  const listeners = new Map();
  if (!globalThis.localStorage) {
    globalThis.localStorage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
      clear: () => mem.clear(),
    };
  }
  if (!globalThis.CustomEvent) {
    globalThis.CustomEvent = class CustomEvent {
      constructor(type, init = {}) {
        this.type = type;
        this.detail = init.detail;
      }
    };
  }
  globalThis.window = {
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
    dispatchEvent: (ev) => {
      for (const fn of listeners.get(ev.type) || []) fn(ev);
      return true;
    },
    location: { origin: 'http://localhost', href: 'http://localhost' },
  };
  if (!globalThis.document) {
    globalThis.document = {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    };
  }
}

setupBrowserEnv();
const { state } = await import('../../src/js/state/store.js');
const syncMod = await import('../../src/js/services/state-sync.js');
const {
  SYNC_EVENT_KINDS,
  initStateSyncBus,
  subscribeSyncEvent,
  publishSyncEvent,
  trackAcceptedAiEdit,
} = syncMod;

test('state-sync bus routes typed events across subscribers and captures manual overrides cleanly', async () => {
  initStateSyncBus();

  const received = [];
  const unsub = subscribeSyncEvent('*', (ev) => received.push(ev));

  await publishSyncEvent({
    kind: SYNC_EVENT_KINDS.WORKTREE_SWITCHED,
    source: 'git_test',
    summary: 'Switched to feature/nextgen',
    payload: { branch: 'feature/nextgen' },
    persistToRust: false,
  });

  window.dispatchEvent(new CustomEvent('orbital:file-written', {
    detail: { path: 'src/api/users.js' },
  }));
  window.dispatchEvent(new CustomEvent('orbital:vfs-file-resolved', {
    detail: { path: 'src/api/users.js', action: 'rejected' },
  }));
  window.dispatchEvent(new CustomEvent('orbital:test-run-completed', {
    detail: { passed: true, command: 'npm test', summary: '12/12 tests passed' },
  }));

  unsub();

  assert.ok(received.some(e => e.kind === SYNC_EVENT_KINDS.WORKTREE_SWITCHED));
  assert.ok(received.some(e => e.kind === SYNC_EVENT_KINDS.FILE_MUTATED && e.targetPath === 'src/api/users.js'));
  assert.ok(received.some(e => e.kind === SYNC_EVENT_KINDS.VFS_DIFF_RESOLVED));
  assert.ok(received.some(e => e.kind === SYNC_EVENT_KINDS.TERMINAL_TEST_COMPLETED));
  assert.ok(Array.isArray(state.sync?.recentEvents) && state.sync.recentEvents.length >= 4);

  // Post-accept manual override tracking shouldn't throw in headless mock mode
  trackAcceptedAiEdit('src/api/users.js', 'const v = 1;');
  window.dispatchEvent(new CustomEvent('orbital:user-saved-file', {
    detail: { path: 'src/api/users.js', content: 'const v = 2;' },
  }));
});
