// set_network_faults (appolo-05x.5): fault rules on a captured host session, behind the network-faults opt-in.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as http from 'node:http';
import { test } from 'node:test';
import path from 'node:path';
import { SHOP_APP, type FakeApp } from '@apollo-run/agent/testing';
import { HOST_ADDON } from '@apollo-run/network';
import { faultScopeRefusal, matchHasHost, parseFaultMatch } from './host-network-fault.js';
import { acquire, call, FAKE_MITMDUMP, refused, world, type World } from './test-support/host-world.js';

interface Upstream { base: string; hits: string[] }

async function upstream(t: { after(fn: () => Promise<void>): void }): Promise<Upstream> {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hits };
}

/** A world whose drivers point their proxy at the capture (`proxy()`), with a fake mitmdump. */
async function captureWorld(t: Parameters<typeof world>[0], userConfig: string | undefined): Promise<{ w: World; proxy: () => number | undefined }> {
  let proxyPort: number | undefined;
  const w = await world(t, {}, {
    ...(userConfig !== undefined ? { userConfig } : {}),
    driver: (app: FakeApp) =>
      Object.assign(app, {
        attachProxy: async (o: { port: number }) => {
          proxyPort = o.port;
        },
        detachProxy: async () => {
          proxyPort = undefined;
        },
      }),
    runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env } } } },
  });
  return { w, proxy: () => proxyPort };
}

/** A request through the capture proxy: its status, or 0 when the connection was dropped. */
function send(port: number | undefined, method: string, url: string): Promise<number> {
  return new Promise((resolve) => {
    const u = new URL(url);
    const req = http.request({ host: '127.0.0.1', port, method, path: u.href, headers: { host: u.host } }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', () => resolve(0));
    req.end(method === 'POST' ? '{"order":1}' : undefined);
  });
}

type Fault = { n: number; match: string; method: string | null; status: number | null; delayMs: number | null; drop: boolean; bodyBytes: number | null; contentType: string | null };
type Net = { capture: string | null; requests: { method: string; url: string; status: number; faulted: boolean }[]; faults: Fault[]; warnings: string[] };

test('set_network_faults: POST /checkout returns 500, network lists it as faulted with the active rule; rules are replaced, cleared, and gone at release', async (t) => {
  const up = await upstream(t);
  const { w, proxy } = await captureWorld(t, 'allow: [network-faults]\n');
  const session = await acquire(w, { app: SHOP_APP, captureNetwork: true });
  const h = new URL(up.base).host;

  const { out: set } = await call<{ faults: Fault[] }>(w, 'set_network_faults', { session, rules: [{ match: `${h}/checkout`, method: 'POST', status: 500 }, { match: `${h}/feed`, drop: true }] });
  assert.deepEqual(set.faults.map((f) => [f.n, f.match, f.method, f.status, f.drop]), [[1, `${h}/checkout`, 'POST', 500, false], [2, `${h}/feed`, null, null, true]]);

  assert.equal(await send(proxy(), 'POST', `${up.base}/checkout`), 500, 'the app receives 500');
  assert.equal(await send(proxy(), 'GET', `${up.base}/checkout`), 200, 'GET is not matched by the POST rule');
  assert.equal(await send(proxy(), 'GET', `${up.base}/feed`), 0, 'the connection is dropped');
  assert.deepEqual(up.hits, ['GET /checkout'], 'faulted requests never reach the server');

  const { out } = await call<Net>(w, 'get_network_requests', { session, since: 'session' });
  assert.deepEqual(out.requests.map((r) => [r.method, new URL(r.url).pathname, r.status, r.faulted]), [
    ['POST', '/checkout', 500, true],
    ['GET', '/checkout', 200, false],
    ['GET', '/feed', 0, true],
  ]);
  assert.deepEqual(out.faults.map((f) => f.match), [`${h}/checkout`, `${h}/feed`], 'the active rules are listed');

  // The rules survive network's capture restart, and the next call replaces them.
  assert.equal(await send(proxy(), 'POST', `${up.base}/checkout`), 500);
  const { out: replaced } = await call<{ faults: Fault[] }>(w, 'set_network_faults', { session, rules: [{ match: `${h}/profile`, body: '{"name":"x"}', contentType: 'application/json', delayMs: 20 }] });
  assert.deepEqual(replaced.faults, [{ n: 1, match: `${h}/profile`, method: null, status: null, delayMs: 20, drop: false, bodyBytes: 12, contentType: 'application/json' }]);
  assert.equal(await send(proxy(), 'POST', `${up.base}/checkout`), 200, 'the old rule is gone');
  assert.equal(await send(proxy(), 'GET', `${up.base}/profile`), 200, 'the body rule answers 200');
  assert.ok(!up.hits.includes('GET /profile'));

  const { out: cleared } = await call<{ faults: Fault[] }>(w, 'set_network_faults', { session, rules: [] });
  assert.deepEqual(cleared.faults, []);
  const { out: after } = await call<Net>(w, 'get_network_requests', { session });
  assert.deepEqual(after.faults, []);
  await call(w, 'release_device', { session });

  const s2 = await acquire(w, { app: SHOP_APP, captureNetwork: true });
  const { out: fresh } = await call<Net>(w, 'get_network_requests', { session: s2 });
  assert.deepEqual(fresh.faults, [], 'no rule outlives its session');
  await call(w, 'release_device', { session: s2 });
});

test('set_network_faults: refused without the network-faults opt-in (naming it), without capture, and for invalid rules', async (t) => {
  const plain = await captureWorld(t, undefined);
  const s1 = await acquire(plain.w, { app: SHOP_APP, captureNetwork: true });
  await refused(plain.w, 'set_network_faults', { session: s1, rules: [{ match: '/checkout', status: 500 }] }, /^not_allowed: refused by policy: set_network_faults needs the user's opt-in, network-faults in the allow: list of the user-level config \(then release_device and acquire_device again\)$/);
  const { out } = await call<Net>(plain.w, 'get_network_requests', { session: s1 });
  assert.deepEqual(out.faults, []);
  await call(plain.w, 'release_device', { session: s1 });

  const allowed = await captureWorld(t, 'allow: [network-faults]\n');
  const s2 = await acquire(allowed.w, { app: SHOP_APP });
  await refused(allowed.w, 'set_network_faults', { session: s2, rules: [] }, /captured session.*captureNetwork: true/);
  await call(allowed.w, 'release_device', { session: s2 });
  const s3 = await acquire(allowed.w, { app: SHOP_APP, captureNetwork: true });
  await refused(allowed.w, 'set_network_faults', { session: s3, rules: [{ match: '/a', drop: true, status: 500 }] }, /invalid fault rules: rule 1: drop cannot/);
  await refused(allowed.w, 'set_network_faults', { session: s3, rules: [{ match: '/a' }] }, /give at least one/);
  await refused(allowed.w, 'set_network_faults', { session: s3, rules: [{ match: '/a', status: 700 }] }, /status/);
  // The device proxy sends every app's traffic through the rules: each match must name the server.
  await refused(
    allowed.w,
    'set_network_faults',
    { session: s3, rules: [{ match: 'api.example.com/a', status: 500 }, { match: '/checkout', status: 500 }, { match: 'checkout', drop: true }] },
    /fault rules 2, 3: match must start with the server's host.*every app on the device/,
  );
  // HTTPS passes through undecrypted on Android: an https rule would be accepted and never apply.
  await refused(
    allowed.w,
    'set_network_faults',
    { session: s3, rules: [{ match: 'http://api.example.com/a', status: 500 }, { match: 'https://api.example.com/a', status: 500 }] },
    /fault rule 2: HTTPS is not captured on Android/,
  );
  const { out: none } = await call<Net>(allowed.w, 'get_network_requests', { session: s3 });
  assert.deepEqual(none.faults, [], 'a refused list changes nothing');
  await call(allowed.w, 'release_device', { session: s3 });
});

test('get_network_requests: while a session has recorded nothing, the warnings say why it may be empty', async (t) => {
  const up = await upstream(t);
  const { w, proxy } = await captureWorld(t, undefined);
  const session = await acquire(w, { app: SHOP_APP, captureNetwork: true });
  const silent = /none may have finished yet, or it may ignore the system proxy/;
  const { out: empty } = await call<Net>(w, 'get_network_requests', { session });
  assert.match(empty.warnings.join('\n'), silent);
  assert.equal(await send(proxy(), 'GET', `${up.base}/feed`), 200);
  const { out } = await call<Net>(w, 'get_network_requests', { session });
  assert.doesNotMatch(out.warnings.join('\n'), silent);
  await call(w, 'release_device', { session });
});

test('set_network_faults: the host addon reads fault rules only with the opt-in; it always logs flows and watches stdin', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-fault-args-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const argsOf = async (userConfig: string | undefined, log: string): Promise<string[][]> => {
    const w = await world(t, {}, {
      ...(userConfig !== undefined ? { userConfig } : {}),
      driver: (app: FakeApp) => Object.assign(app, { attachProxy: async () => undefined, detachProxy: async () => undefined }),
      runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env, FAKE_MITM_ARGS_LOG: log } } } },
    });
    await call(w, 'release_device', { session: await acquire(w, { app: SHOP_APP, captureNetwork: true }) });
    return readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
  };
  const withOptIn = await argsOf('allow: [network-faults]\n', path.join(dir, 'on.log'));
  assert.ok(withOptIn.length >= 2, 'warm-up and the session segment');
  for (const args of withOptIn) {
    assert.equal(args[args.indexOf('-s') + 1], HOST_ADDON);
    assert.ok(args.some((a) => /^apollo_faults=.*faults\.json$/.test(a)), args.join(' '));
  }
  for (const args of await argsOf(undefined, path.join(dir, 'off.log'))) {
    assert.equal(args[args.indexOf('-s') + 1], HOST_ADDON);
    assert.ok(!args.some((a) => a.startsWith('apollo_faults=')), args.join(' '));
    assert.ok(args.some((a) => /^apollo_flows=.*flows\.jsonl$/.test(a)) && args.includes('apollo_watch_stdin=true'), args.join(' '));
    assert.ok(!args.some((a) => a.startsWith('proxyauth=')), 'no proxy auth on a loopback capture');
  }
});

test('acquire with captureNetwork: the device\'s reversed ports and forwarder reach mitmdump', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-host-reverse-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'args.log');
  const w = await world(t, {}, {
    driver: (app: FakeApp) => Object.assign(app, { attachProxy: async () => undefined, detachProxy: async () => undefined, reversedPorts: async () => new Map([[3000, 8081]]), forwardToDevice: async () => 41000 }),
    runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env, FAKE_MITM_ARGS_LOG: log } } } },
  });
  await call(w, 'release_device', { session: await acquire(w, { app: SHOP_APP, captureNetwork: true }) });
  // The last start is the session's (the first is the warm-up, with no device).
  const args = JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1)!) as string[];
  assert.ok(args.includes('apollo_reverse_ports=3000:8081') && args.some((a) => a.startsWith('apollo_forwards=')), args.join(' '));
});

test('set_network_faults: a delay-only rule whose upstream then fails is listed as faulted with status 0; get_network_requests calls restart nothing', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-fault-delay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'args.log');
  let proxyPort: number | undefined;
  let attaches = 0;
  const w = await world(t, {}, {
    userConfig: 'allow: [network-faults]\n',
    driver: (app: FakeApp) =>
      Object.assign(app, {
        attachProxy: async (o: { port: number }) => {
          attaches++;
          proxyPort = o.port;
        },
        detachProxy: async () => {
          proxyPort = undefined;
        },
      }),
    runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env, FAKE_MITM_ARGS_LOG: log } } } },
  });
  const session = await acquire(w, { app: SHOP_APP, captureNetwork: true });
  await call(w, 'set_network_faults', { session, rules: [{ match: '127.0.0.1:9/slow', delayMs: 30 }] });
  // Nothing listens on port 9 of 127.0.0.1: the upstream connection fails after the delay.
  assert.equal(await send(proxyPort, 'GET', 'http://127.0.0.1:9/slow'), 502);
  for (let i = 0; i < 3; i++) {
    const { out } = await call<Net>(w, 'get_network_requests', { session, since: 'session' });
    assert.deepEqual(out.requests.map((r) => [new URL(r.url).pathname, r.status, r.faulted]), [['/slow', 0, true]]);
  }
  assert.equal(attaches, 1, 'the device proxy was set once');
  assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 2, 'warm-up and one mitmdump for the session');
  await call(w, 'release_device', { session });
});

test('set_network_faults scope: a match names a server when it starts with a host (after an optional scheme, before a port or path)', () => {
  for (const m of ['api.example.com', 'api.example.com/checkout', 'https://api.example.com/checkout', 'http://127.0.0.1:8080/x', 'localhost:3000/api', '[::1]:8080/a', 'shop.example.co.uk?x=1']) {
    assert.ok(matchHasHost(m), m);
  }
  for (const m of ['/checkout', 'checkout', '?id=1', 'v1.2/items', 'https:///x', ':8080/x', 'config.json', 'index.html', 'v1.users/list', 'app/config.json', 'api.example.com:99999/x']) {
    assert.ok(!matchHasHost(m), m);
  }
  // With a scheme any host name is taken; a port and path stay apart from the host.
  assert.ok(matchHasHost('https://config.json/x'));
  assert.deepEqual(parseFaultMatch('https://API.example.com:8443/v1?x#frag'), { scheme: 'https', host: 'api.example.com', port: 8443, path: '/v1?x' });
  assert.deepEqual(parseFaultMatch('[::1]:8080/a'), { host: '::1', port: 8080, path: '/a' });
  assert.deepEqual(parseFaultMatch('shop.example.co.uk?x=1'), { host: 'shop.example.co.uk', path: '/?x=1' });
  assert.match(faultScopeRefusal([{ match: 'config.json', status: 500 }, { match: 'v1.users/list', status: 500 }], false) ?? '', /fault rules 1, 2: .*config\.json, index\.html and v1\.users\/list are paths/);
  assert.equal(faultScopeRefusal([{ match: '/checkout', status: 500 }], true), undefined, 'an iOS simulator\'s local capture takes a path alone');
  assert.match(faultScopeRefusal([{ match: '/checkout', status: 500 }], false) ?? '', /fault rule 1: match must start with the server's host/);
  assert.equal(faultScopeRefusal([{ match: 'api.example.com/checkout', status: 500 }], false), undefined);
});

test('set_network_faults: on Android a rule for a server seen only over HTTPS is refused; http:// is always taken', async (t) => {
  const up = await upstream(t);
  const { w, proxy } = await captureWorld(t, 'allow: [network-faults]\n');
  const session = await acquire(w, { app: SHOP_APP, captureNetwork: true });
  const h = new URL(up.base).host;
  // The app reaches the server over TLS: the tunnel passes through, and no rule can touch it.
  await new Promise<void>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy(), method: 'CONNECT', path: h });
    req.on('connect', (_res, socket) => {
      socket.destroy();
      resolve();
    });
    req.on('error', reject);
    req.end();
  });
  await refused(w, 'set_network_faults', { session, rules: [{ match: `${h}/checkout`, status: 500 }] }, /fault rule 1: HTTPS is not captured on Android/);
  await call(w, 'set_network_faults', { session, rules: [{ match: `http://${h}/checkout`, status: 500 }] });
  // Seen over plain HTTP too: the same rule without a scheme applies to those requests.
  assert.equal(await send(proxy(), 'GET', `${up.base}/feed`), 200);
  await call(w, 'set_network_faults', { session, rules: [{ match: `${h}/checkout`, status: 500 }] });
  assert.equal(await send(proxy(), 'GET', `${up.base}/checkout`), 500);
  await call(w, 'release_device', { session });
});

test('acquire with captureNetwork through an adb server on another computer: the result and get_network_requests warn', async (t) => {
  const networkCapture = { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env } };
  const acquiring = async (remoteAdbServer: boolean): Promise<{ next: string; warnings: string[] }> => {
    const w = await world(t, {}, {
      driver: (app: FakeApp) => Object.assign(app, { attachProxy: async () => undefined, detachProxy: async () => undefined, ...(remoteAdbServer ? { remoteAdbServer } : {}) }),
      runs: { host: { networkCapture } },
    });
    const acquired = await call<{ session: string; next: string }>(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true });
    const listed = await call<{ warnings: string[] }>(w, 'get_network_requests', { session: acquired.out.session });
    await call(w, 'release_device', { session: acquired.out.session });
    return { next: acquired.out.next, warnings: listed.out.warnings };
  };
  const remote = await acquiring(true);
  assert.match(remote.next, /^Warning: adb's server is on another computer, .*localhost.*Call observe_device/);
  assert.ok(remote.warnings.some((x) => x.startsWith('adb\'s server is on another computer')), remote.warnings.join('\n'));
  const local = await acquiring(false);
  assert.doesNotMatch(`${local.next} ${local.warnings.join(' ')}`, /another computer/);
});
