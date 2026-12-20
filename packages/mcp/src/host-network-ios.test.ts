// iOS network capture (appolo-05x.6): behind the ios-network-capture opt-in; a simulator through
// mitmdump's local capture mode with the CA in its keychain, a real iPhone through a Wi-Fi proxy
// the user sets by hand (the result says how).
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SHOP_APP } from '@apollo-run/agent/testing';
import { serializeXmlPlist, type DeviceInfo, type Runner } from '@apollo-run/devices';
import { IOS_CAPTURE_GUIDE, portFree } from './host-network-ios.js';
import { acquire, call, FAKE_MITMDUMP, refused, world } from './test-support/host-world.js';

const IOS_ENV = `app:\n  ios: ${SHOP_APP}\n`;
const SIMULATOR: DeviceInfo = { id: 'SIM-0001', platform: 'ios', kind: 'simulator', name: 'iPhone 15', osVersion: '17.0', state: 'ready' };
const IPHONE: DeviceInfo = { id: '00008110-000A', platform: 'ios', kind: 'physical', name: 'Ada\'s iPhone', osVersion: '17.4', state: 'ready' };
const OPT_IN = 'allow: [ios-network-capture]\n';

interface Setup { mode: string; proxyHost: string | null; proxyPort: number | null; proxyUser: string | null; proxyPassword: string | null; steps: string[]; undo: string[]; guide: string }

async function scratch(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-ios-net-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A simulator's installed app: an .app with an Info.plist naming its executable. */
async function installedApp(dir: string, executable: string): Promise<string> {
  const app = path.join(dir, 'Containers', `${executable}.app`);
  await mkdir(app, { recursive: true });
  await writeFile(path.join(app, 'Info.plist'), serializeXmlPlist({ CFBundleIdentifier: SHOP_APP, CFBundleExecutable: executable, CFBundleSupportedPlatforms: ['iPhoneSimulator'] }));
  return app;
}

/** A fake `xcrun simctl`: get_app_container answers `container` (or fails), keychain calls are recorded. */
function fakeSimctl(container: string | undefined): { run: Runner; calls: string[][] } {
  const calls: string[][] = [];
  const run: Runner = async (command, args) => {
    calls.push([command, ...args]);
    if (args[1] === 'get_app_container') {
      return container ? { code: 0, stdout: `${container}\n`, stderr: '' } : { code: 2, stdout: '', stderr: 'No such file or directory' };
    }
    if (args[1] === 'keychain') return { code: 0, stdout: '', stderr: '' };
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
  return { run, calls };
}

const argsOf = (log: string): string[][] => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]) : []);

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '0.0.0.0', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

test('iOS captureNetwork without the ios-network-capture opt-in is refused, names the opt-in and the guide, and gives the device back', async (t) => {
  const dir = await scratch(t);
  const log = path.join(dir, 'args.log');
  const w = await world(t, { '.apollo/env/dev.yaml': IOS_ENV }, {
    devices: [SIMULATOR],
    runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env, FAKE_MITM_ARGS_LOG: log } }, iosNetwork: { confdir: path.join(dir, 'mitmproxy'), run: fakeSimctl(undefined).run } } },
  });
  await refused(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true }, /ios-network-capture.*docs\/ios-network-capture\.md.*the device was given back/);
  assert.equal(w.releases.length, 1, 'the device was given back');
  assert.deepEqual(argsOf(log), [], 'mitmdump never started');
  // Without captureNetwork, an iOS session needs no opt-in.
  await call(w, 'release_device', { session: await acquire(w, { app: SHOP_APP }) });
});

test('iOS simulator capture: the CA goes into the simulator keychain and mitmdump captures the app process in local mode; network lists its requests', async (t) => {
  const dir = await scratch(t);
  const log = path.join(dir, 'args.log');
  const confdir = path.join(dir, 'mitmproxy');
  const simctl = fakeSimctl(await installedApp(dir, 'ShopApp'));
  const w = await world(t, { '.apollo/env/dev.yaml': IOS_ENV }, {
    devices: [SIMULATOR],
    userConfig: OPT_IN,
    runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env, FAKE_MITM_ARGS_LOG: log } }, iosNetwork: { confdir, run: simctl.run } } },
  });
  const { out } = await call<{ session: string; networkCapture: boolean; networkSetup: Setup | null }>(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true });
  assert.equal(out.networkCapture, true);
  assert.equal(out.networkSetup?.mode, 'simulator');
  assert.equal(out.networkSetup?.guide, IOS_CAPTURE_GUIDE);
  assert.ok(out.networkSetup?.steps.some((s) => /Network Extensions/.test(s)), 'says macOS may ask to allow the network extension');
  assert.ok(out.networkSetup?.undo.some((s) => s.includes(`xcrun simctl keychain ${SIMULATOR.id} reset`)));
  assert.deepEqual(simctl.calls.map((c) => c.slice(0, 4)), [['xcrun', 'simctl', 'get_app_container', SIMULATOR.id], ['xcrun', 'simctl', 'keychain', SIMULATOR.id]]);
  assert.deepEqual(simctl.calls[1]!.slice(4), ['add-root-cert', path.join(confdir, 'mitmproxy-ca-cert.pem')]);
  const args = argsOf(log);
  assert.ok(args.length >= 2, 'warm-up and the session segment');
  for (const a of args) {
    // mitmproxy matches local:<spec> as a substring of the process's executable path: the app bundle's own executable.
    assert.ok(a.join(' ').includes('--mode regular --mode local:ShopApp.app/ShopApp'), a.join(' '));
    assert.ok(!a.some((x) => x.startsWith('proxyauth=')), 'no proxy auth on loopback');
    assert.ok(a.includes(`confdir=${confdir}`), 'the kept mitmproxy directory');
    assert.equal(a[a.indexOf('--listen-host') + 1], '127.0.0.1');
  }
  assert.equal(out.networkSetup?.proxyPassword, null);
  const { out: netOut } = await call<{ capture: string | null; requests: unknown[] }>(w, 'get_network_requests', { session: out.session });
  assert.equal(netOut.capture, null);
  assert.equal(argsOf(log).length, args.length, 'network restarts nothing');
  const { out: released } = await call<{ reminder?: string }>(w, 'release_device', { session: out.session });
  assert.equal(released.reminder, undefined, 'nothing to undo by hand on a simulator');
  assert.ok(existsSync(path.join(confdir, 'mitmproxy-ca-cert.pem')), 'the CA directory is kept for the next session');
});

test('iOS simulator capture is refused when the app\'s process name cannot be found, and gives the device back', async (t) => {
  const dir = await scratch(t);
  const w = await world(t, { '.apollo/env/dev.yaml': IOS_ENV }, {
    devices: [SIMULATOR],
    userConfig: OPT_IN,
    runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env } }, iosNetwork: { confdir: path.join(dir, 'm'), run: fakeSimctl(undefined).run } } },
  });
  await refused(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true }, /captureNetwork: .*CFBundleExecutable.*install the app on the simulator/);
  assert.equal(w.releases.length, 1);
});

/** A GET through the LAN proxy on 127.0.0.1:`port`, with proxy credentials when given: its status. */
function viaProxy(port: number, target: string, auth?: { user: string; password: string }): Promise<number> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { host: new URL(target).host };
    if (auth) headers['proxy-authorization'] = `Basic ${Buffer.from(`${auth.user}:${auth.password}`).toString('base64')}`;
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path: target, headers }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.on('error', reject);
    req.end();
  });
}

async function iphoneWorld(t: Parameters<typeof world>[0], extra: { idleMs?: number; mitmMode?: string; userConfig?: string } = {}) {
  const dir = await scratch(t);
  const log = path.join(dir, 'args.log');
  const port = await freePort();
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => upstream.close(() => r())));
  const w = await world(t, { '.apollo/env/dev.yaml': IOS_ENV }, {
    devices: [IPHONE],
    userConfig: extra.userConfig ?? OPT_IN,
    runs: {
      host: {
        ...(extra.idleMs !== undefined ? { idleMs: extra.idleMs } : {}),
        networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env, FAKE_MITM_ARGS_LOG: log, ...(extra.mitmMode ? { FAKE_MITM_MODE: extra.mitmMode } : {}) } },
        iosNetwork: { confdir: path.join(dir, 'mitmproxy'), run: fakeSimctl(undefined).run, lanAddress: () => '192.168.1.20', port, ownAddresses: () => ['127.0.0.1', '192.168.1.20', 'fe80::1', 'bad addr'] },
      },
    },
  });
  return { w, log, port, base: `http://127.0.0.1:${(upstream.address() as net.AddressInfo).port}` };
}

test('real iPhone capture: mitmdump listens on the LAN with proxy authentication; the result gives the proxy, its one-time password and the steps; release reminds to remove the proxy and the listener is gone', async (t) => {
  const { w, log, port, base } = await iphoneWorld(t);
  const { out } = await call<{ session: string; networkSetup: Setup | null; next: string }>(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true });
  const setup = out.networkSetup!;
  assert.equal(setup.mode, 'wifi-proxy');
  assert.equal(setup.proxyHost, '192.168.1.20');
  assert.equal(setup.proxyPort, port);
  assert.equal(setup.proxyUser, 'apollo');
  const password = setup.proxyPassword!;
  assert.match(password, /^[A-Za-z0-9_-]{16}$/, 'a random password, shown in networkSetup');
  const steps = setup.steps.join('\n');
  assert.match(steps, new RegExp(`Settings > Wi-Fi > \\(i\\).*Configure Proxy > Manual: Server 192\\.168\\.1\\.20, Port ${port}, Authentication on, Username apollo, Password ${password}`));
  assert.match(steps, /http:\/\/mitm\.it/);
  assert.match(steps, /VPN & Device Management/);
  assert.match(steps, /Certificate Trust Settings/);
  assert.match(out.next, /Wi-Fi proxy/);
  for (const a of argsOf(log)) {
    assert.equal(a[a.indexOf('--listen-host') + 1], '0.0.0.0');
    assert.ok(a.some((x) => /^proxyauth=@.*htpasswd$/.test(x)) && a.includes('apollo_one_client=true'), a.join(' '));
    assert.ok(!a.join(' ').includes(password), 'the password is not on mitmdump\'s command line');
    assert.ok(a.includes('apollo_own_addrs=127.0.0.1,192.168.1.20,fe80::1'), `the proxy refuses this Mac's own addresses: ${a.join(' ')}`);
  }
  assert.equal(argsOf(log).at(-1)![argsOf(log).at(-1)!.indexOf('--listen-port') + 1], String(port));
  assert.ok(w.stderr.some((l) => /WARNING: mitmdump listens on 0\.0\.0\.0/.test(l)), 'the server warns about the LAN listener');
  assert.ok(!w.stderr.join('').includes(password), 'the server log never shows the password');

  // Someone else on the LAN without the password: refused, and not listed.
  assert.equal(await viaProxy(port, `${base}/stranger`), 407);
  // The iPhone's requests, through the proxy the user set with the password.
  const auth = { user: 'apollo', password };
  assert.equal(await viaProxy(port, `${base}/api/feed`, auth), 200);
  assert.equal(await viaProxy(port, `${base}/echo/${password}`, auth), 200);
  const { out: netOut } = await call<{ requests: { url: string; status: number }[] }>(w, 'get_network_requests', { session: out.session, since: 'session' });
  assert.deepEqual(netOut.requests.map((r) => [r.url.replace(base, ''), r.status]), [['/api/feed', 200], ['/echo/***', 200]], 'the password is masked outside networkSetup');
  assert.equal(argsOf(log).length, 2, 'network restarts nothing (warm-up and the session\'s mitmdump)');
  const { out: released } = await call<{ reminder?: string }>(w, 'release_device', { session: out.session });
  assert.match(released.reminder ?? '', /Configure Proxy > Off/);
  assert.doesNotMatch(released.reminder ?? '', new RegExp(password));
  // Nothing listens on the LAN port once the session is over.
  await assert.rejects(viaProxy(port, `${base}/after`, auth), /ECONNREFUSED/);
});

test('real iPhone capture: a session ended by the idle timeout still reminds to remove the Wi-Fi proxy, at release_device and in the server log', async (t) => {
  const { w } = await iphoneWorld(t, { idleMs: 300 });
  const { out } = await call<{ session: string }>(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true });
  const { until } = await import('./test-support/host-world.js');
  await until('the idle timeout ended the session', () => w.stderr.some((l) => l.includes(`host session ${out.session}: network capture stopped`)));
  const { out: released } = await call<{ alreadyEnded: string | null; reminder?: string }>(w, 'release_device', { session: out.session });
  assert.match(released.alreadyEnded ?? '', /idle/);
  assert.match(released.reminder ?? '', /Configure Proxy > Off/);
});

test('real iPhone capture without a LAN address is refused and gives the device back', async (t) => {
  const dir = await scratch(t);
  const w = await world(t, { '.apollo/env/dev.yaml': IOS_ENV }, {
    devices: [IPHONE],
    userConfig: OPT_IN,
    runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env } }, iosNetwork: { confdir: path.join(dir, 'm'), lanAddress: () => undefined } } },
  });
  await refused(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true }, /captureNetwork: .*no LAN IPv4 address/);
  assert.equal(w.releases.length, 1);
});

test('real iPhone capture: when mitmdump dies, network says the Wi-Fi proxy still points at this Mac and how to undo it (no device proxy was reset)', async (t) => {
  const { w } = await iphoneWorld(t, { mitmMode: 'sigint-300' });
  const { out } = await call<{ session: string }>(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true });
  await new Promise((r) => setTimeout(r, 600));
  const { out: net } = await call<{ capture: string | null; warnings: string[] }>(w, 'get_network_requests', { session: out.session });
  assert.match(net.capture ?? '', /^stopped/);
  const problem = net.warnings.find((p) => /mitmdump stopped on its own/.test(p)) ?? '';
  assert.match(problem, /Wi-Fi proxy still points at this Mac.*Configure Proxy > Off/);
  assert.doesNotMatch(problem, /device proxy was reset/);
  assert.ok(w.stderr.some((l) => /mitmdump stopped; .*Configure Proxy > Off/.test(l)), 'the server log says how to undo it too');
  await call(w, 'release_device', { session: out.session });
});

test('set_network_faults on a real iPhone (the Wi-Fi proxy carries every app) needs a host in each match; an iOS simulator takes a path', async (t) => {
  const { w } = await iphoneWorld(t, { userConfig: 'allow: [ios-network-capture, network-faults]\n' });
  const { out } = await call<{ session: string }>(w, 'acquire_device', { app: SHOP_APP, captureNetwork: true });
  await refused(w, 'set_network_faults', { session: out.session, rules: [{ match: '/checkout', status: 500 }] }, /fault rule 1: match must start with the server's host.*every app on the device/);
  const { out: set } = await call<{ faults: { match: string }[] }>(w, 'set_network_faults', { session: out.session, rules: [{ match: 'api.example.com/checkout', status: 500 }] });
  assert.deepEqual(set.faults.map((f) => f.match), ['api.example.com/checkout']);
  await call(w, 'release_device', { session: out.session });

  const dir = await scratch(t);
  const sim = await world(t, { '.apollo/env/dev.yaml': IOS_ENV }, {
    devices: [SIMULATOR],
    userConfig: 'allow: [ios-network-capture, network-faults]\n',
    runs: { host: { networkCapture: { command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: { ...process.env } }, iosNetwork: { confdir: path.join(dir, 'mitmproxy'), run: fakeSimctl(await installedApp(dir, 'ShopApp')).run } } },
  });
  const { out: simOut } = await call<{ session: string }>(sim, 'acquire_device', { app: SHOP_APP, captureNetwork: true });
  const { out: simSet } = await call<{ faults: { match: string }[] }>(sim, 'set_network_faults', { session: simOut.session, rules: [{ match: '/checkout', status: 500 }] });
  assert.deepEqual(simSet.faults.map((f) => f.match), ['/checkout'], 'local capture sees only the app\'s process');
  await call(sim, 'release_device', { session: simOut.session });
});

test('the real-iPhone proxy port is not free while another process listens on 127.0.0.1 only', async (t) => {
  const held = net.createServer();
  await new Promise<void>((r) => held.listen(0, '127.0.0.1', r));
  t.after(() => new Promise<void>((r) => held.close(() => r())));
  assert.equal(await portFree((held.address() as net.AddressInfo).port), false);
  assert.equal(await portFree(await freePort()), true);
});
