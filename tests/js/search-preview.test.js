import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyByteRangeReplacements } from '../../src/js/utils/search-preview.js';

test('applies multiple byte-range replacements from right to left', () => {
  const content = 'foo foo';
  const bytes = new TextEncoder().encode(content);

  assert.equal(applyByteRangeReplacements(content, [
    { start: 0, end: 3, replacement: 'bar' },
    { start: 4, end: bytes.length, replacement: 'baz' },
  ]), 'bar baz');
});

test('applies a byte range after non-ASCII text', () => {
  const content = 'café foo';
  const start = new TextEncoder().encode('café ').length;

  assert.equal(applyByteRangeReplacements(content, [
    { start, end: start + 3, replacement: 'bar' },
  ]), 'café bar');
});

test('rejects overlapping and out-of-range byte patches', () => {
  assert.throws(() => applyByteRangeReplacements('abcdef', [
    { start: 1, end: 4, replacement: 'x' },
    { start: 3, end: 5, replacement: 'y' },
  ]), /overlap/i);

  assert.throws(() => applyByteRangeReplacements('abc', [
    { start: 1, end: 4, replacement: 'x' },
  ]), /range|bounds/i);
});
