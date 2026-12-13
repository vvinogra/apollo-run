import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CaptureProcess } from '../core/capture.js';
import { LineRing } from '../core/process.js';
import { FakeHost } from '../testing/fakes.js';
import { makeIos } from './helpers.js';

test('log capture: stop resolves only after the file is fully written (finalrun #177)', async () => {
  const host = new FakeHost();
  const dir = mkdtempSync(join(tmpdir(), 'appolo-logs-'));
  const file = join(dir, 'device.log');
  const cap = new CaptureProcess(host.spawn, 'logcat');
  await cap.start('adb', ['logcat'], { pipeStdoutTo: file, settleMs: 5 });
  const child = host.spawned[0]!;
  for (let i = 0; i < 1000; i++) child.stdout.write(`line ${i}\n`);
  await cap.stop();
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1000);
  assert.equal(lines.at(-1), 'line 999');
  assert.deepEqual(child.signals, ['SIGINT']);
  assert.equal(await cap.stop(), true, 'idempotent');
});

test('a recorder that dies at startup fails start, not stop', async () => {
  const host = new FakeHost();
  const spawn: typeof host.spawn = (f, a) => {
    const c = host.spawn(f, a);
    setTimeout(() => { c.stderr.write('ERROR: Could not find any ADB device\n'); setTimeout(() => c.exit(1), 1); }, 1);
    return c;
  };
  const cap = new CaptureProcess(spawn, 'scrcpy recording');
  await assert.rejects(cap.start('scrcpy', ['--record', 'x.mp4'], { settleMs: 200 }), /exited during startup: ERROR: Could not find any ADB device/);
});

test('output ring is bounded (finalrun #158)', () => {
  const ring = new LineRing(3, 10);
  ring.push('a\nb\nc\nd\n' + 'x'.repeat(100) + '\n');
  assert.deepEqual(ring.recent(), ['c', 'd', 'x'.repeat(10)]);
});

test('iOS recording and log capture use simctl and stop on dispose', async () => {
  const { driver, host } = makeIos();
  await driver.start();
  const dir = mkdtempSync(join(tmpdir(), 'appolo-ioslog-'));
  await driver.startRecording(join(dir, 'v.mp4'));
  await driver.startLogCapture(join(dir, 'sim.log'));
  await assert.rejects(driver.startRecording(join(dir, 'w.mp4')), /already running/);
  await driver.stopRecording();
  const rec = host.spawned.find((c) => c.args.includes('recordVideo'))!;
  assert.deepEqual(rec.signals, ['SIGINT']);
  await driver.dispose();
  assert.ok(host.spawned.every((c) => c.hasExited()));
});

test('a missing recorder tool is reported by name, not as a silent no-op', async () => {
  const { defaultSpawner } = await import('../core/process.js');
  const cap = new CaptureProcess(defaultSpawner, 'scrcpy recording');
  await assert.rejects(cap.start('appolo-no-such-tool-xyz', ['--record', 'x.mp4'], { settleMs: 2_000 }), /exited during startup: .*ENOENT/);
});
