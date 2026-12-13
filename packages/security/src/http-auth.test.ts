import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request, type Server } from 'node:http';
import { assertLoopbackBind, createLocalAuth, listenLocal, type LocalAuth } from './http-auth.js';

interface Res { status: number; headers: Record<string, string | string[] | undefined>; body: string }

function get(port: number, path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Res> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let body = '';
      res.on('data', (d: Buffer) => { body += d.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function withServer(fn: (port: number, auth: LocalAuth) => Promise<void>): Promise<void> {
  const auth = createLocalAuth();
  const server: Server = createServer((req, res) => {
    if (!auth.guard(req, res)) return;
    res.end('secret page');
  });
  const { port } = await listenLocal(server, { auth });
  try { await fn(port, auth); } finally { await new Promise((r) => server.close(r)); }
}

test('no token -> 401 (spec: No token)', () => withServer(async (port) => {
  const r = await get(port, '/');
  assert.equal(r.status, 401);
  assert.notEqual(r.body, 'secret page');
}));

test('wrong token -> 401', () => withServer(async (port) => {
  assert.equal((await get(port, '/', { authorization: 'Bearer nope-nope-nope-nope' })).status, 401);
  assert.equal((await get(port, '/?token=wrong')).status, 401);
}));

test('valid bearer token -> 200', () => withServer(async (port, auth) => {
  const r = await get(port, '/api', { authorization: `Bearer ${auth.token}` });
  assert.equal(r.status, 200);
  assert.equal(r.body, 'secret page');
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
}));

test('wrong Host (DNS rebinding) -> 403 even with a valid token', () => withServer(async (port, auth) => {
  const r = await get(port, '/', { host: `evil.test:${port}`, authorization: `Bearer ${auth.token}` });
  assert.equal(r.status, 403);
  assert.equal((await get(port, '/', { host: `127.0.0.1:${port + 1}`, authorization: `Bearer ${auth.token}` })).status, 403);
}));

test('foreign Origin -> 403; own Origin is fine', () => withServer(async (port, auth) => {
  const bearer = { authorization: `Bearer ${auth.token}` };
  assert.equal((await get(port, '/', { ...bearer, origin: 'https://evil.test' })).status, 403);
  assert.equal((await get(port, '/', { ...bearer, origin: 'null' })).status, 403);
  assert.equal((await get(port, '/', { ...bearer, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await get(port, '/', { ...bearer, origin: `http://localhost:${port}` })).status, 200);
}));

test('?token= on first load sets an HttpOnly SameSite=Strict cookie and strips the token', () => withServer(async (port, auth) => {
  const first = await get(port, `/report?x=1&token=${auth.token}`);
  assert.equal(first.status, 302);
  assert.equal(first.headers.location, '/report?x=1');
  const setCookie = String(first.headers['set-cookie']);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Strict/);
  const cookie = setCookie.split(';')[0]!;
  const next = await get(port, '/report?x=1', { cookie });
  assert.equal(next.status, 200);
  // A query token is not accepted for state-changing methods.
  assert.equal((await get(port, `/api?token=${auth.token}`, {}, 'POST')).status, 401);
  assert.equal(auth.urlFor(`http://127.0.0.1:${port}/`), `http://127.0.0.1:${port}/?token=${auth.token}`);
}));

test('tokens are random per session', () => {
  assert.notEqual(createLocalAuth().token, createLocalAuth().token);
  assert.ok(createLocalAuth().token.length >= 40);
  assert.throws(() => createLocalAuth({ token: 'short' }));
});

test('binding is loopback-only unless allowRemote is explicit', async () => {
  assert.equal(assertLoopbackBind(), '127.0.0.1');
  assert.equal(assertLoopbackBind('::1'), '::1');
  assert.equal(assertLoopbackBind('localhost'), '127.0.0.1');
  assert.throws(() => assertLoopbackBind('0.0.0.0'), /refusing to bind/);
  assert.throws(() => assertLoopbackBind('::'), /refusing to bind/);
  assert.throws(() => assertLoopbackBind('192.168.1.5'), /refusing to bind/);
  const warnings: string[] = [];
  assert.equal(assertLoopbackBind('0.0.0.0', { allowRemote: true, warn: (m) => warnings.push(m) }), '0.0.0.0');
  assert.equal(warnings.length, 1);
  await assert.rejects(listenLocal(createServer(), { host: '0.0.0.0' }), /refusing to bind/);
});
