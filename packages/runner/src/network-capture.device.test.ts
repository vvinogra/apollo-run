import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Adb, createDevicePool } from '@apollo-run/devices';
import { NETWORK_HAR_FILE, RunNetworkCapture } from '@apollo-run/network';

/**
 * On-device network capture smoke test (appolo-n2y.18). Skipped unless an Android emulator and the
 * sample app are named, with `mitmdump` on PATH:
 *   APOLLO_CAPTURE_ANDROID=emulator-5554 APOLLO_SAMPLE_APK=<sample-debug.apk> npm test -w @apollo-run/runner
 * The driver helpers and the sample app are installed on the device named.
 *
 * The real chain, with no model: mitmdump, `adb reverse`, the device's system proxy, and the app's
 * request to a server on this computer at 10.0.2.2, which must be answered and end up in network.har.
 */
const serial = process.env['APOLLO_CAPTURE_ANDROID'];
const apk = process.env['APOLLO_SAMPLE_APK'];
const SAMPLE = 'app.apollo.sample';

test('network capture on an emulator: the app\'s request to 10.0.2.2 is answered and is in network.har', {
  skip: (!serial || !apk) && 'set APOLLO_CAPTURE_ANDROID=<emulator serial> and APOLLO_SAMPLE_APK=<apk>',
  timeout: 600_000,
}, async (t) => {
  const server = createServer((_req, res) => res.end('ok'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://10.0.2.2:${(server.address() as { port: number }).port}/capture-smoke`;
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-capture-device-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const pool = createDevicePool({ helperInstall: {} });
  const [driver] = await pool.acquireMany([{ platform: 'android', id: serial! }]);
  t.after(() => pool.release(driver!));
  await driver!.installApp!(apk!, { expectedAppId: SAMPLE });
  const run = await RunNetworkCapture.open({ signalCleanup: null });
  t.after(() => run.dispose());

  const session = await run.hook(dir).start(driver!, t.signal);
  await driver!.perform({ type: 'kill_app', appId: SAMPLE });
  await driver!.perform({ type: 'deep_link', url: `apollosample://get?url=${encodeURIComponent(url)}` });
  // What the app shows for its request: "GET 200", or why it failed.
  const until = Date.now() + 90_000;
  while (!(await driver!.observe()).hierarchy.some((n) => n.text === 'GET 200')) {
    assert.ok(Date.now() < until, 'the app did not show GET 200 within 90 s');
    await new Promise((r) => setTimeout(r, 1_000));
  }
  const summary = await session.finish((s) => s);

  assert.equal(summary.problem, undefined);
  assert.notEqual(summary.proxyReset, false);
  const har = JSON.parse(await readFile(path.join(dir, NETWORK_HAR_FILE), 'utf8')) as { log: { entries: { request: { url: string }; response: { status: number } }[] } };
  assert.deepEqual(har.log.entries.filter((e) => e.request.url === url).map((e) => e.response.status), [200], 'the request, as the app asked for it');
  assert.equal((await new Adb().shellChecked(serial!, ['settings', 'get', 'global', 'http_proxy'])).trim(), ':0', 'the device proxy is reset');
});
