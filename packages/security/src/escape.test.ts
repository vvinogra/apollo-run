import { test } from 'node:test';
import assert from 'node:assert/strict';
import { escapeHtml, sanitizeForTerminal } from './escape.js';
import { redact, createRedactor, redactForms, secretForms } from './redact.js';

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

test('secretForms + redactForms redact exactly as redact does, longest form first', () => {
  const secrets = ['p@ss w/rd', 'secret', 'supersecret', 'ab', undefined];
  const ordered = secretForms(secrets);
  assert.ok(ordered.includes('p%40ss%20w%2Frd'), 'encoded forms are included');
  assert.ok(!ordered.includes('ab'), 'short secrets are skipped');
  for (let i = 1; i < ordered.length; i++) assert.ok(ordered[i - 1]!.length >= ordered[i]!.length, 'longest first');
  const text = 'k=supersecret q=p%40ss%20w%2Frd s=secret ab';
  assert.equal(redactForms(text, ordered), redact(text, secrets));
  assert.equal(redactForms(text, ordered), 'k=*** q=*** s=*** ab');
});

test('sanitizeForTerminal strips zero-width and invisible characters', () => {
  assert.equal(sanitizeForTerminal('a​b‌c‍d﻿e⁠f᠎g'), 'abcdefg');
});

test('redact covers form, JSON, HTML and base64 encodings of a secret', () => {
  const sec = "p@ss!(w)~d'*";
  for (const [label, text] of [
    ['form', new URLSearchParams({ p: sec }).toString()],
    ['form lower-case', new URLSearchParams({ p: sec }).toString().toLowerCase()],
    ['json', JSON.stringify({ p: sec })],
    ['html', `<td>${escapeHtml(sec)}</td>`],
  ] as const) {
    const out = redact(text, [sec]);
    assert.ok(out.includes('***'), `${label}: ${out}`);
    assert.ok(!out.includes('ss!') && !out.includes('ss%21') && !out.includes('ss%2') , `${label} leaked: ${out}`);
  }
  const quoted = 'a"b\\c/d';
  assert.equal(redact(JSON.stringify({ p: quoted }), [quoted]), '{"p":"***"}');
  assert.equal(redact('{"p":"a\\"b\\\\c\\/d"}', [quoted]), '{"p":"***"}');
  assert.equal(redact(`<i>${escapeHtml('x<y&z"q')}</i>`, ['x<y&z"q']), '<i>***</i>');
  assert.equal(redact('<i>it&#x27;s&#34;</i>', ['it\'s"']), '<i>***</i>');
  // HTTP Basic auth: the password sits at any byte offset inside base64(user:password).
  for (const user of ['u', 'us', 'usr', 'user']) {
    const pw = 'hunter22-secret';
    const b64 = Buffer.from(`${user}:${pw}`).toString('base64');
    const out = redact(`Authorization: Basic ${b64}`, [pw]);
    assert.ok(out.includes('***'), out);
    const left = out.slice('Authorization: Basic '.length).split('***').join('');
    assert.ok(left.length <= 12, `too much base64 left (${left}) for ${user}`);
    const url = Buffer.from(`${user}:${pw}?>?>`).toString('base64url');
    assert.ok(redact(url, [pw]).includes('***'), `base64url ${user}`);
  }
  // Short secrets skip base64 matching so logs are not shredded.
  assert.equal(redact('YWJj', ['abc']), 'YWJj');
});
