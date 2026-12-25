import test from 'node:test';
import assert from 'node:assert/strict';
import { linkifyEscapedText } from '../../src/js/utils/linkifier.js';

test('linkifyEscapedText links relative file:line:col stack frames', () => {
  const input = 'Error at src/js/editor/monaco.js:42:10 inside update';
  const out = linkifyEscapedText(input);
  assert.match(out, /class="ox-file-line-link"/);
  assert.match(out, /data-file-path="src\/js\/editor\/monaco\.js"/);
  assert.match(out, /data-file-line="42"/);
  assert.match(out, /data-col="10"/);
});

test('linkifyEscapedText ignores URLs with ports or protocols', () => {
  const input = 'Visit https://localhost:1420/index.html for docs';
  const out = linkifyEscapedText(input);
  assert.equal(out, input);
});
