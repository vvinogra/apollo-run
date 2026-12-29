// get_app_state: the session app's files, preferences, text files and read-only SQLite queries, masked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SHOP_APP, type FakeApp } from '@apollo-run/agent/testing';
import { AppDataError, serializeXmlPlist, type AppDataEntry } from '@apollo-run/devices';
import { assertAppDataPath } from '@apollo-run/security';
import { MAX_DB_BYTES, expressionsSecret, maskRows, maskXmlSecrets, parseSharedPrefs, plistPairs, readOnlyQuery } from './host-appstate.js';
import { runSqliteQuery } from './host-appstate-sqlite.js';
import { HostRefusal } from './host.js';
import { acquire, call, DEV_ENV, refused, world } from './test-support/host-world.js';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJlLXZhbHVl';
const PASSWORD_VALUE = 'pa55-word-from-env';

const AUTH_XML = `<?xml version='1.0' encoding='utf-8' standalone='yes' ?>
<map>
    <string name="auth_token">${JWT}</string>
    <string name="user_email">ada@example.com</string>
    <string name="note">saved &amp; synced; password=hunter2 pin ${PASSWORD_VALUE}</string>
    <boolean name="onboarded" value="true" />
    <int name="launches" value="3" />
    <set name="tags">
        <string>a</string>
        <string>b</string>
    </set>
    <null name="nothing" />
</map>
`;

test('parseSharedPrefs reads every SharedPreferences type', () => {
  assert.deepEqual(parseSharedPrefs(AUTH_XML), [
    { key: 'auth_token', type: 'string', value: JWT },
    { key: 'user_email', type: 'string', value: 'ada@example.com' },
    { key: 'note', type: 'string', value: `saved & synced; password=hunter2 pin ${PASSWORD_VALUE}` },
    { key: 'onboarded', type: 'boolean', value: 'true' },
    { key: 'launches', type: 'int', value: '3' },
    { key: 'tags', type: 'set', value: '["a","b"]' },
    { key: 'nothing', type: 'null', value: null },
  ]);
});

test('plistPairs lists top-level keys, nested values as JSON', () => {
  const xml = serializeXmlPlist({ sessionToken: 'abc', count: 2, flags: { a: true } });
  assert.deepEqual(plistPairs(Buffer.from(xml)), [
    { key: 'sessionToken', type: 'string', value: 'abc' },
    { key: 'count', type: 'number', value: '2' },
    { key: 'flags', type: 'dict', value: '{"a":true}' },
  ]);
});

test('readOnlyQuery admits one SELECT, WITH or PRAGMA table_info and nothing else', () => {
  for (const q of ['SELECT * FROM users', 'select 1;', 'WITH x AS (SELECT 1) SELECT * FROM x', "SELECT replace(name, 'a', 'b'), 'delete' FROM t", 'PRAGMA table_info(users)', 'pragma table_info("users")']) {
    assert.doesNotThrow(() => readOnlyQuery(q), q);
  }
  for (const q of ['DELETE FROM users', 'UPDATE users SET a=1', 'INSERT INTO t VALUES (1)', 'DROP TABLE t', "ATTACH '/etc/x.db' AS x", 'SELECT 1; DELETE FROM t',
    'PRAGMA writable_schema=1', 'PRAGMA journal_mode', 'WITH x AS (SELECT 1) DELETE FROM t', 'WITH x AS (SELECT 1) REPLACE INTO t SELECT * FROM x', 'SELECT 1 -- x', 'SELECT /* x */ 1', 'VACUUM', '', 'CREATE TABLE t(x)']) {
    assert.throws(() => readOnlyQuery(q), HostRefusal, q);
  }
});

/** An in-memory app data directory served through the driver's listAppData / readAppData. */
function fakeData(files: Record<string, Uint8Array | string>, opts: { debuggable?: boolean; sizes?: Record<string, number>; reads?: string[]; extra?: AppDataEntry[] } = {}): (app: FakeApp) => void {
  const bytes = (v: Uint8Array | string): Uint8Array => (typeof v === 'string' ? Buffer.from(v) : v);
  const isDir = (p: string): boolean => p === '.' || Object.keys(files).some((f) => f.startsWith(`${p}/`));
  return (app) => {
    Object.assign(app, {
      listAppData: async (appId: string, p: string): Promise<AppDataEntry[]> => {
        assert.equal(appId, SHOP_APP);
        assertAppDataPath(p);
        if (opts.debuggable === false) throw new AppDataError('not_debuggable', `${appId} is not debuggable`);
        if (files[p] !== undefined) return [{ name: path.posix.basename(p), type: 'file', size: opts.sizes?.[p] ?? bytes(files[p]).length, modified: null }];
        if (!isDir(p)) throw new AppDataError('not_found', `no ${p} in ${appId}'s data`);
        const prefix = p === '.' ? '' : `${p}/`;
        const names = new Map<string, AppDataEntry>();
        for (const [f, v] of Object.entries(files)) {
          if (!f.startsWith(prefix)) continue;
          const [first, ...rest] = f.slice(prefix.length).split('/');
          names.set(first!, rest.length ? { name: first!, type: 'dir', size: null, modified: null } : { name: first!, type: 'file', size: bytes(v).length, modified: null });
        }
        return [...names.values(), ...(opts.extra ?? [])];
      },
      readAppData: async (appId: string, p: string, o: { maxBytes: number }) => {
        assertAppDataPath(p);
        opts.reads?.push(p);
        if (opts.debuggable === false) throw new AppDataError('not_debuggable', `${appId} is not debuggable`);
        const v = files[p];
        if (v === undefined) throw new AppDataError(isDir(p) ? 'not_a_file' : 'not_found', `no file ${p}`);
        const b = bytes(v);
        return { data: b.subarray(0, o.maxBytes), truncated: b.length > o.maxBytes };
      },
    });
  };
}

async function sqliteBytes(): Promise<Uint8Array> {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-appstate-test-'));
  try {
    const file = path.join(dir, 'app.db');
    const db = new DatabaseSync(file);
    db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, session_token TEXT, avatar BLOB);
      INSERT INTO users (email, session_token, avatar) VALUES ('ada@example.com', 'tok-123', x'0102'), ('bob@example.com', 'tok-456', NULL);
      CREATE TABLE cart (id INTEGER, sku TEXT);`);
    for (let i = 0; i < 250; i++) db.prepare('INSERT INTO cart VALUES (?, ?)').run(i, `sku-${i}`);
    db.close();
    return await readFile(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type AppState = { app: string; path: string; entries: AppDataEntry[] | null; values: { file: string; key: string; value: string | null }[] | null; text: string | null; columns: string[] | null; rows: unknown[][] | null; truncated: boolean; warnings: string[] };

test('get_app_state prefs after login: keys listed, the token and secrets masked', async (t) => {
  const w = await world(t, { '.apollo/env/dev.yaml': DEV_ENV }, {
    env: { APP_PASSWORD: PASSWORD_VALUE },
    driver: fakeData({ 'shared_prefs/auth.xml': AUTH_XML, 'shared_prefs/settings.xml': '<map><string name="theme">dark</string></map>' }),
  });
  const session = await acquire(w, { app: SHOP_APP, env: 'dev' });
  const { out } = await call<AppState>(w, 'get_app_state', { session, kind: 'prefs' });
  const byKey = Object.fromEntries(out.values!.map((v) => [v.key, v.value]));
  assert.deepEqual(Object.keys(byKey).sort(), ['auth_token', 'launches', 'note', 'nothing', 'onboarded', 'tags', 'theme', 'user_email']);
  assert.equal(byKey['auth_token'], '***');
  assert.equal(byKey['theme'], 'dark');
  assert.equal(byKey['user_email'], 'ada@example.com');
  assert.match(byKey['note']!, /password=\*\*\*/);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(`${JWT}|hunter2|${PASSWORD_VALUE}`));
  const one = await call<AppState>(w, 'get_app_state', { session, kind: 'prefs', path: 'settings' });
  assert.equal(one.out.path, 'shared_prefs/settings.xml');
  assert.deepEqual(one.out.values!.map((v) => v.key), ['theme']);
});

test('get_app_state files, text file and path refusals', async (t) => {
  const w = await world(t, {}, { driver: fakeData({ 'files/log.txt': `line one\nAuthorization: Bearer abcdefghij123\n${'x'.repeat(100)}`, 'files/blob.bin': new Uint8Array([0, 1, 2]), 'shared_prefs/a.xml': '<map/>' }) });
  const session = await acquire(w);
  const root = await call<AppState>(w, 'get_app_state', { session, kind: 'files' });
  assert.deepEqual(root.out.entries!.map((e) => e.name).sort(), ['files', 'shared_prefs']);
  const text = await call<AppState>(w, 'get_app_state', { session, kind: 'file', path: 'files/log.txt', maxBytes: 70 });
  assert.match(text.out.text!, /^line one\nAuthorization: \*\*\* \*\*\*\n/);
  assert.equal(text.out.truncated, true);
  assert.deepEqual(text.out.warnings, ['the file is longer than maxBytes (70): raise maxBytes (at most 1048576)'], 'a cut file says which parameter gets the rest');
  const whole = await call<AppState>(w, 'get_app_state', { session, kind: 'file', path: 'files/log.txt' });
  assert.equal(whole.out.truncated, false);
  assert.deepEqual(whole.out.warnings, []);
  const bin = await call<AppState>(w, 'get_app_state', { session, kind: 'file', path: 'files/blob.bin' });
  assert.equal(bin.out.text, null);
  assert.match(bin.out.warnings.join('; '), /binary/);
  await refused(w, 'get_app_state', { session, kind: 'file', path: '../other/x' }, /invalid app data path/);
  await refused(w, 'get_app_state', { session, kind: 'file', path: '/data/data/x' }, /invalid app data path/);
  await refused(w, 'get_app_state', { session, kind: 'file', path: 'files/missing.txt' }, /no file/);
  await refused(w, 'get_app_state', { session, kind: 'file' }, /needs path/);
});

test('get_app_state db: one read-only query on a copy, rows capped, secret columns masked; write queries refused', async (t) => {
  const db = await sqliteBytes();
  const w = await world(t, {}, { driver: fakeData({ 'databases/app.db': db }) });
  const session = await acquire(w);
  const tables = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'app.db' });
  assert.equal(tables.out.path, 'databases/app.db');
  assert.deepEqual(tables.out.rows, [['cart', 'table'], ['users', 'table']]);
  const users = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'databases/app.db', query: 'SELECT id, email, session_token, avatar FROM users ORDER BY id' });
  assert.deepEqual(users.out.columns, ['id', 'email', 'session_token', 'avatar']);
  assert.deepEqual(users.out.rows, [[1, 'ada@example.com', '***', '<blob 2 bytes>'], [2, 'bob@example.com', '***', null]]);
  const cart = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: 'SELECT * FROM cart', limit: 200 });
  assert.equal(cart.out.rows!.length, 200);
  assert.equal(cart.out.truncated, true);
  assert.deepEqual(cart.out.warnings, ['more rows than limit (200): page with LIMIT and OFFSET in query, or narrow it with WHERE'], 'at the largest limit: page in the query');
  const some = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: 'SELECT * FROM cart' });
  assert.equal(some.out.rows!.length, 50);
  assert.deepEqual(some.out.warnings, ['more rows than limit (50): raise limit (at most 200), or page with LIMIT and OFFSET in query, or narrow it with WHERE']);
  const paged = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: 'SELECT * FROM cart LIMIT 10 OFFSET 50' });
  assert.equal(paged.out.rows!.length, 10);
  assert.equal(paged.out.truncated, false, 'the paging the warning names works');
  assert.deepEqual(paged.out.warnings, []);
  const info = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: 'PRAGMA table_info(users)' });
  assert.ok(info.out.rows!.some((r) => r.includes('email')));
  await refused(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: 'DELETE FROM users' }, /query refused: it starts with DELETE/);
  await refused(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: 'SELECT 1; DROP TABLE users' }, /more than one statement/);
  await refused(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: 'SELECT * FROM nope' }, /query failed: no such table/);
  // users has a secret column (session_token), so every expression column of this database is masked.
  const again = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: 'SELECT count(*) AS n FROM users' });
  assert.deepEqual(again.out.rows, [['***']]);
  assert.match(again.out.warnings.join('; '), /the database has a column named like a secret/);
});

test('get_app_state on a release build says it needs a debuggable build', async (t) => {
  const w = await world(t, {}, { driver: fakeData({ 'shared_prefs/a.xml': '<map/>' }, { debuggable: false }) });
  const session = await acquire(w);
  await refused(w, 'get_app_state', { session, kind: 'prefs' }, /needs a debuggable build of com\.example\.shop/);
});

test('get_app_state on a driver without app data access is refused as not supported', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  await refused(w, 'get_app_state', { session, kind: 'files' }, /not supported on this device/);
});

/** A SQLite file built by `sql`, its main file and (WAL mode, not checkpointed) its -wal. */
async function sqliteFiles(sql: string, opts: { walSql?: string } = {}): Promise<{ db: Uint8Array; wal?: Uint8Array }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-appstate-test-'));
  try {
    const file = path.join(dir, 'app.db');
    const db = new DatabaseSync(file);
    if (opts.walSql) db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
    db.exec(sql);
    if (!opts.walSql) {
      db.close();
      return { db: await readFile(file) };
    }
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.exec(opts.walSql);
    // Read while the connection is open: the WAL still holds the last writes.
    const out = { db: await readFile(file), wal: await readFile(`${file}-wal`) };
    db.close();
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('get_app_state db masks by origin column (aliases) and key/value rows whose key names a secret', async (t) => {
  const { db } = await sqliteFiles(`CREATE TABLE users (id INTEGER, email TEXT, password TEXT);
    INSERT INTO users VALUES (1, 'ada@example.com', 'hunter2');
    CREATE TABLE catalystLocalStorage (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO catalystLocalStorage VALUES ('auth_token', 'opaque-abc'), ('theme', 'dark'), ('user', '{"name":"ada","refresh_token":"rt-1"}');
    CREATE TABLE settings (name TEXT, val INTEGER);
    INSERT INTO settings VALUES ('pin_otp', 123456), ('volume', 7);`);
  const w = await world(t, {}, { driver: fakeData({ 'databases/app.db': db }) });
  const session = await acquire(w);
  const alias = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: 'SELECT email AS e, password AS p, password AS "x y" FROM users' });
  assert.deepEqual(alias.out.columns, ['e', 'p', 'x y']);
  assert.deepEqual(alias.out.rows, [['ada@example.com', '***', '***']]);
  const kv = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: 'SELECT key, value FROM catalystLocalStorage ORDER BY key' });
  assert.deepEqual(kv.out.rows, [['auth_token', '***'], ['theme', 'dark'], ['user', '{"name":"ada","refresh_token":"***"}']]);
  const aliasedKv = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: 'SELECT key AS k2, value AS v FROM catalystLocalStorage WHERE key = \'auth_token\'' });
  assert.deepEqual(aliasedKv.out.rows, [['auth_token', '***']]);
  const settings = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: 'SELECT name, val FROM settings ORDER BY name' });
  assert.deepEqual(settings.out.rows, [['pin_otp', '***'], ['volume', 7]]);
  assert.doesNotMatch(JSON.stringify([alias.out, kv.out, aliasedKv.out, settings.out]), /hunter2|opaque-abc|rt-1|123456/);
});

test('maskRows: expression columns are masked by name only; blobs are sized', () => {
  const rows = maskRows((x) => x, [{ name: 'token_len', column: null }, { name: 'n', column: null }, { name: 'b', column: 'avatar' }], [[5, 'x', { blob: 3 }]]);
  assert.deepEqual(rows, [['***', 'x', '<blob 3 bytes>']]);
});

test('expressionsSecret: by the query text or any secret column of the schema (or an unreadable schema), never for PRAGMA table_info', () => {
  const cte = "WITH t(a, b) AS (SELECT * FROM users) SELECT b || '' AS v FROM t";
  assert.equal(expressionsSecret(cte, ['id', 'email']), false);
  assert.equal(expressionsSecret(cte, ['id', 'password']), true);
  assert.equal(expressionsSecret(cte, null), true);
  assert.equal(expressionsSecret("SELECT token || '' FROM x", []), true);
  assert.equal(expressionsSecret('PRAGMA table_info(users)', ['password']), false);
});

test('get_app_state db reads a WAL-mode database with its -wal, and says the copy may be inconsistent', async (t) => {
  const { db, wal } = await sqliteFiles('CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);', { walSql: 'INSERT INTO t VALUES (2);' });
  assert.ok(wal && wal.length > 0);
  const w = await world(t, {}, { driver: fakeData({ 'databases/app.db': db, 'databases/app.db-wal': wal }) });
  const session = await acquire(w);
  const out = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: 'SELECT x FROM t ORDER BY x' });
  assert.deepEqual(out.out.rows, [[1], [2]]);
  assert.match(out.out.warnings.join('; '), /copied one after the other/);
  const noWal = await world(t, {}, { driver: fakeData({ 'databases/app.db': db }) });
  const s2 = await acquire(noWal);
  const without = await call<AppState>(noWal, 'get_app_state', { session: s2, kind: 'db', path: 'app.db', query: 'SELECT x FROM t ORDER BY x' });
  assert.deepEqual(without.out.rows, [[1]]);
  assert.deepEqual(without.out.warnings, []);
});

test('a runaway query is stopped by the timeout or an abort, off the main thread', async () => {
  const { db } = await sqliteFiles('CREATE TABLE t (x INTEGER);');
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-appstate-run-'));
  try {
    const file = path.join(dir, 'copy.db');
    await writeFile(file, db);
    const endless = 'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c';
    assert.doesNotThrow(() => readOnlyQuery(endless));
    let ticks = 0;
    const tick = setInterval(() => { ticks++; }, 20);
    const started = Date.now();
    await assert.rejects(runSqliteQuery(file, endless, { maxRows: 10, maxChars: 100, timeoutMs: 400 }), (e: unknown) => e instanceof HostRefusal && /stopped after 0.4 s/.test(e.message));
    clearInterval(tick);
    assert.ok(Date.now() - started < 5000);
    assert.ok(ticks >= 5, `the main thread kept running (${ticks} ticks)`);
    const ac = new AbortController();
    const run = runSqliteQuery(file, endless, { maxRows: 10, maxChars: 100, signal: ac.signal });
    setTimeout(() => ac.abort(new Error('call aborted')), 100);
    await assert.rejects(run, /call aborted/);
    assert.deepEqual((await runSqliteQuery(file, 'SELECT 1 AS one', { maxRows: 10, maxChars: 100 })).rows, [[1]]);
    assert.throws(() => readOnlyQuery('SELECT length(randomblob(900000000))'), /randomblob/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('get_app_state prefs on iOS refuses a plist cut at the size limit', async (t) => {
  const big = serializeXmlPlist({ blob: 'x'.repeat(300 * 1024) });
  const w = await world(t, { '.apollo/env/dev.yaml': `app:\n  ios: ${SHOP_APP}\n` }, {
    devices: [{ id: 'SIM-1', platform: 'ios', kind: 'simulator', name: 'iPhone 15', osVersion: '17.5', state: 'ready' }],
    driver: fakeData({ [`Library/Preferences/${SHOP_APP}.plist`]: big, 'Library/Preferences/bad.plist': 'bplist00garbage' }),
  });
  const session = await acquire(w, { app: SHOP_APP, platform: 'ios' });
  await refused(w, 'get_app_state', { session, kind: 'prefs' }, /larger than 256 KiB, and a cut plist cannot be parsed/);
  await refused(w, 'get_app_state', { session, kind: 'prefs', path: 'bad' }, /could not be read as a plist/);
  await refused(w, 'get_app_state', { session, kind: 'file', path: 'Library/Preferences/bad.plist', maxBytes: 10 }, /binary plist larger than maxBytes/);
});

test('maskXmlSecrets masks SharedPreferences entries and plist values named by a secret, in any text', () => {
  const masked = maskXmlSecrets(AUTH_XML);
  assert.doesNotMatch(masked, new RegExp(JWT.slice(0, 20)));
  assert.match(masked, /<string name="auth_token">\*\*\*<\/string>/);
  assert.match(masked, /<string name="user_email">ada@example\.com<\/string>/);
  assert.equal(maskXmlSecrets('<long name="session_id" value="12345" /><int name="n" value="3"/>'), '<long name="session_id" value="***" /><int name="n" value="3"/>');
  assert.equal(maskXmlSecrets('<set name="tokens"><string>a</string>\n<string>b</string></set><string name="x">y</string>'), '<set name="tokens"><string>***</string>\n<string>***</string></set><string name="x">y</string>');
  assert.equal(maskXmlSecrets('<string name="auth&#95;token">v</string>'), '<string name="auth&#95;token">***</string>');
  const plist = serializeXmlPlist({ refreshToken: 'rt-secret', user: 'ada', credentials: { a: 'inner-secret', b: [1, 2] }, theme: 'dark' });
  const p = maskXmlSecrets(plist);
  assert.doesNotMatch(p, /rt-secret|inner-secret/);
  assert.match(p, /<key>user<\/key>\s*<string>ada<\/string>/);
  assert.match(p, /<key>theme<\/key>\s*<string>dark<\/string>/);
  // A quoted attribute value may hold ">": the tag still ends at its own ">", and its name is read.
  assert.equal(maskXmlSecrets('<string foo="q>" name="password">hunter2</string>'), '<string foo="q>" name="password">***</string>');
  assert.equal(maskXmlSecrets("<long a='x>y' name=\"session_id\" value=\"1234\"/>"), "<long a='x>y' name=\"session_id\" value=\"***\"/>");
  // A CDATA section is part of the value, even when it holds tag-like text.
  assert.equal(maskXmlSecrets('<string name="auth_token"><![CDATA[a</string><string name="x">b]]></string><string name="y">z</string>'), '<string name="auth_token">***</string><string name="y">z</string>');
  assert.equal(maskXmlSecrets('<key><![CDATA[password]]></key><string>pw-1</string><key>u</key><string>ada</string>'), '<key><![CDATA[password]]></key><string>***</string><key>u</key><string>ada</string>');
  assert.equal(maskXmlSecrets('<string name="note"><![CDATA[<b>hi</b>]]></string>'), '<string name="note"><![CDATA[<b>hi</b>]]></string>');
  assert.equal(maskXmlSecrets('<string name="token"><![CDATA[cut-in-the-mid'), '<string name="token">***');
  // Linear: many unclosed quotes, tags and CDATA starts.
  const start = Date.now();
  maskXmlSecrets('<a b="'.repeat(50_000) + '<![CDATA['.repeat(50_000) + '<x '.repeat(50_000));
  assert.ok(Date.now() - start < 2000, 'linear scan');
  // A file cut inside a secret value (maxBytes) is masked to its end.
  assert.equal(maskXmlSecrets('<map>\n<string name="auth_token">eyJhbGci-partial'), '<map>\n<string name="auth_token">***');
  assert.equal(maskXmlSecrets('<key>password</key>\n<string>hunter'), '<key>password</key>\n<string>***');
  assert.equal(maskXmlSecrets('no tags at all, token=x'), 'no tags at all, token=x');
  const t0 = performance.now();
  maskXmlSecrets(`${'<a '.repeat(200_000)}${'<string name="token">'.repeat(20_000)}`);
  assert.ok(performance.now() - t0 < 1000, `took ${performance.now() - t0} ms`);
});

test('get_app_state file masks secrets of a SharedPreferences XML and an XML plist read as text', async (t) => {
  const plist = serializeXmlPlist({ refreshToken: 'rt-very-secret', user: 'ada' });
  const w = await world(t, {}, { driver: fakeData({ 'shared_prefs/auth.xml': AUTH_XML, 'files/session.plist': plist }) });
  const session = await acquire(w);
  const prefs = await call<AppState>(w, 'get_app_state', { session, kind: 'file', path: 'shared_prefs/auth.xml' });
  assert.doesNotMatch(prefs.out.text!, /eyJhbGci|hunter2/);
  assert.match(prefs.out.text!, /<string name="auth_token">\*\*\*<\/string>/);
  assert.match(prefs.out.text!, /ada@example\.com/);
  const cut = await call<AppState>(w, 'get_app_state', { session, kind: 'file', path: 'shared_prefs/auth.xml', maxBytes: 120 });
  assert.equal(cut.out.truncated, true);
  assert.doesNotMatch(cut.out.text!, /eyJ/);
  const p = await call<AppState>(w, 'get_app_state', { session, kind: 'file', path: 'files/session.plist' });
  assert.doesNotMatch(p.out.text!, /rt-very-secret/);
  assert.match(p.out.text!, /<string>ada<\/string>/);
});

test('get_app_state prefs without path leaves out a file whose name cannot be read, with a note', async (t) => {
  const w = await world(t, {}, { driver: fakeData({ 'shared_prefs/a.xml': '<map><string name="theme">dark</string></map>' }, { extra: [{ name: 'odd name.xml', type: 'file', size: 10, modified: null }] }) });
  const session = await acquire(w);
  const all = await call<AppState>(w, 'get_app_state', { session, kind: 'prefs' });
  assert.deepEqual(all.out.values!.map((v) => [v.key, v.value]), [['theme', 'dark']]);
  assert.match(all.out.warnings.join('; '), /left out 1 file that could not be read: odd name\.xml/);
  await refused(w, 'get_app_state', { session, kind: 'prefs', path: 'odd name' }, /invalid app data path/);
});

test('get_app_state db masks expression columns when the query names a secret; a database over the limit is refused before it is copied', async (t) => {
  const { db } = await sqliteFiles(`CREATE TABLE users (id INTEGER, email TEXT, password TEXT, token TEXT);
    INSERT INTO users VALUES (1, 'ada@example.com', 'hunter2', 'tok-abc');`);
  const { db: plainDb } = await sqliteFiles(`CREATE TABLE people (id INTEGER, email TEXT); INSERT INTO people VALUES (1, 'ada@example.com');`);
  const reads: string[] = [];
  const w = await world(t, {}, { driver: fakeData({ 'databases/app.db': db, 'databases/plain.db': plainDb, 'databases/big.db': db }, { sizes: { 'databases/big.db': MAX_DB_BYTES + 1 }, reads }) });
  const session = await acquire(w);
  const expr = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: "SELECT token || '' AS t, substr(password, 1, 99) AS v, unicode(password) AS c, email FROM users" });
  assert.deepEqual(expr.out.rows, [['***', '***', '***', 'ada@example.com']]);
  assert.match(expr.out.warnings.join('; '), /expression columns .* are masked/);
  // Leave out the random session id: it can hold "104" (unicode('h') of hunter2) by chance.
  assert.doesNotMatch(JSON.stringify({ ...expr.out, session: undefined }), /hunter2|tok-abc|104/);
  // A query that names no secret still reaches one through * and renamed CTE columns: the schema has
  // secret columns, so every expression column is masked.
  const cte = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'app.db', query: "WITH t(a, b, c, d) AS (SELECT * FROM users) SELECT c || '' AS v, upper(b) AS e, b FROM t" });
  assert.deepEqual(cte.out.rows, [['***', '***', 'ada@example.com']]);
  assert.match(cte.out.warnings.join('; '), /the database has a column named like a secret, so the query's expression columns .* are masked/);
  assert.doesNotMatch(JSON.stringify(cte.out), /hunter2|tok-abc/);
  // A database without a secret column keeps its expressions readable.
  const plain = await call<AppState>(w, 'get_app_state', { session, kind: 'db', path: 'plain.db', query: "SELECT upper(email) AS e FROM people" });
  assert.deepEqual(plain.out.rows, [['ADA@EXAMPLE.COM']]);
  assert.deepEqual(plain.out.warnings, []);
  reads.length = 0;
  await refused(w, 'get_app_state', { session, kind: 'db', path: 'big.db' }, /larger than 64 MiB/);
  assert.deepEqual(reads, [], 'the database was not copied');
});

test('the query process is killed past its memory limit', async () => {
  const { db } = await sqliteFiles('CREATE TABLE t (x INTEGER);');
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-appstate-run-'));
  try {
    const file = path.join(dir, 'copy.db');
    await writeFile(file, db);
    // Holds 200 MB and never ends, so only the watchdog can stop it. Where SQLite counts its memory (a
    // Node built on a shared SQLite), its heap limit would race the watchdog, so here it is out of reach.
    const big = 'WITH RECURSIVE f(y) AS (SELECT 1 UNION ALL SELECT y + 1 FROM f) SELECT count(*) FROM f WHERE length((SELECT randomblob(200000000))) > 0';
    await assert.rejects(runSqliteQuery(file, big, { maxRows: 1, maxChars: 100, heapLimitBytes: 1024 ** 3, memoryLimitBytes: 160 * 1024 * 1024, timeoutMs: 60_000 }), (e: unknown) => e instanceof HostRefusal && /likely out of memory/.test(e.message));
    assert.deepEqual((await runSqliteQuery(file, 'SELECT 2 AS two', { maxRows: 1, maxChars: 100 })).rows, [[2]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
