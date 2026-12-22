import test from 'node:test';
import assert from 'node:assert/strict';

const terminalLayout = await import('../../src/js/utils/terminal-layout.js').catch(() => null);

test('normalizes persisted terminal split ratios to the supported presets', () => {
  assert.ok(terminalLayout);
  assert.equal(terminalLayout.normalizeTerminalSplitRatio(undefined), 0.5);
  assert.equal(terminalLayout.normalizeTerminalSplitRatio(0.5), 0.5);
  assert.equal(terminalLayout.normalizeTerminalSplitRatio(1 / 3), 1 / 3);
  assert.equal(terminalLayout.normalizeTerminalSplitRatio(0.4), 0.5);
});

test('clamps a dragged split ratio to the usable pane bounds', () => {
  assert.ok(terminalLayout);
  assert.equal(terminalLayout.clampTerminalSplitRatio(0.1), 0.25);
  assert.equal(terminalLayout.clampTerminalSplitRatio(0.47), 0.47);
  assert.equal(terminalLayout.clampTerminalSplitRatio(0.9), 0.75);
});
