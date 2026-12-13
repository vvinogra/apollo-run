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

async function withServer(fn: (port: number, auth: LocalAuth) => Promise<void>, opts: Parameters<typeof createLocalAuth>[0] = {}): Promise<void> {
  const auth = createLocalAuth(opts);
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

test('requests are refused until the port is known; then only that port passes', async () => {
  const auth = createLocalAuth();
  const server: Server = createServer((req, res) => {
    if (!auth.guard(req, res)) return;
    res.end('secret page');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r)); // not listenLocal: port never set
  const port = (server.address() as { port: number }).port;
  try {
    const bearer = { authorization: `Bearer ${auth.token}` };
    assert.equal((await get(port, '/', { ...bearer, host: `127.0.0.1:${port}` })).status, 403);
    assert.equal((await get(port, '/', { ...bearer, host: '127.0.0.1:1' })).status, 403, 'any localhost port used to pass');
    auth.setPort(port);
    assert.equal((await get(port, '/', { ...bearer, host: `127.0.0.1:${port}` })).status, 200);
    assert.equal((await get(port, '/', { ...bearer, host: '127.0.0.1:1' })).status, 403);
  } finally {
    await new Promise((r) => server.close(r));
  }
  assert.throws(() => createLocalAuth({ port: 0 }), /1-65535/);
  assert.throws(() => auth.setPort(70000), /1-65535/);
});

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

async function login(port: number, auth: LocalAuth): Promise<string> {
  const first = await get(port, `/?token=${auth.token}`);
  assert.equal(first.status, 302);
  return String(first.headers['set-cookie']).split(';')[0]!;
}

test('the session cookie is a separate random id, never the master token', () => withServer(async (port, auth) => {
  const cookie = await login(port, auth);
  assert.ok(!cookie.includes(auth.token), cookie);
  assert.notEqual(cookie, await login(port, auth));
  assert.equal((await get(port, '/', { cookie })).status, 200);
  // The raw token in the cookie is no longer a credential.
  assert.equal((await get(port, '/', { cookie: `${auth.cookieName}=${auth.token}` })).status, 401);
}));

test('requests from another localhost port are refused (Sec-Fetch-Site same-site / cross-site)', () => withServer(async (port, auth) => {
  const cookie = await login(port, auth);
  assert.equal((await get(port, '/api/run', { cookie, 'sec-fetch-site': 'same-site' })).status, 403);
  assert.equal((await get(port, '/api/run', { cookie, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await get(port, '/api/run', { cookie, 'sec-fetch-site': 'same-origin' })).status, 200);
  assert.equal((await get(port, '/api/run', { cookie, 'sec-fetch-site': 'none' })).status, 200);
  assert.equal((await get(port, '/api/run', { cookie, origin: 'http://127.0.0.1:9', 'sec-fetch-site': 'same-site' }, 'POST')).status, 403);
}));

test('cookie-authenticated state-changing requests need our own Origin', () => withServer(async (port, auth) => {
  const cookie = await login(port, auth);
  assert.equal((await get(port, '/api/run', { cookie }, 'POST')).status, 403);
  assert.equal((await get(port, '/api/run', { cookie, origin: `http://127.0.0.1:${port}` }, 'POST')).status, 200);
  // Bearer API clients (curl, MCP) send no Origin and stay allowed.
  assert.equal((await get(port, '/api/run', { authorization: `Bearer ${auth.token}` }, 'POST')).status, 200);
}));

test('browserSessions: false is Bearer-only', () => withServer(async (port, auth) => {
  assert.equal((await get(port, `/?token=${auth.token}`)).status, 401);
  assert.equal((await get(port, '/', { authorization: `Bearer ${auth.token}` })).status, 200);
}, { browserSessions: false }));

test('the token-stripping redirect never becomes protocol-relative', () => withServer(async (port, auth) => {
  for (const p of [`/.//evil.test/?token=${auth.token}`, `//evil.test/?token=${auth.token}`, `/%2F/evil.test/?token=${auth.token}`]) {
    const r = await get(port, p);
    assert.equal(r.status, 302, p);
    const loc = String(r.headers.location);
    assert.ok(loc.startsWith('/') && !loc.startsWith('//') && !loc.startsWith('/\\'), `${p} -> ${loc}`);
  }
}));

test('loopback bind checks every octet', () => {
  assert.equal(assertLoopbackBind('127.0.0.1'), '127.0.0.1');
  assert.equal(assertLoopbackBind('127.255.255.254'), '127.255.255.254');
  assert.equal(assertLoopbackBind('::ffff:127.0.0.1'), '::ffff:127.0.0.1');
  for (const bad of ['127.999.0.1', '127.0.0.256', '127.0.0.01', '127.1', '127.0.0.1.5', '::ffff:127.0.0.300']) {
    assert.throws(() => assertLoopbackBind(bad), /refusing to bind/, bad);
  }
});
