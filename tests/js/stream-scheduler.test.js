import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  StreamFrameScheduler,
  splitStableMarkdownBlocks,
  isPinnedNearBottom,
} from '../../src/js/utils/stream-scheduler.js';

test('StreamFrameScheduler coalesces burst tokens into 1 RAF flush and flushes immediately on flushNow', () => {
  let nextId = 1;
  const scheduled = new Map();
  const cancelled = [];
  const flushes = [];

  const scheduler = new StreamFrameScheduler({
    requestFrame: (cb) => {
      const id = nextId++;
      scheduled.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      cancelled.push(id);
      scheduled.delete(id);
    },
    onFlush: (payload) => flushes.push(payload),
  });

  // Burst 20 tokens before frame paints
  for (let i = 0; i < 20; i++) {
    scheduler.enqueue(`tok${i} `);
  }
  assert.equal(scheduled.size, 1, 'Multiple tokens within one frame must coalesce into 1 RAF');
  assert.equal(flushes.length, 0);

  // Trigger the single animation frame
  const [[rafId, cb]] = scheduled.entries();
  scheduled.delete(rafId);
  cb(16.6);
  assert.equal(flushes.length, 1);
  assert.equal(flushes[0].fullText, Array.from({ length: 20 }, (_, i) => `tok${i} `).join(''));

  // Enqueue another delta and immediately flush on tool boundary
  scheduler.enqueue('tail-before-tool');
  assert.equal(scheduled.size, 1);
  scheduler.flushNow();
  assert.equal(cancelled.length, 1);
  assert.equal(scheduled.size, 0);
  assert.equal(flushes.length, 2);
  assert.equal(flushes[1].delta, 'tail-before-tool');
});

test('splitStableMarkdownBlocks freezes closed prose and fenced code blocks without breaking open fences', () => {
  const closedDoc = [
    'Intro paragraph explaining the architecture.',
    '',
    '```js',
    'function alpha() {',
    '',
    '  return 1;',
    '}',
    '```',
    '',
    'Currently streaming trailing sentence',
  ].join('\n');

  const res = splitStableMarkdownBlocks(closedDoc);
  assert.equal(res.frozenBlocks.length, 2);
  assert.match(res.frozenBlocks[0], /^Intro paragraph/);
  assert.match(res.frozenBlocks[1], /^```js[\s\S]*```/);
  assert.equal(res.activeTail, 'Currently streaming trailing sentence');

  // Unclosed fence with blank lines inside MUST remain in activeTail (not split mid-code)
  const openFenceDoc = [
    'Done intro.',
    '',
    '```rust',
    'fn partial() {',
    '',
    '    let x = 42;',
  ].join('\n');

  const openRes = splitStableMarkdownBlocks(openFenceDoc);
  assert.equal(openRes.frozenBlocks.length, 1);
  assert.match(openRes.frozenBlocks[0], /^Done intro\./);
  assert.ok(openRes.activeTail.startsWith('```rust\n'));
  assert.ok(openRes.activeTail.includes('let x = 42;'));
});

test('isPinnedNearBottom respects 80px threshold for smart scroll lock', () => {
  assert.equal(isPinnedNearBottom({ scrollHeight: 1200, scrollTop: 721, clientHeight: 400 }), true);
  assert.equal(isPinnedNearBottom({ scrollHeight: 1200, scrollTop: 720, clientHeight: 400 }), false);
  assert.equal(isPinnedNearBottom({ scrollHeight: 1200, scrollTop: 500, clientHeight: 400 }), false);
});
