import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { SecretVault, ShortSecretError, containsSecretPlaceholder } from './secrets.js';

const vault = new SecretVault({ password: 'hunter2!', email: 'qa@example.com', pin: '12' }, { allowShortSecrets: true });

test('placeholderFor returns the placeholder and rejects unknown names', () => {
  assert.equal(vault.placeholderFor('password'), '${secrets.password}');
  assert.throws(() => vault.placeholderFor('nope'), /unknown secret "nope".*known secrets: email, password, pin/);
});

test('resolve swaps placeholders for real values (device typing only)', () => {
  assert.equal(vault.resolve('${secrets.email} / ${secrets.password}'), 'qa@example.com / hunter2!');
  assert.equal(vault.resolve('no secrets here ${variables.x}'), 'no secrets here ${variables.x}');
});

test('resolve refuses to type an unknown placeholder literally', () => {
  assert.throws(() => vault.resolve('${secrets.missing}'), /unknown secret "missing"/);
});

test('scrub replaces real values with placeholders', () => {
  assert.equal(vault.scrub('typed hunter2! into Password'), 'typed ${secrets.password} into Password');
  assert.equal(vault.scrub('user=xqa@example.comy'), 'user=x${secrets.email}y');
  assert.equal(vault.scrub(undefined), undefined);
  assert.equal(vault.scrub(''), '');
});

test('scrub prefers the longest value when one secret contains another (finalrun #178)', () => {
  const v = new SecretVault({ short: 'abc', long: 'xxabcxx' });
  assert.equal(v.scrub('val xxabcxx and abc'), 'val ${secrets.long} and ${secrets.short}');
});

test('scrub leaves placeholder tokens intact even when a value occurs inside them', () => {
  const v = new SecretVault({ password: 'password' });
  assert.equal(v.scrub('Enter ${secrets.password} then password'), 'Enter ${secrets.password} then ${secrets.password}');
});

test('scrub catches JSON-escaped, URL-encoded and HTML-escaped forms', () => {
  const v = new SecretVault({ token: 'a"b c&d<e' });
  assert.equal(v.scrub(JSON.stringify({ t: 'a"b c&d<e' })), '{"t":"${secrets.token}"}');
  assert.equal(v.scrub(`?q=${encodeURIComponent('a"b c&d<e')}`), '?q=${secrets.token}');
  assert.equal(v.scrub('<p>a&quot;b c&amp;d&lt;e</p>'), '<p>${secrets.token}</p>');
});

test('values shorter than 3 characters are refused unless allowed; then not scrubbed and reported', () => {
  assert.throws(() => new SecretVault({ pin: '12', ok: 'long enough' }), (e: unknown) => e instanceof ShortSecretError && /"pin"/.test(e.message));
  assert.equal(vault.scrub('pin 12'), 'pin 12');
  assert.deepEqual(vault.unscrubbableNames(), ['pin']);
});

test('scrubDeep walks objects, arrays and keys', () => {
  const data = { steps: [{ text: 'typed hunter2!' }], 'qa@example.com': 1, n: 3, nested: { list: ['hunter2!'] } };
  assert.deepEqual(vault.scrubDeep(data), {
    steps: [{ text: 'typed ${secrets.password}' }],
    '${secrets.email}': 1,
    n: 3,
    nested: { list: ['${secrets.password}'] },
  });
});

test('the vault never serialises or prints its values', () => {
  assert.doesNotMatch(JSON.stringify({ vault }), /hunter2|qa@example/);
  assert.doesNotMatch(inspect(vault), /hunter2|qa@example/);
  assert.doesNotMatch(String(Object.keys(vault)), /hunter2/);
  assert.deepEqual(vault.names, ['email', 'password', 'pin']);
});

test('containsSecretPlaceholder', () => {
  assert.equal(containsSecretPlaceholder('x ${secrets.a}'), true);
  assert.equal(containsSecretPlaceholder('x ${variables.a}'), false);
});

test('an empty vault scrubs nothing', () => {
  assert.equal(SecretVault.empty().scrub('anything'), 'anything');
});

test('scrub masks the NFC and NFD forms of a value, and their encodings', () => {
  const composed = 'José-secret'; // é as one code point (NFC)
  const decomposed = 'José-secret'; // e + combining acute (NFD)
  for (const [stored, other] of [[composed, decomposed], [decomposed, composed]] as const) {
    const v = new SecretVault({ name: stored });
    assert.equal(v.scrub(`hi ${other}!`), 'hi ${secrets.name}!');
    assert.equal(v.scrub(`hi ${stored}!`), 'hi ${secrets.name}!');
    assert.equal(v.scrub(`q=${encodeURIComponent(other)}`), 'q=${secrets.name}');
    assert.equal(v.scrub(`b=${Buffer.from(other, 'utf8').toString('base64')}`), 'b=${secrets.name}');
    const bytes = Buffer.from(`log: ${other}\n`, 'utf8');
    assert.equal(v.scrubBytes(bytes).toString('utf8'), 'log: ${secrets.name}\n');
  }
});
