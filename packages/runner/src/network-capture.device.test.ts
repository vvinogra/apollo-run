import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Adb, createDevicePool } from '@apollo-run/devices';
import { deviceAdb, rerunAfterSystemRelaunch } from '@apollo-run/devices/dist/testing/relaunch.js';
import { NETWORK_HAR_FILE, RunNetworkCapture } from '@apollo-run/network';

/**
 * On-device network capture smoke test (appolo-n2y.18, appolo-n2y.12). Skipped unless an Android emulator and the
 * sample app are named, with `mitmdump` on PATH:
 *   APOLLO_CAPTURE_ANDROID=emulator-5554 APOLLO_SAMPLE_APK=<sample-debug.apk> npm test -w @apollo-run/runner
 * The driver helpers and the sample app are installed on the device named.
 *
 * The real chain, with no model: mitmdump, `adb reverse`, the device's system proxy, and the app's
 * requests to a server on this computer (at 10.0.2.2, and at ports `adb reverse` forwards to the
 * server's, one of them added during the capture) and to a server on the device itself, which must
 * be answered and end up in network.har.
 */
const serial = process.env['APOLLO_CAPTURE_ANDROID'];
const apk = process.env['APOLLO_SAMPLE_APK'];
const SAMPLE = 'app.apollo.sample';
/** A port on the device that `adb reverse` forwards to the server's port here. */
const DEVICE_PORT = 28765;
/** One forwarded only after the capture has started. */
const LATE_PORT = 28766;
/** One a server on the device itself listens on. */
const OWN_PORT = 28767;
/** The device's server: toybox netcat runs this for each connection. */
const ANSWER = 'while read -r l; do [ ${#l} -le 1 ] && break; done; printf "HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\nConnection: close\\r\\n\\r\\nok"';

test('network capture on an emulator: the app\'s requests to 10.0.2.2, to reversed ports and to a server on the device are answered and are in network.har', {
  skip: (!serial || !apk) && 'set APOLLO_CAPTURE_ANDROID=<emulator serial> and APOLLO_SAMPLE_APK=<apk>',
  timeout: 600_000,
}, async (t) => {
  const server = createServer((_req, res) => res.end('ok'));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as { port: number };
  const urls = [
    `http://10.0.2.2:${port}/capture-smoke`,
    `http://localhost:${DEVICE_PORT}/capture-reversed`,
    `http://localhost:${LATE_PORT}/capture-reversed-late`,
    `http://localhost:${OWN_PORT}/capture-on-the-device`,
  ];
  const adb = new Adb();

  const pool = createDevicePool({ helperInstall: {} });
  const [driver] = await pool.acquireMany([{ platform: 'android', id: serial! }]);
  t.after(() => pool.release(driver!));
  await driver!.installApp!(apk!, { expectedAppId: SAMPLE });
  await adb.checked(serial!, ['reverse', `tcp:${DEVICE_PORT}`, `tcp:${port}`]);
  t.after(() => adb.removeReverse(serial!, DEVICE_PORT, undefined, port).catch(() => undefined));
  // Not through `adb.shell`: apollo's allowlist has no server to start.
  await adb.checked(serial!, ['shell', `toybox nc -s 127.0.0.1 -p ${OWN_PORT} -L sh -c '${ANSWER}' >/dev/null 2>&1 </dev/null &`]);
  t.after(() => adb.run(serial, ['shell', `pkill -f 'nc -s 127.0.0.1 -p ${OWN_PORT}'`]).catch(() => undefined));
  const run = await RunNetworkCapture.open({ signalCleanup: null });
  t.after(() => run.dispose());
  const removeLate = (): Promise<unknown> => adb.removeReverse(serial!, LATE_PORT, undefined, port).catch(() => undefined);
  t.after(removeLate);

  // A capture of its own each time, so that one the system relaunched the app under can run once more
  // (packages/devices/src/testing/relaunch.ts): a relaunched app asks again, and the HAR then has both.
  await rerunAfterSystemRelaunch(t, deviceAdb(serial!), SAMPLE, async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'apollo-capture-device-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const session = await run.hook(dir).start(driver!, t.signal);
    const requests = async (): Promise<void> => {
      await adb.checked(serial!, ['reverse', `tcp:${LATE_PORT}`, `tcp:${port}`]);
      for (const url of urls) {
        await driver!.perform({ type: 'kill_app', appId: SAMPLE });
        await driver!.perform({ type: 'deep_link', url: `apollosample://get?url=${encodeURIComponent(url)}` });
        // What the app shows for its request: "GET 200", or why it failed.
        const until = Date.now() + 90_000;
        while (!(await driver!.observe()).hierarchy.some((n) => n.text === 'GET 200')) {
          assert.ok(Date.now() < until, `the app did not show GET 200 within 90 s for ${url}`);
          await new Promise((r) => setTimeout(r, 1_000));
        }
      }
    };
    // A failed request is what the test reports, whatever finishing the capture then says.
    await requests().catch(async (error: unknown) => {
      await session.finish((s) => s).catch(() => undefined);
      // So that the next capture sees this one added again.
      await removeLate();
      throw error;
    });
    const summary = await session.finish((s) => s);
    await removeLate();

    assert.equal(summary.problem, undefined);
    assert.notEqual(summary.proxyReset, false);
    const har = JSON.parse(await readFile(path.join(dir, NETWORK_HAR_FILE), 'utf8')) as { log: { entries: { request: { url: string }; response: { status: number } }[] } };
    for (const url of urls) {
      assert.deepEqual(har.log.entries.filter((e) => e.request.url === url).map((e) => e.response.status), [200], `${url}, as the app asked for it`);
    }
    assert.equal((await adb.shellChecked(serial!, ['settings', 'get', 'global', 'http_proxy'])).trim(), ':0', 'the device proxy is reset');
    const left = (await adb.listForwards(serial!)).filter((f) => [LATE_PORT, OWN_PORT].some((p) => f.remote === `tcp:${p}`));
    assert.deepEqual(left, [], 'the forwards the capture made are removed');
  });
});
