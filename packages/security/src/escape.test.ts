import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, sanitizeForTerminal } from './escape.js';
import { redact, createRedactor } from './redact.js';

test('escapeHtml neutralises markup and attribute breakouts', () => {
  assert.equal(escapeHtml('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
  assert.equal(escapeHtml(`'a' & \`b\``), '&#39;a&#39; &amp; &#96;b&#96;');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(42), '42');
});

test('sanitizeForTerminal strips ANSI, OSC, control chars and bidi overrides', () => {
  assert.equal(sanitizeForTerminal('\x1b[31mred\x1b[0m'), 'red');
  assert.equal(sanitizeForTerminal('\x1b]0;pwned title\x07ok'), 'ok');
  assert.equal(sanitizeForTerminal('\x1b]8;;https://evil.test\x1b\\link\x1b]8;;\x1b\\'), 'link');
  assert.equal(sanitizeForTerminal('PASS\rFAIL'), 'PASSFAIL');
  assert.equal(sanitizeForTerminal('a\x00b\x07c\x7fd\x85e\x9b1mf'), 'abcdef');
  assert.equal(sanitizeForTerminal('x‮evil⁦y'), 'xevily');
  assert.equal(sanitizeForTerminal('l1\r\nl2\tz'), 'l1\nl2\tz');
  assert.equal(sanitizeForTerminal('l1\nl2', { keepNewlines: false }), 'l1 l2');
  assert.equal(sanitizeForTerminal('abcdef', { maxLength: 4 }), 'abc…');
  assert.equal(sanitizeForTerminal('\x1bcreset'), 'reset');
});

test('redact replaces secrets longest first, including URL-encoded forms', () => {
  assert.equal(redact('token=abc123 and abc123', ['abc123']), 'token=*** and ***');
  assert.equal(redact('k=supersecret', ['secret', 'supersecret']), 'k=***');
  assert.equal(redact('GET /x?p=p%40ss%20w%2Frd', ['p@ss w/rd']), 'GET /x?p=***');
  assert.equal(redact('form p%40ss+w%2Frd', ['p@ss w/rd']), 'form ***');
  assert.equal(redact('lower p%40ss%2frd', ['p@ss/rd']), 'lower ***');
  assert.equal(redact('keep a short', ['a', '', undefined, null]), 'keep a short');
  assert.equal(redact('regex chars a.*b stay literal axxb', ['a.*b']), 'regex chars *** stay literal axxb');
  assert.equal(createRedactor(['hunter2'])('pw hunter2'), 'pw ***');
});
