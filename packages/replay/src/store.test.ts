import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ResolvedAction } from '@appolo/agent';
import { CACHE_SCHEMA_VERSION, baseKey, cacheFileName, stepKeys, type CacheScope } from './key.js';
import { FileReplayCache, MemoryReplayCache, type ReplayCache } from './store.js';
import type { StepEntryInput } from './schema.js';

const scope: CacheScope = { testId: 'auth/login', platform: 'android', appVersion: '1.2.3' };

const tap = (text: string): ResolvedAction & { selector: { text: string; bounds: { x: number; y: number; width: number; height: number } } } => ({
  action: { type: 'tap', target: { x: 10, y: 20 } },
  selector: { text, bounds: { x: 0, y: 0, width: 20, height: 40 } },
  before: 'a'.repeat(64),
  after: 'b'.repeat(64),
});

function entries(s: CacheScope, texts: string[]): StepEntryInput[] {
  return stepKeys(s, texts).map((key, index) => ({ index, key, profile: 'flash', actions: [tap(texts[index]!)] }));
}

function tempDir(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'appolo-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const silent = { warn: () => undefined };

test('stepKeys: chained, deterministic, editing step i changes i and later only', () => {
  const a = stepKeys(scope, ['open app', 'tap login', 'type email', 'submit']);
  assert.deepEqual(stepKeys(scope, ['open app', 'tap login', 'type email', 'submit']), a);
  assert.ok(a.every((k) => /^[0-9a-f]{64}$/.test(k)));
  assert.equal(new Set(a).size, 4);
  const b = stepKeys(scope, ['open app', 'tap login', 'type e-mail', 'submit']);
  assert.deepEqual(b.slice(0, 2), a.slice(0, 2));
  assert.notEqual(b[2], a[2]);
  assert.notEqual(b[3], a[3]);
  // Same text at the same position after a different prefix gets a different key.
  assert.notEqual(stepKeys(scope, ['x', 'submit'])[1], stepKeys(scope, ['y', 'submit'])[1]);
  // Concatenation is unambiguous.
  assert.notEqual(stepKeys(scope, ['ab', 'c'])[1], stepKeys(scope, ['a', 'bc'])[1]);
});

test('keys depend on test id, platform and app version', () => {
  const base = baseKey(scope);
  assert.notEqual(baseKey({ ...scope, testId: 'auth/logout' }), base);
  assert.notEqual(baseKey({ ...scope, platform: 'ios' }), base);
  assert.notEqual(baseKey({ ...scope, appVersion: '1.2.4' }), base);
  assert.notEqual(stepKeys({ ...scope, appVersion: '1.2.4' }, ['a'])[0], stepKeys(scope, ['a'])[0]);
});

test('cacheFileName: one safe segment for odd ids, distinct ids never collide', () => {
  const ids = ['../x', 'a/b', 'a_b', 'a\\b', '..', 'CON', 'login[2]', 'x'.repeat(300), '', '\0'];
  const names = ids.map((id) => cacheFileName(id, 'android'));
  for (const n of names) {
    assert.match(n, /^[A-Za-z0-9_-]+-[0-9a-f]{12}\.android\.json$/);
    assert.ok(!n.includes('..') && !n.includes('/') && n.length < 120, n);
  }
  assert.equal(new Set(names).size, names.length);
  assert.notEqual(cacheFileName('a', 'android'), cacheFileName('a', 'ios'));
});

for (const [kind, make] of [
  ['memory', () => new MemoryReplayCache(silent)],
  ['file', (dir: string) => new FileReplayCache(path.join(dir, '.appolo', 'cache'), silent)],
] as const) {
  test(`${kind}: round trip, replace by index, invalidateFrom`, async (t) => {
    const cache: ReplayCache = make(tempDir(t));
    const texts = ['open app', 'tap login', 'submit'];
    const keys = stepKeys(scope, texts);
    assert.equal(await cache.get(scope, keys[0]!), undefined);
    const res = await cache.put(scope, entries(scope, texts));
    assert.deepEqual(res, { stored: [0, 1, 2], skipped: [] });
    const got = await cache.get(scope, keys[1]!);
    assert.deepEqual(got, { index: 1, key: keys[1], profile: 'flash', actions: [tap('tap login')] });

    // Edited step 1: its key and later keys miss, step 0 still hits.
    const edited = stepKeys(scope, ['open app', 'tap sign in', 'submit']);
    assert.ok(await cache.get(scope, edited[0]!));
    assert.equal(await cache.get(scope, edited[1]!), undefined);
    assert.equal(await cache.get(scope, edited[2]!), undefined);

    // Self-heal of step 1 replaces only index 1.
    await cache.put(scope, [{ index: 1, key: keys[1]!, actions: [tap('Log in')] }]);
    assert.equal((await cache.get(scope, keys[1]!))?.actions[0]?.selector?.text, 'Log in');
    assert.ok(await cache.get(scope, keys[2]!));

    await cache.invalidateFrom(scope, 1);
    assert.ok(await cache.get(scope, keys[0]!));
    assert.equal(await cache.get(scope, keys[1]!), undefined);
    assert.equal(await cache.get(scope, keys[2]!), undefined);

    // Other app version: miss, and a put for it drops the old version's entries.
    const v2 = { ...scope, appVersion: '2.0.0' };
    assert.equal(await cache.get(v2, keys[0]!), undefined);
    await cache.put(v2, entries(v2, ['open app']));
    assert.equal(await cache.get(scope, keys[0]!), undefined);
    assert.ok(await cache.get(v2, stepKeys(v2, ['open app'])[0]!));
  });

  test(`${kind}: non-replayable and secret actions are never stored`, async (t) => {
    const cache: ReplayCache = kind === 'memory'
      ? new MemoryReplayCache({ ...silent, redact: (s) => s.replaceAll('hunter2!', '***') })
      : new FileReplayCache(path.join(tempDir(t), 'c'), { ...silent, redact: (s) => s.replaceAll('hunter2!', '***') });
    const keys = stepKeys(scope, ['a', 'b', 'c', 'd']);
    const placeholder: ResolvedAction = { action: { type: 'input_text', text: '${secrets.password}' }, before: 'x', after: 'y' };
    await cache.put(scope, [{ index: 2, key: keys[2]!, actions: [tap('old')] }]);
    const res = await cache.put(scope, [
      { index: 0, key: keys[0]!, actions: [placeholder] },
      { index: 1, key: keys[1]!, actions: [{ action: { type: 'input_text', text: '***' }, before: 'x', after: 'y', replayable: false }] },
      { index: 2, key: keys[2]!, actions: [{ action: { type: 'input_text', text: 'hunter2!' }, before: 'x', after: 'y' }] },
      { index: 3, key: keys[3]!, actions: [{ ...tap('x'), selector: { text: 'pw hunter2! shown' } }] },
    ]);
    assert.deepEqual(res.stored, [0]);
    assert.deepEqual(res.skipped, [
      { index: 1, reason: 'not-replayable' },
      { index: 2, reason: 'secret' },
      { index: 3, reason: 'secret' },
    ]);
    assert.deepEqual((await cache.get(scope, keys[0]!))?.actions[0]?.action, placeholder.action);
    // The refused step's previous entry is gone too, so it runs live.
    assert.equal(await cache.get(scope, keys[2]!), undefined);
    const stored = cache instanceof MemoryReplayCache
      ? [...cache.raw.values()].join('')
      : readdirSync((cache as FileReplayCache).dir).map((f) => readFileSync(path.join((cache as FileReplayCache).dir, f), 'utf8')).join('');
    assert.ok(!stored.includes('hunter2!'));
    assert.ok(!stored.includes('replayable'));
  });
}

test('file: corrupt, unknown version, wrong test and oversized files read as a miss with one warning', async (t) => {
  const dir = tempDir(t);
  const warnings: string[] = [];
  const cache = new FileReplayCache(dir, { warn: (m) => warnings.push(m) });
  const keys = stepKeys(scope, ['a']);
  const file = path.join(dir, cacheFileName(scope.testId, scope.platform));
  const good = { schema: CACHE_SCHEMA_VERSION, testId: scope.testId, platform: scope.platform, appVersion: scope.appVersion, steps: [{ index: 0, key: keys[0], actions: [tap('a')] }] };

  for (const [content, reason] of [
    ['{not json', /invalid JSON/],
    [JSON.stringify({ ...good, schema: 99 }), /unknown schema version 99/],
    [JSON.stringify({ ...good, steps: [{ index: 0, key: keys[0], actions: [{ action: { type: 'teleport' }, before: '', after: '' }] }] }), /invalid entry/],
    [JSON.stringify({ ...good, testId: 'other' }), /another test/],
    ['null', /unknown schema version null/],
  ] as const) {
    warnings.length = 0;
    const fresh = new FileReplayCache(dir, { warn: (m) => warnings.push(m) });
    writeFileSync(file, content);
    assert.equal(await fresh.get(scope, keys[0]!), undefined, content);
    assert.equal(await fresh.get(scope, keys[0]!), undefined);
    assert.equal(warnings.length, 1, content);
    assert.match(warnings[0]!, reason);
  }

  // A put over a corrupt file replaces it with a valid one.
  writeFileSync(file, '{not json');
  await cache.put(scope, entries(scope, ['a']));
  assert.ok(await cache.get(scope, keys[0]!));

  writeFileSync(file, JSON.stringify(good) + ' '.repeat(8 * 1024 * 1024));
  warnings.length = 0;
  assert.equal(await new FileReplayCache(dir, { warn: (m) => warnings.push(m) }).get(scope, keys[0]!), undefined);
  assert.match(warnings[0]!, /larger than/);
});

test('file: atomic writes leave no temp files, pretty JSON, empty cache removes the file', async (t) => {
  const dir = path.join(tempDir(t), 'cache');
  const cache = new FileReplayCache(dir, silent);
  for (let i = 0; i < 5; i++) await cache.put(scope, entries(scope, ['a', 'b', `c${i}`]));
  const files = readdirSync(dir);
  assert.deepEqual(files, [cacheFileName(scope.testId, scope.platform)]);
  const text = readFileSync(path.join(dir, files[0]!), 'utf8');
  assert.ok(text.endsWith('\n') && text.includes('\n  "steps"'));
  await cache.invalidateFrom(scope, 0);
  assert.deepEqual(readdirSync(dir), []);
});

test('file: odd test ids stay inside the cache dir', async (t) => {
  const root = tempDir(t);
  const dir = path.join(root, 'cache');
  const cache = new FileReplayCache(dir, silent);
  for (const testId of ['../x', 'a/b', '../../etc/passwd', 'CON']) {
    const s = { ...scope, testId };
    await cache.put(s, entries(s, ['a']));
    assert.ok(await cache.get(s, stepKeys(s, ['a'])[0]!), testId);
  }
  assert.deepEqual(readdirSync(root), ['cache']);
  assert.equal(readdirSync(dir).length, 4);
});

test('file: a symlinked cache file is not followed', { skip: process.platform === 'win32' }, async (t) => {
  const root = tempDir(t);
  const dir = path.join(root, 'cache');
  const outside = path.join(root, 'outside.json');
  const cache = new FileReplayCache(dir, silent);
  await cache.put(scope, entries(scope, ['a']));
  const name = cacheFileName(scope.testId, scope.platform);
  writeFileSync(outside, readFileSync(path.join(dir, name)));
  rmSync(path.join(dir, name));
  symlinkSync(outside, path.join(dir, name));
  const warnings: string[] = [];
  assert.equal(await new FileReplayCache(dir, { warn: (m) => warnings.push(m) }).get(scope, stepKeys(scope, ['a'])[0]!), undefined);
  assert.equal(warnings.length, 1);
  const before = readFileSync(outside, 'utf8');
  await cache.put(scope, entries(scope, ['a', 'b']));
  assert.equal(readFileSync(outside, 'utf8'), before);
  assert.ok(existsSync(path.join(dir, name)));
});

test('file: concurrent puts to different tests and to one test all land', async (t) => {
  const dir = tempDir(t);
  const cache = new FileReplayCache(dir, silent);
  const scopes = Array.from({ length: 8 }, (_, i) => ({ ...scope, testId: `t${i}` }));
  await Promise.all(scopes.map((s) => cache.put(s, entries(s, ['a', 'b']))));
  // A second store instance (another shard) writing other tests at the same time.
  const other = new FileReplayCache(dir, silent);
  const more = Array.from({ length: 8 }, (_, i) => ({ ...scope, testId: `u${i}` }));
  await Promise.all([...more.map((s) => other.put(s, entries(s, ['a']))), ...scopes.map((s) => cache.get(s, stepKeys(s, ['a'])[0]!))]);
  for (const s of [...scopes, ...more]) assert.ok(await cache.get(s, stepKeys(s, ['a'])[0]!), s.testId);
  // Same test, one process: per-index puts serialise, none lost.
  const keys = stepKeys(scope, ['a', 'b', 'c', 'd', 'e']);
  await Promise.all(keys.map((key, index) => cache.put(scope, [{ index, key, actions: [tap(String(index))] }])));
  for (const key of keys) assert.ok(await cache.get(scope, key));
  assert.ok(readdirSync(dir).every((f) => !f.endsWith('.tmp')));
});
