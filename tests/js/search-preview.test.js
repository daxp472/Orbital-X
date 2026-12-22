import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as searchPreview from '../../src/js/utils/search-preview.js';

const { applyByteRangeReplacements } = searchPreview;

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

test('rejects a preview snapshot that changed after backend search', async () => {
  assert.equal(typeof searchPreview.matchesSearchSnapshot, 'function');
  const matches = [{
    snapshot_hash: 'a6a2635719e5611e669957e3f87f7346ac8f135b39713097e9bcc6be16a65983',
  }];

  assert.equal(await searchPreview.matchesSearchSnapshot('café foo foo\n', matches), true);
  assert.equal(await searchPreview.matchesSearchSnapshot('café bar foo\n', matches), false);
  assert.equal(await searchPreview.matchesSearchSnapshot('café foo foo\n', [{}, ...matches]), false);
});
