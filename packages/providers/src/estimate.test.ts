import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateTokens, CHARS_PER_TOKEN, IMAGE_TOKENS } from './estimate.js';

test('estimateTokens: text at CHARS_PER_TOKEN characters a token (rounded up), a fixed cost per image', () => {
  assert.equal(CHARS_PER_TOKEN, 3.5);
  assert.equal(estimateTokens('', []), 0);
  assert.equal(estimateTokens('', [{ role: 'user', content: 'abcdefg' }]), 2);
  assert.equal(estimateTokens('abc', [{ role: 'user', content: [{ type: 'text', text: 'defg' }, { type: 'image', image: new Uint8Array([1]) }] }]), 2 + IMAGE_TOKENS);
  assert.equal(estimateTokens('abcd', [{ role: 'assistant', content: 'abcd' }], { charsPerToken: 4 }), 2);
  assert.equal(estimateTokens('', [{ role: 'user', content: [{ type: 'image', image: 'x' }, { type: 'image', image: 'y' }] }], { imageTokens: 10 }), 20);
});
