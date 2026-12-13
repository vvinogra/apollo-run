import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { listRuns } from './runs.js';
import { CONTENT_SECURITY_POLICY, serveReport, type ReportServer } from './server.js';
import { PNG, RUN, writeRun } from './test-helpers.js';

const TOKEN = 'test-token-0123456789abcdef';
let root: string;
let dir: string;
let server: ReportServer;

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

/** A raw request: the path goes out exactly as given (fetch would normalise `..` away). */
function get(rawPath: string, opts: { method?: string; token?: string | null; headers?: Record<string, string> } = {}): Promise<Reply> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token !== null) headers.authorization = `Bearer ${opts.token ?? TOKEN}`;
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.port, path: rawPath, method: opts.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'report-web-'));
  dir = path.join(root, 'artifacts');
  await writeRun(dir);
  // Outside the served dir: must never be served.
  await mkdir(path.join(root, 'outside'));
  await writeFile(path.join(root, 'outside', 'secret.png'), 'SECRET');
  await writeFile(path.join(root, 'outside', 'summary.json'), JSON.stringify({ schemaVersion: 1, suiteName: 'outside', tests: [] }));
  await writeFile(path.join(root, 'secret.json'), '{"secret":true}');
  // Symlinks inside the dir that point out of it.
  await symlink(path.join(root, 'outside', 'secret.png'), path.join(dir, 'tests', 'login', 'leak.png'));
  await symlink(path.join(root, 'outside'), path.join(dir, 'linked'), 'dir');
  // Files the server must not hand out even though they are inside.
  await writeFile(path.join(dir, 'page.html'), '<script>alert(1)</script>');
  await writeFile(path.join(dir, 'icon.svg'), '<svg onload="alert(1)"/>');
  await writeFile(path.join(dir, '.summary.json.123.tmp'), '{}');
  // A second run in a subdirectory, and a dir that is not a run.
  await writeRun(path.join(dir, 'nightly-2'), { ...RUN, suiteName: 'nightly', startedAt: '2026-12-14T10:00:00.000Z' });
  await mkdir(path.join(dir, 'empty'));
  server = await serveReport({ dir, token: TOKEN });
});

after(async () => {
  await server.close();
  await rm(root, { recursive: true, force: true });
});

test('binds 127.0.0.1 on a free port by default; the URL carries the token', () => {
  assert.equal(server.host, '127.0.0.1');
  assert.ok(server.port > 0);
  assert.equal(server.url, `http://127.0.0.1:${server.port}/?token=${TOKEN}`);
});

test('refuses to bind a non-loopback address and a dir that does not exist', async () => {
  await assert.rejects(serveReport({ dir, host: '0.0.0.0' }), /refusing to bind/);
  await assert.rejects(serveReport({ dir: path.join(root, 'missing') }), /ENOENT/);
  await assert.rejects(serveReport({ dir: path.join(dir, 'summary.json') }), /not a directory/);
});

test('every request needs the token and this server as Host', async () => {
  const none = await get('/', { token: null });
  assert.equal(none.status, 401);
  assert.equal(none.headers['content-security-policy'], CONTENT_SECURITY_POLICY);
  assert.equal((await get('/files/summary.json', { token: 'wrong-token-0123456789' })).status, 401);
  assert.equal((await get('/', { headers: { host: 'evil.test' } })).status, 403);
  // The token in the URL is exchanged for a session cookie, which then works on its own.
  const login = await get(`/?token=${TOKEN}`, { token: null });
  assert.equal(login.status, 302);
  assert.equal(login.headers.location, '/');
  const cookie = String(login.headers['set-cookie']).split(';')[0]!;
  assert.equal((await get('/api/runs', { token: null, headers: { cookie } })).status, 200);
});

test('serves the app with a CSP and no inline scripts', async () => {
  const page = await get('/');
  assert.equal(page.status, 200);
  assert.equal(page.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(page.headers['content-security-policy'], CONTENT_SECURITY_POLICY);
  assert.match(CONTENT_SECURITY_POLICY, /script-src 'self'/);
  assert.doesNotMatch(CONTENT_SECURITY_POLICY, /unsafe-inline|unsafe-eval/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  const html = page.body.toString('utf8');
  assert.match(html, /<script type="module" src="\/app\/main\.js"><\/script>/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/, 'no inline script');
  assert.doesNotMatch(html, /\son[a-z]+=|style=|<style/i, 'no inline handlers or styles');

  for (const [p, type] of [['/app/main.js', 'text/javascript; charset=utf-8'], ['/app/model.js', 'text/javascript; charset=utf-8'], ['/app/views.js', 'text/javascript; charset=utf-8'], ['/static/report.css', 'text/css; charset=utf-8']] as const) {
    const r = await get(p);
    assert.equal(r.status, 200, p);
    assert.equal(r.headers['content-type'], type, p);
  }
  // Only the app's own modules: no test files, maps, declarations or other dist files.
  for (const p of ['/app/model.test.js', '/app/main.js.map', '/app/model.d.ts', '/app/missing.js', '/server.js', '/index.js', '/app/../server.js', '/static/index.html', '/static/../package.json']) {
    assert.equal((await get(p)).status, 404, p);
  }
});

test('/api/runs lists the runs in the dir, newest first', async () => {
  const r = await get('/api/runs');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-type'], 'application/json; charset=utf-8');
  const { runs } = JSON.parse(r.body.toString('utf8')) as { runs: { id: string; suiteName: string }[] };
  assert.deepEqual(runs.map((x) => [x.id, x.suiteName]), [['nightly-2', 'nightly'], ['.', 'smoke']]);
  // The symlinked `linked/summary.json` is outside the dir and not listed.
  assert.deepEqual((await listRuns(dir)).map((x) => x.id), ['nightly-2', '.']);
});

test('serves artifacts with their content type', async () => {
  const summary = await get('/files/summary.json');
  assert.equal(summary.status, 200);
  assert.equal(summary.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(JSON.parse(summary.body.toString('utf8')).suiteName, 'smoke');
  const events = await get('/files/tests/login/events.jsonl');
  assert.equal(events.headers['content-type'], 'application/x-ndjson; charset=utf-8');
  const shot = await get('/files/tests/login/screenshot-0001.png');
  assert.equal(shot.headers['content-type'], 'image/png');
  assert.deepEqual(shot.body, PNG);
  assert.equal((await get('/files/attempts/2/auth/signup%5B0%5D/events.jsonl')).status, 200);
  assert.equal((await get('/files/nightly-2/summary.json')).status, 200);
  const head = await get('/files/tests/login/screenshot-0001.png', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers['content-length'], String(PNG.length));
  assert.equal(head.body.length, 0);
});

test('path traversal: plain, encoded and through symlinks', async () => {
  const attempts = [
    '/files/../secret.json',
    '/files/../outside/secret.png',
    '/files/tests/../../secret.json',
    '/files/%2e%2e/secret.json',
    '/files/%2E%2E/outside/secret.png',
    '/files/..%2fsecret.json',
    '/files/%2e%2e%2fsecret.json',
    '/files/tests%2f..%2f..%2fsecret.json',
    '/files/..%5csecret.json',
    '/files/%2e%2e%5c%2e%2e%5csecret.json',
    `/files/${encodeURIComponent(path.join(root, 'secret.json'))}`,
    `/files/${path.join(root, 'secret.json')}`,
    '/files//etc/passwd',
    '/files/tests/login/leak.png',
    '/files/linked/secret.png',
    '/files/linked/summary.json',
    '/files/summary.json%00.png',
    '/files/.summary.json.123.tmp',
    '/files/./summary.json',
  ];
  for (const p of attempts) {
    const r = await get(p);
    assert.equal(r.status, 404, p);
    assert.doesNotMatch(r.body.toString('utf8'), /SECRET|secret|outside|\//, `${p} leaks nothing`);
  }
  assert.equal((await get('/files/%E0%A4%A')).status, 400);
});

test('no directory listings and no active content from the dir', async () => {
  for (const p of ['/files/', '/files/tests', '/files/tests/', '/files/tests/login', '/files/tests/login/', '/files/nightly-2', '/files/empty', '/files', '/files/page.html', '/files/icon.svg']) {
    assert.equal((await get(p)).status, 404, p);
  }
});

test('404 for unknown routes and files, 405 for writes', async () => {
  assert.equal((await get('/nope')).status, 404);
  assert.equal((await get('/favicon.ico')).status, 204);
  assert.equal((await get('/api/runs/x')).status, 404);
  assert.equal((await get('/files/missing.png')).status, 404);
  const post = await get('/files/summary.json', { method: 'POST' });
  assert.equal(post.status, 405);
  assert.equal(post.headers.allow, 'GET, HEAD');
  assert.equal((await get('/', { method: 'DELETE' })).status, 405);
});
