import assert from 'node:assert/strict';
import { test } from 'node:test';

function installMinimalBrowserShims() {
  const mem = new Map();
  if (!globalThis.localStorage) {
    globalThis.localStorage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => mem.set(k, String(v)),
      removeItem: (k) => mem.delete(k),
      clear: () => mem.clear(),
    };
  }
  if (!globalThis.window) {
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
      location: { origin: 'http://localhost', href: 'http://localhost' },
    };
  }
  if (!globalThis.document) {
    globalThis.document = {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
      createElement: () => ({
        style: {},
        classList: { add: () => {}, remove: () => {} },
        appendChild: () => {},
        addEventListener: () => {},
        innerHTML: '',
        textContent: '',
      }),
      addEventListener: () => {},
    };
  }
}

installMinimalBrowserShims();
const contextEngine = await import('../../src/js/agent/context-engine.js');
const {
  assembleStaticSystemPrefix,
  assembleDynamicTailContext,
  filterSchemasForTurn,
} = contextEngine;

test('assembleStaticSystemPrefix stays byte-identical while dynamic tail mutates across steps', () => {
  const sharedConfig = {
    mode: 'agent_pro',
    workspaceRoot: 'd:/projects/demo-app',
    modeInstructions: '## TYPE: CHAT | MODE: AGENT AGENT_PRO (FULL MUTATIONS)',
    feedbackDirectives: '',
    schemaTokens: 624,
    parallelAgentsEnabled: true,
  };

  const prefixStep1 = assembleStaticSystemPrefix(sharedConfig);
  const tailStep1 = assembleDynamicTailContext({
    missionAnchorBlock: '## [GOAL ANCHOR]\nStep=1 | Target=auth.js',
    activeEditorContext: 'Active file: src/auth.js',
    liveTodoBlock: '- [in_progress] Update login handler',
    completedActionsBlock: '',
    pageInBlock: '## [RAM PAGE-IN]\nChunk A (ts=1001)',
  });

  const prefixStep2 = assembleStaticSystemPrefix(sharedConfig);
  const tailStep2 = assembleDynamicTailContext({
    missionAnchorBlock: '## [GOAL ANCHOR]\nStep=2 | Target=session.js',
    activeEditorContext: 'Active file: src/session.js',
    liveTodoBlock: '- [completed] Update login handler\n- [in_progress] Verify session tokens',
    completedActionsBlock: 'Wrote/modified file: src/auth.js',
    laneDirective: '## [COOPERATIVE SPECULATIVE LANE 2]',
    pageInBlock: '## [RAM PAGE-IN]\nChunk B (ts=9999)',
  });

  assert.equal(prefixStep1, prefixStep2, 'Static KV-cache prefix must be byte-identical across steps');
  assert.notEqual(tailStep1, tailStep2, 'Dynamic tail must reflect updated per-step context');
  assert.ok(prefixStep1.includes('edit_symbol_body'), 'Static prefix should instruct models to prefer edit_symbol_body');
  assert.ok(!prefixStep1.includes('Active file:'), 'Volatile active editor path must not leak into static prefix');
});

test('filterSchemasForTurn emits deterministically sorted schemas with edit_symbol_body', () => {
  const ollamaPlan = filterSchemasForTurn({
    mode: 'dev',
    interactionType: 'chat',
    promptText: 'Update computeTax in billing.js',
    provider: 'ollama',
    model: 'qwen3:8b',
  });
  assert.ok(ollamaPlan.allowedTools.includes('edit_symbol_body'));
  assert.deepEqual(ollamaPlan.allowedTools, [...ollamaPlan.allowedTools].sort());

  const askPlan = filterSchemasForTurn({
    mode: 'dev',
    interactionType: 'ask',
    promptText: 'Explain computeTax in billing.js',
    provider: 'openai',
    model: 'gpt-4o',
  });
  assert.ok(!askPlan.allowedTools.includes('edit_symbol_body'));
  assert.ok(!askPlan.allowedTools.includes('write_file'));
  assert.deepEqual(askPlan.allowedTools, [...askPlan.allowedTools].sort());
});
