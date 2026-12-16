import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ResolvedAction } from '@apollo-run/agent';
import { CACHE_SCHEMA_VERSION, baseKey, cacheFileName, stepKeys, type CacheScope } from './key.js';
import { CacheDirRefused, FileReplayCache, MAX_VARIANTS_PER_INDEX, MemoryReplayCache, STALE_TEMP_MS, openPinnedDir, type RawFile, type ReplayCache } from './store.js';
import { parseCacheFile, type StepEntryInput } from './schema.js';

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
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const noRedact = (s: string): string => s;
const silent = { warn: () => undefined, redact: noRedact };
const collect = (warnings: string[]) => ({ warn: (m: string) => warnings.push(m), redact: noRedact });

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

test('keys depend on screen size (and so orientation) and app binary hash', () => {
  const phone = { ...scope, screen: { width: 411, height: 914 } };
  const base = baseKey(phone);
  assert.notEqual(baseKey(scope), base);
  assert.notEqual(baseKey({ ...scope, screen: { width: 914, height: 411 } }), base);
  assert.notEqual(baseKey({ ...scope, screen: { width: 800, height: 1280 } }), base);
  assert.equal(baseKey({ ...scope, screen: { width: 411, height: 914 } }), base);
  assert.notEqual(baseKey({ ...scope, appBinaryHash: 'a'.repeat(64) }), baseKey(scope));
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
  ['file', (dir: string) => new FileReplayCache(dir, silent)],
] as const) {
  test(`${kind}: round trip, replace by index, invalidateFrom`, async (t) => {
    const cache: ReplayCache = make(tempDir(t));
    const texts = ['open app', 'tap login', 'submit'];
    const keys = stepKeys(scope, texts);
    assert.equal(await cache.get(scope, keys[0]!), undefined);
    const res = await cache.put(scope, entries(scope, texts));
    assert.deepEqual(res, { written: true, stored: [0, 1, 2], skipped: [] });
    const got = await cache.get(scope, keys[1]!);
    assert.deepEqual(got, { index: 1, key: keys[1], profile: 'flash', actions: [tap('tap login')] });

    // Edited step 1: its key and later keys miss, step 0 still hits.
    const edited = stepKeys(scope, ['open app', 'tap sign in', 'submit']);
    assert.ok(await cache.get(scope, edited[0]!));
    assert.equal(await cache.get(scope, edited[1]!), undefined);
    assert.equal(await cache.get(scope, edited[2]!), undefined);

    // Self-heal of step 1 replaces only that key.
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
      : new FileReplayCache(tempDir(t), { ...silent, redact: (s) => s.replaceAll('hunter2!', '***') });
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

  test(`${kind}: a step with no actions or marked detoured removes its old entry and is reported skipped`, async (t) => {
    const cache: ReplayCache = make(tempDir(t));
    const keys = stepKeys(scope, ['a', 'b', 'c']);
    await cache.put(scope, entries(scope, ['a', 'b', 'c']));
    const res = await cache.put(scope, [
      { index: 0, key: keys[0]!, actions: [] },
      { index: 1, key: keys[1]!, actions: [tap('b2')], detoured: true },
    ]);
    assert.deepEqual(res, { written: true, stored: [], skipped: [{ index: 0, reason: 'no-actions' }, { index: 1, reason: 'detoured' }] });
    // The stale entries are gone, so the steps run live; the untouched one stays.
    assert.equal(await cache.get(scope, keys[0]!), undefined);
    assert.equal(await cache.get(scope, keys[1]!), undefined);
    assert.ok(await cache.get(scope, keys[2]!));
    // A stored entry never carries the detour flag.
    await cache.put(scope, [{ index: 1, key: keys[1]!, actions: [tap('b3')], detoured: false }]);
    assert.equal(Object.hasOwn((await cache.get(scope, keys[1]!))!, 'detoured'), false);
    // Removing the last entries removes the file.
    await cache.put(scope, [{ index: 1, key: keys[1]!, actions: [] }, { index: 2, key: keys[2]!, actions: [] }]);
    if (cache instanceof MemoryReplayCache) assert.equal(cache.raw.size, 0);
    else assert.deepEqual(readdirSync((cache as FileReplayCache).dir), []);
  });
}

for (const [kind, make] of [
  ['memory', () => new MemoryReplayCache(silent)],
  ['file', (dir: string) => new FileReplayCache(dir, silent)],
] as const) {
  test(`${kind}: variants of one step coexist and the cap evicts the least recently put`, async (t) => {
    const cache: ReplayCache = make(tempDir(t));
    // Same test, different env files / devices: different texts or screens give different keys at index 0..1.
    const variants = Array.from({ length: MAX_VARIANTS_PER_INDEX + 1 }, (_, v) => {
      const s = { ...scope, screen: { width: 400 + v, height: 900 } };
      return { s, keys: stepKeys(s, ['open app', 'tap login']) };
    });
    for (const { s } of variants.slice(0, MAX_VARIANTS_PER_INDEX)) await cache.put(s, entries(s, ['open app', 'tap login']));
    for (const { keys } of variants.slice(0, MAX_VARIANTS_PER_INDEX)) {
      assert.ok(await cache.get(scope, keys[0]!));
      assert.ok(await cache.get(scope, keys[1]!));
    }
    // Re-putting variant 0 makes it the most recent, so variant 1 is evicted by the fifth.
    await cache.put(variants[0]!.s, entries(variants[0]!.s, ['open app', 'tap login']));
    const last = variants[MAX_VARIANTS_PER_INDEX]!;
    await cache.put(last.s, entries(last.s, ['open app', 'tap login']));
    assert.equal(await cache.get(scope, variants[1]!.keys[0]!), undefined);
    assert.equal(await cache.get(scope, variants[1]!.keys[1]!), undefined);
    for (const v of [0, 2, 3, 4]) assert.ok(await cache.get(scope, variants[v]!.keys[0]!), `variant ${v}`);

    // invalidateFrom drops every variant at the index and later.
    assert.equal(await cache.invalidateFrom(scope, 1), true);
    for (const v of [0, 2, 3, 4]) {
      assert.ok(await cache.get(scope, variants[v]!.keys[0]!));
      assert.equal(await cache.get(scope, variants[v]!.keys[1]!), undefined);
    }
  });
}

for (const [kind, make] of [
  ['memory', () => new MemoryReplayCache(silent)],
  ['file', (dir: string) => new FileReplayCache(dir, silent)],
] as const) {
  test(`${kind}: get returns a copy; mutating it never reaches the memo or the file`, async (t) => {
    const cache: ReplayCache = make(kind === 'file' ? tempDir(t) : '');
    const keys = stepKeys(scope, ['a', 'b']);
    await cache.put(scope, entries(scope, ['a', 'b']));
    const got = (await cache.get(scope, keys[0]!))!;
    got.actions[0]!.selector!.text = 'poisoned';
    got.actions.push(got.actions[0]!);
    const again = (await cache.get(scope, keys[0]!))!;
    assert.equal(again.actions.length, 1);
    assert.equal(again.actions[0]!.selector!.text, 'a');
    // A put of another step rewrites the file from the memo: the edit must not be persisted.
    await cache.put(scope, [{ index: 1, key: keys[1]!, actions: [tap('B')] }]);
    const after = (await cache.get(scope, keys[0]!))!;
    assert.equal(after.actions.length, 1);
    assert.equal(after.actions[0]!.selector!.text, 'a');
    if (cache instanceof MemoryReplayCache) assert.ok(![...cache.raw.values()].some((v) => v.includes('poisoned')));
  });
}

test('a selector\'s hint is stored, a hint holding a secret is refused like text, and version 1 files read as a miss', async () => {
  const cache = new MemoryReplayCache({ warn: () => undefined, redact: (s) => s.replaceAll('hunter2!', '***') });
  const keys = stepKeys(scope, ['a', 'b']);
  const field = (hint: string): ResolvedAction => ({ ...tap('x'), selector: { hint, role: 'text_field', index: 4 } });
  const res = await cache.put(scope, [{ index: 0, key: keys[0]!, actions: [field('Email')] }, { index: 1, key: keys[1]!, actions: [field('hint hunter2! here')] }]);
  assert.deepEqual(res.skipped, [{ index: 1, reason: 'secret' }]);
  assert.deepEqual((await cache.get(scope, keys[0]!))?.actions[0]?.selector, { hint: 'Email', role: 'text_field', index: 4 });
  assert.ok(![...cache.raw.values()].join('').includes('hunter2!'));
  // A selector without a hint still parses; a file of the version before hints is a miss.
  const text = [...cache.raw.values()][0]!;
  const file = JSON.parse(text) as { schema: number; steps: { actions: { selector?: Record<string, unknown> }[] }[] };
  assert.equal(file.schema, CACHE_SCHEMA_VERSION);
  delete file.steps[0]!.actions[0]!.selector!.hint;
  const parsed = parseCacheFile(JSON.stringify(file));
  assert.deepEqual(parsed.ok && parsed.file.steps[0]!.actions[0]!.selector, { role: 'text_field', index: 4 });
  const empty = structuredClone(file);
  empty.steps[0]!.actions[0]!.selector!.hint = '';
  assert.equal(parseCacheFile(JSON.stringify(empty)).ok, false, 'an empty hint is not a valid selector');
  for (const old of new Set([1, CACHE_SCHEMA_VERSION - 1])) {
    assert.deepEqual(parseCacheFile(JSON.stringify({ ...file, schema: old })), { ok: false, reason: `unknown schema version ${old}` });
  }
});

test('programmer errors propagate; filesystem errors are absorbed', async () => {
  class Broken extends MemoryReplayCache {
    fail: 'bug' | 'read-bug' | 'io' | undefined;
    protected override writeRaw(name: string, data: string): Promise<void> {
      if (this.fail === 'bug') throw new TypeError('bug in writeRaw');
      if (this.fail === 'io') return Promise.reject(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
      return super.writeRaw(name, data);
    }
    protected override removeRaw(name: string): Promise<void> {
      if (this.fail === 'bug') throw new TypeError('bug in removeRaw');
      return super.removeRaw(name);
    }
    protected override readRaw(name: string): Promise<RawFile | undefined> {
      if (this.fail === 'read-bug') return Promise.reject(new RangeError('bug in readRaw'));
      return super.readRaw(name);
    }
  }
  const warnings: string[] = [];
  const cache = new Broken(collect(warnings));
  await cache.put(scope, entries(scope, ['a']));
  cache.fail = 'io';
  assert.equal((await cache.put(scope, entries(scope, ['a', 'b']))).written, false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /disk full/);
  cache.fail = 'bug';
  await assert.rejects(cache.put(scope, entries(scope, ['a', 'b', 'c'])), TypeError);
  await assert.rejects(cache.invalidateFrom(scope, 0), TypeError);
  cache.fail = 'read-bug';
  await assert.rejects(cache.get(scope, stepKeys(scope, ['a'])[0]!), RangeError);
  assert.equal(warnings.length, 1);
});

test('warn-once ids are per kind of problem', async () => {
  const warnings: string[] = [];
  const cache = new MemoryReplayCache(collect(warnings));
  const name = cacheFileName(scope.testId, scope.platform);
  const key = stepKeys(scope, ['a'])[0]!;
  const other = new MemoryReplayCache(silent);
  await other.put({ ...scope, testId: 'someone/else' }, entries(scope, ['a']));
  const foreign = [...other.raw.values()][0]!;
  cache.raw.set(name, foreign);
  await cache.get(scope, key);
  cache.raw.set(name, '{not json');
  await cache.get(scope, key);
  cache.raw.set(name, foreign + ' ');
  await cache.get(scope, key);
  cache.raw.set(name, '{still not json');
  await cache.get(scope, key);
  assert.equal(warnings.length, 2, warnings.join('\n'));
  assert.match(warnings[0]!, /another test/);
  assert.match(warnings[1]!, /invalid JSON/);
});

test('file: openPinnedDir refuses a cache dir swapped after the walk', { skip: process.platform === 'win32' }, async (t) => {
  const root = tempDir(t);
  const dir = path.join(root, 'cache');
  mkdirSync(dir);
  const st = lstatSync(dir);
  const id = { dev: st.dev, ino: st.ino };
  await (await openPinnedDir(dir, id)).close();
  // Swapped for another directory.
  renameSync(dir, path.join(root, 'moved'));
  mkdirSync(dir);
  await assert.rejects(openPinnedDir(dir, id), CacheDirRefused);
  // Swapped for a symlink to the original directory (same dev/ino if followed).
  rmSync(dir, { recursive: true });
  symlinkSync(path.join(root, 'moved'), dir);
  await assert.rejects(openPinnedDir(dir, id), CacheDirRefused);
});

test('file: redact is required', () => {
  assert.throws(() => new FileReplayCache('/tmp/x', { warn: () => undefined } as unknown as ConstructorParameters<typeof FileReplayCache>[1]), /redact/);
});

test('file: lives under <root>/.apollo/cache', async (t) => {
  const root = tempDir(t);
  const cache = new FileReplayCache(root, silent);
  assert.equal(cache.dir, path.join(root, '.apollo', 'cache'));
  await cache.put(scope, entries(scope, ['a']));
  assert.deepEqual(readdirSync(path.join(root, '.apollo', 'cache')), [cacheFileName(scope.testId, scope.platform)]);
});

test('file: corrupt, unknown version, wrong test and oversized files read as a miss with one warning', async (t) => {
  const root = tempDir(t);
  const cache = new FileReplayCache(root, silent);
  const dir = cache.dir;
  mkdirSync(dir, { recursive: true });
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
    const warnings: string[] = [];
    const fresh = new FileReplayCache(root, collect(warnings));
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
  const warnings: string[] = [];
  assert.equal(await new FileReplayCache(root, collect(warnings)).get(scope, keys[0]!), undefined);
  assert.match(warnings[0]!, /larger than/);
});

test('file: atomic writes leave no temp files, pretty JSON, empty cache removes the file', async (t) => {
  const cache = new FileReplayCache(tempDir(t), silent);
  for (let i = 0; i < 5; i++) await cache.put(scope, entries(scope, ['a', 'b', `c${i}`]));
  const files = readdirSync(cache.dir);
  assert.deepEqual(files, [cacheFileName(scope.testId, scope.platform)]);
  const text = readFileSync(path.join(cache.dir, files[0]!), 'utf8');
  assert.ok(text.endsWith('\n') && text.includes('\n  "steps"'));
  await cache.invalidateFrom(scope, 0);
  assert.deepEqual(readdirSync(cache.dir), []);
});

test('file: odd test ids stay inside the cache dir', async (t) => {
  const root = tempDir(t);
  const cache = new FileReplayCache(root, silent);
  for (const testId of ['../x', 'a/b', '../../etc/passwd', 'CON']) {
    const s = { ...scope, testId };
    await cache.put(s, entries(s, ['a']));
    assert.ok(await cache.get(s, stepKeys(s, ['a'])[0]!), testId);
  }
  assert.deepEqual(readdirSync(root), ['.apollo']);
  assert.deepEqual(readdirSync(path.join(root, '.apollo')), ['cache']);
  assert.equal(readdirSync(cache.dir).length, 4);
});

test('file: a symlinked cache file is not followed', { skip: process.platform === 'win32' }, async (t) => {
  const root = tempDir(t);
  const outside = path.join(tempDir(t), 'outside.json');
  const cache = new FileReplayCache(root, silent);
  await cache.put(scope, entries(scope, ['a']));
  const name = cacheFileName(scope.testId, scope.platform);
  writeFileSync(outside, readFileSync(path.join(cache.dir, name)));
  rmSync(path.join(cache.dir, name));
  symlinkSync(outside, path.join(cache.dir, name));
  const warnings: string[] = [];
  assert.equal(await new FileReplayCache(root, collect(warnings)).get(scope, stepKeys(scope, ['a'])[0]!), undefined);
  assert.equal(warnings.length, 1);
  const before = readFileSync(outside, 'utf8');
  await cache.put(scope, entries(scope, ['a', 'b']));
  assert.equal(readFileSync(outside, 'utf8'), before);
  assert.ok(existsSync(path.join(cache.dir, name)));
});

for (const which of ['.apollo', '.apollo/cache'] as const) {
  test(`file: a symlinked ${which} disables the cache, nothing written outside`, { skip: process.platform === 'win32' }, async (t) => {
    const root = tempDir(t);
    const outside = tempDir(t);
    if (which === '.apollo') {
      symlinkSync(outside, path.join(root, '.apollo'));
    } else {
      mkdirSync(path.join(root, '.apollo'));
      symlinkSync(outside, path.join(root, '.apollo', 'cache'));
    }
    // Something that would be a hit if the link were followed.
    const good = new FileReplayCache(tempDir(t), silent);
    await good.put(scope, entries(scope, ['a']));
    const name = cacheFileName(scope.testId, scope.platform);
    const target = which === '.apollo' ? path.join(outside, 'cache') : outside;
    mkdirSync(target, { recursive: true });
    writeFileSync(path.join(target, name), readFileSync(path.join(good.dir, name)));
    const before = readdirSync(target);

    const warnings: string[] = [];
    const cache = new FileReplayCache(root, collect(warnings));
    assert.equal(await cache.get(scope, stepKeys(scope, ['a'])[0]!), undefined);
    const res = await cache.put(scope, entries(scope, ['a', 'b']));
    assert.equal(res.written, false);
    assert.deepEqual(res.stored, []);
    assert.deepEqual(res.skipped, [{ index: 0, reason: 'write-failed' }, { index: 1, reason: 'write-failed' }]);
    assert.equal(await cache.invalidateFrom(scope, 0), false);
    assert.equal(await cache.get(scope, stepKeys(scope, ['a'])[0]!), undefined);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /disabled.*symlink/);
    assert.deepEqual(readdirSync(target), before);
    assert.equal(readFileSync(path.join(target, name), 'utf8'), readFileSync(path.join(good.dir, name), 'utf8'));
    if (which === '.apollo') assert.deepEqual(readdirSync(outside), ['cache']);
  });
}

test('file: filesystem errors never throw from put or invalidateFrom', async (t) => {
  const root = tempDir(t);
  const warnings: string[] = [];
  const cache = new FileReplayCache(root, collect(warnings));
  const name = cacheFileName(scope.testId, scope.platform);
  mkdirSync(path.join(cache.dir, name, 'inner'), { recursive: true });
  assert.equal(await cache.get(scope, stepKeys(scope, ['a'])[0]!), undefined);
  const res = await cache.put(scope, entries(scope, ['a']));
  assert.deepEqual(res, { written: false, stored: [], skipped: [{ index: 0, reason: 'write-failed' }] });
  assert.equal(await cache.invalidateFrom(scope, 0), false);
  assert.equal(await cache.put(scope, entries(scope, ['a'])).then((r) => r.written), false);
  // One read warning and one write warning for the file, not one per call.
  assert.equal(warnings.length, 2, warnings.join('\n'));
  assert.ok(readdirSync(cache.dir).every((f) => !f.endsWith('.tmp')));
});

test('file: the parsed file is cached until it changes', async (t) => {
  const root = tempDir(t);
  let reads = 0;
  class Counting extends FileReplayCache {
    protected override async readRaw(name: string): Promise<RawFile | undefined> {
      reads++;
      return super.readRaw(name);
    }
  }
  const cache = new Counting(root, silent);
  const keys = stepKeys(scope, ['a', 'b']);
  await cache.put(scope, entries(scope, ['a', 'b']));
  reads = 0;
  for (let i = 0; i < 10; i++) assert.ok(await cache.get(scope, keys[i % 2]!));
  assert.equal(reads, 1);
  // A put drops the memo.
  await cache.put(scope, [{ index: 1, key: keys[1]!, actions: [tap('B')] }]);
  reads = 0;
  assert.equal((await cache.get(scope, keys[1]!))?.actions[0]?.selector?.text, 'B');
  assert.equal(reads, 1);
  // Another process rewriting the file is noticed.
  const other = new FileReplayCache(root, silent);
  await other.put(scope, [{ index: 1, key: keys[1]!, actions: [tap('Bee')] }]);
  assert.equal((await cache.get(scope, keys[1]!))?.actions[0]?.selector?.text, 'Bee');
  assert.equal(reads, 2);
});

test('unknown app version without a binary hash warns once', async () => {
  const warnings: string[] = [];
  const cache = new MemoryReplayCache(collect(warnings));
  const s = { ...scope, appVersion: 'unknown' };
  await cache.get(s, stepKeys(s, ['a'])[0]!);
  await cache.put(s, entries(s, ['a']));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /not tied to an app version/);
  const quiet: string[] = [];
  const hashed = new MemoryReplayCache(collect(quiet));
  await hashed.put({ ...s, appBinaryHash: 'c'.repeat(64) }, entries(s, ['a']));
  assert.deepEqual(quiet, []);  // A caller that never reads unversioned entries (requireAppBinaryHash) turns the warning off.
  const off = new MemoryReplayCache({ ...collect(quiet), warnUnversioned: false });
  await off.get(s, stepKeys(s, ['a'])[0]!);
  await off.put(s, entries(s, ['a']));
  assert.deepEqual(quiet, []);
});

test('file: concurrent puts to different tests and to one test all land', async (t) => {
  const root = tempDir(t);
  const cache = new FileReplayCache(root, silent);
  const scopes = Array.from({ length: 8 }, (_, i) => ({ ...scope, testId: `t${i}` }));
  await Promise.all(scopes.map((s) => cache.put(s, entries(s, ['a', 'b']))));
  // A second store instance (another shard) writing other tests at the same time.
  const other = new FileReplayCache(root, silent);
  const more = Array.from({ length: 8 }, (_, i) => ({ ...scope, testId: `u${i}` }));
  await Promise.all([...more.map((s) => other.put(s, entries(s, ['a']))), ...scopes.map((s) => cache.get(s, stepKeys(s, ['a'])[0]!))]);
  for (const s of [...scopes, ...more]) assert.ok(await cache.get(s, stepKeys(s, ['a'])[0]!), s.testId);
  // Same test, one process: per-index puts serialise, none lost.
  const keys = stepKeys(scope, ['a', 'b', 'c', 'd', 'e']);
  await Promise.all(keys.map((key, index) => cache.put(scope, [{ index, key, actions: [tap(String(index))] }])));
  for (const key of keys) assert.ok(await cache.get(scope, key));
  assert.ok(readdirSync(cache.dir).every((f) => !f.endsWith('.tmp')));
});

test('file: the first write sweeps stale temp files of dead or old writers, nothing else', { skip: process.platform === 'win32' }, async (t) => {
  const root = tempDir(t);
  const cache = new FileReplayCache(root, silent);
  const dir = cache.dir;
  mkdirSync(dir, { recursive: true });
  const name = cacheFileName('auth/login', 'android');
  const hex = 'a1b2c3d4e5f6';
  // Above Linux's pid_max (and macOS's): no such process.
  const deadPid = 2_000_000_000;
  const alivePid = process.ppid;
  const old = new Date(Date.now() - STALE_TEMP_MS - 60_000);
  const at = (f: string): string => path.join(dir, f);
  const dead = `.${name}.${deadPid}.${hex}.tmp`;
  const aliveFresh = `.${name}.${alivePid}.${hex}.tmp`;
  const aliveOld = `.other.json.${alivePid}.${hex}.tmp`;
  const own = `.${name}.${process.pid}.${hex}.tmp`;
  const ownOld = `.x.json.${process.pid}.${hex}.tmp`;
  const notTemp = `.${name}.${deadPid}.nothex00000.tmp`;
  const linked = `.l.json.${deadPid}.${hex}.tmp`;
  const folder = `.d.json.${deadPid}.${hex}.tmp`;
  for (const f of [dead, aliveFresh, aliveOld, own, ownOld, notTemp]) writeFileSync(at(f), 'partial');
  utimesSync(at(aliveOld), old, old);
  utimesSync(at(ownOld), old, old);
  const target = path.join(root, 'outside.txt');
  writeFileSync(target, 'keep me');
  symlinkSync(target, at(linked));
  mkdirSync(at(folder));

  await cache.put(scope, entries(scope, ['a']));
  const left = new Set(readdirSync(dir));
  assert.ok(!left.has(dead), 'a dead writer\'s temp file is removed');
  assert.ok(!left.has(aliveOld), 'an old temp file is removed even when its pid is alive');
  for (const f of [aliveFresh, own, ownOld, notTemp, linked, folder, name]) assert.ok(left.has(f), `${f} kept`);
  assert.equal(readFileSync(target, 'utf8'), 'keep me');

  // Once per store: a stale file that appears later stays until another store writes.
  writeFileSync(at(dead), 'partial');
  await cache.put(scope, entries(scope, ['b']));
  assert.ok(existsSync(at(dead)));
  await new FileReplayCache(root, silent).put(scope, entries(scope, ['c']));
  assert.ok(!existsSync(at(dead)));
});

test('a cached set_permissions may unset a permission (appolo-9al.9)', async () => {
  const { parseCacheFile } = await import('./schema.js');
  const file = (state: string) => JSON.stringify({
    schema: CACHE_SCHEMA_VERSION, testId: 't', platform: 'android', appVersion: '1',
    steps: [{ index: 0, key: 'c'.repeat(64), actions: [{ action: { type: 'set_permissions', appId: 'app.x', permissions: { camera: state } }, before: 'a'.repeat(64), after: 'b'.repeat(64) }] }],
  });
  assert.equal(parseCacheFile(file('unset')).ok, true);
  assert.equal(parseCacheFile(file('maybe')).ok, false);
});
