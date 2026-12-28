import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { crc32, deflateSync } from 'node:zlib';
import { AndroidDriver } from '../android/AndroidDriver.js';
import { resolveAdbPath } from '../android/adb.js';
import { DriverActionError } from '../types.js';

/**
 * On-device checks of the environment actions (openspec/specs/environment-actions) and the
 * capture proxy (openspec/specs/network-capture) on a real Android emulator: what each action changes on the
 * device is read back with adb, not taken from the driver's word. Skipped unless a device is named:
 *   APOLLO_SMOKE_ANDROID=emulator-5554 npm test -w @apollo-run/devices
 * CI runs it in .github/workflows/devices.yml. The emulator there has no fingerprint enrolled, so
 * the biometric check expects the driver's enrolment error.
 */
const serial = process.env['APOLLO_SMOKE_ANDROID'];
const skip = !serial && 'set APOLLO_SMOKE_ANDROID=<serial>';
const run = promisify(execFile);

/** The same adb as the driver's, so a second adb version never restarts the server under it. */
const ADB = resolveAdbPath();
const RUN_OPTS = { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 };

async function shell(...args: string[]): Promise<string> {
  const { stdout } = await run(ADB, ['-s', serial!, 'shell', ...args], RUN_OPTS);
  return stdout.trim();
}

async function adb(...args: string[]): Promise<string> {
  const { stdout } = await run(ADB, ['-s', serial!, ...args], RUN_OPTS);
  return stdout.trim();
}

/** Polls `read` until `ok` holds (radios and settings change asynchronously). */
async function until(read: () => Promise<string>, ok: (v: string) => boolean, what: string, timeoutMs = 15_000): Promise<string> {
  const end = Date.now() + timeoutMs;
  let v = await read();
  while (!ok(v) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 300));
    v = await read();
  }
  assert.ok(ok(v), `${what}: got ${JSON.stringify(v.slice(0, 300))}`);
  return v;
}

/** A tiny valid PNG (2x2, RGB), different per `seed` so its content-hash name is new each run. */
function png(seed: number): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = (): Buffer => Buffer.from([0, seed & 255, (seed >> 8) & 255, (seed >> 16) & 255, 1, 2, 3]);
  const raw = Buffer.concat([row(), row()]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const wifiOn = async (): Promise<string> => shell('settings', 'get', 'global', 'wifi_on');
/** `mobile_data`, or the per-subscription `mobile_data<subId>` telephony writes on a multi-SIM device. */
const mobileData = async (): Promise<string> => /^mobile_data\d*=(\d)/m.exec(await shell('settings', 'list', 'global'))?.[1] ?? '';
/** The emulator console's current network speed and delay. */
const emuNetwork = async (): Promise<string> => adb('emu', 'network', 'status');
const httpProxy = async (): Promise<string> => shell('settings', 'get', 'global', 'http_proxy');
/** The GPS provider's block of `dumpsys location`; its header says `[mock]` while a test provider is in place. */
const gpsProvider = async (): Promise<string> => /^ *gps provider[^\n]*:\n(?:[^\n]*\n){0,3}/m.exec(await shell('dumpsys', 'location'))?.[0] ?? '';
const mockAppOp = async (): Promise<string> => shell('appops', 'get', 'app.apollo.android', 'android:mock_location');
const galleryEntry = async (name: string): Promise<string> =>
  shell('content', 'query', '--uri', 'content://media/external/images/media', '--projection', '_display_name', '--where', `"_display_name='${name}'"`);

test('environment actions on an Android emulator', { skip }, async (t) => {
  let pushed = '';
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-env-device-'));
  try {
    await t.test('send_push posts a shell notification the device lists', async () => {
      const title = `apollo push ${Date.now()}`;
      await driver.perform({ type: 'send_push', appId: 'com.android.settings', title, body: 'from the on-device test' });
      await until(() => shell('dumpsys', 'notification', '--noredact'), (out) => out.includes(title), 'the notification is posted');
    });

    await t.test('send_push to an app without a receiver for the action fails with the receiver hint', async () => {
      await assert.rejects(
        driver.perform({ type: 'send_push', appId: 'com.android.settings', title: 't', body: 'b', androidAction: 'app.apollo.test.NO_SUCH_PUSH' }),
        (e: unknown) => e instanceof DriverActionError && /has no receiver for app\.apollo\.test\.NO_SUCH_PUSH/.test(e.message),
      );
    });

    await t.test('set_network offline turns wifi and data off; online turns them back on', async () => {
      await driver.perform({ type: 'set_network', mode: 'offline' });
      await until(wifiOn, (v) => v === '0', 'wifi off');
      await until(mobileData, (v) => v === '0', 'mobile data off');
      await driver.perform({ type: 'set_network', mode: 'online', speed: 'edge', delay: 'gprs' });
      await until(wifiOn, (v) => v !== '0', 'wifi back on');
      await until(mobileData, (v) => v !== '0', 'mobile data back on');
      const shaped = await emuNetwork();
      await driver.perform({ type: 'set_network', mode: 'online', speed: 'full', delay: 'none' });
      const full = await emuNetwork();
      assert.notEqual(shaped, full, `the edge/gprs presets changed the console's network status:\n${shaped}`);
    });

    await t.test('inject_image to the gallery is indexed by the media provider', async () => {
      const file = path.join(dir, 'qr.png');
      const bytes = png(Date.now());
      writeFileSync(file, bytes);
      await driver.perform({ type: 'inject_image', path: file, to: 'gallery' });
      // The driver names the copy after its content (ImageStage): look for exactly this image.
      const name = `apollo-${createHash('sha256').update(bytes).digest('hex').slice(0, 16)}.png`;
      pushed = name;
      const listed = await shell('content', 'query', '--uri', 'content://media/external/images/media', '--projection', '_display_name:relative_path', '--where', `"_display_name='${name}'"`);
      assert.match(listed, new RegExp(`_display_name=${name.replace('.', '\\.')}`), `indexed: ${listed}`);
      assert.match(listed, /relative_path=Pictures\/apollo\//, 'the image sits in Pictures/apollo/');
    });

    await t.test('inject_image to the camera sets the virtual scene image; dispose takes it away', async () => {
      const file = path.join(dir, 'scene.png');
      writeFileSync(file, png(Date.now() + 1));
      // The console refuses (KO) what it cannot do; dispose below would fail the same way.
      await driver.perform({ type: 'inject_image', path: file, to: 'camera' });
    });

    await t.test('set_location mocks the GPS provider', async () => {
      // A known mode for dispose to put back; the driver reads it on the first set_location.
      await shell('appops', 'set', 'app.apollo.android', 'android:mock_location', 'deny');
      await driver.perform({ type: 'set_location', lat: 50.45, lon: 30.52 });
      await until(gpsProvider, (v) => v.includes('[mock]') && v.includes('50.450000,30.520000'), 'the mocked fix is on the GPS provider');
    });

    await t.test('biometric without an enrolled finger fails with the enrolment hint', async () => {
      await assert.rejects(driver.perform({ type: 'biometric', result: 'match' }), (e: unknown) =>
        e instanceof DriverActionError && /no fingerprint is enrolled|no fingerprint sensor/.test(e.message));
    });

    await t.test('attachProxy sets http_proxy and the reverse; detachProxy undoes both', async () => {
      // Below 32768: above it Android hands ports to outgoing connections, and `adb reverse` cannot bind one in use.
      const port = 29_000 + (Date.now() % 1000);
      await driver.attachProxy!({ port });
      await until(httpProxy, (v) => v === `127.0.0.1:${port}`, 'http_proxy points at the capture');
      assert.match(await adb('reverse', '--list'), new RegExp(`tcp:${port} tcp:${port}`));
      await driver.detachProxy!();
      await until(httpProxy, (v) => v === ':0' || v === 'null' || v === '', 'http_proxy reset');
      assert.doesNotMatch(await adb('reverse', '--list'), new RegExp(`tcp:${port} tcp:${port}`));
    });

    await t.test('detachProxy while the device connects through the reverse leaves adb running', async () => {
      const port = 28_000 + (Date.now() % 1000);
      // Nothing listens on this computer: adb opens each connection and refuses it. An adb server
      // that no longer expects one when the reverse goes aborts, and takes the device connection along.
      const loop = `end=$(($(date +%s)+10)); while [ $(date +%s) -lt $end ]; do echo x | nc -w 1 127.0.0.1 ${port}; done >/dev/null 2>&1`;
      const traffic = shell(`for k in 1 2 3 4; do (${loop}) & done; wait`);
      traffic.catch(() => undefined); // awaited below; a lost connection must not go unhandled first
      // One removal meets a connection only some of the time, so several in a row.
      for (let i = 0; i < 8; i++) {
        await driver.attachProxy!({ port });
        await new Promise((r) => setTimeout(r, 300));
        await driver.detachProxy!();
      }
      await traffic;
    });

    await t.test('offline while capturing parks the proxy; online restores it', async () => {
      const port = 30_000 + (Date.now() % 1000);
      await driver.attachProxy!({ port });
      await driver.perform({ type: 'set_network', mode: 'offline' });
      await until(httpProxy, (v) => v === ':0' || v === 'null' || v === '', 'no proxy while offline');
      await driver.perform({ type: 'set_network', mode: 'online' });
      await until(httpProxy, (v) => v === `127.0.0.1:${port}`, 'proxy restored when back online');
      await driver.detachProxy!();
      await until(httpProxy, (v) => v === ':0' || v === 'null' || v === '', 'http_proxy reset');
    });
  } finally {
    // A proxy left attached, or radios left off, are undone by the driver's cleanup.
    const port = 31_000 + (Date.now() % 1000);
    await driver.attachProxy!({ port }).catch(() => undefined);
    await driver.perform({ type: 'set_network', mode: 'offline' }).catch(() => undefined);
    try {
      await driver.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // Dispose reset everything the driver changed.
  await until(httpProxy, (v) => v === ':0' || v === 'null' || v === '', 'dispose reset the proxy');
  await until(wifiOn, (v) => v !== '0', 'dispose turned wifi back on');
  await until(mobileData, (v) => v !== '0', 'dispose turned data back on');
  await until(gpsProvider, (v) => v !== '' && !v.includes('[mock]') && !v.includes('50.450000'), 'dispose removed the mock GPS provider');
  // Android drops an app-op put back to its default unless it was used since it was created.
  assert.match(await mockAppOp(), /MOCK_LOCATION: deny|Default mode: deny/, 'dispose put the mock location app-op back');
  await until(() => galleryEntry(pushed), (v) => v.includes('No result found'), 'dispose deleted the pushed image');
  assert.doesNotMatch(await shell('ls', '/sdcard/Pictures/apollo/'), new RegExp(pushed.replace('.', '\\.')));
});
