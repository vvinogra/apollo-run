import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AndroidDriver } from '../android/AndroidDriver.js';

// TEMPORARY: replays what the device tests do before the smoke test's swipe, to see why it is refused.
const serial = process.env['APOLLO_SMOKE_ANDROID'];
const sampleApk = process.env['APOLLO_SAMPLE_APK'];
const run = promisify(execFile);
const adb = async (...args: string[]) => (await run('adb', ['-s', serial!, ...args], { maxBuffer: 256 << 20 })).stdout;
const start = () => new AndroidDriver({ device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' }, helperInstall: {} }).start();
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('repro: the first swipe up on a launcher that has just been set up', { skip: !(serial && sampleApk) }, async (t) => {
  const failures: string[] = [];
  const b = await start();
  try {
    for (let i = 0; i < 20; i++) {
      await adb('shell', 'pm', 'clear', 'com.google.android.apps.nexuslauncher');
      await b.perform({ type: 'home' });
      await pause(4_000);
      await b.perform({ type: 'home' });
      await b.perform({ type: 'home' });
      await b.perform({ type: 'back' });
      try {
        await b.perform({ type: 'swipe', from: { x: 160, y: 480 }, to: { x: 160, y: 192 } });
      } catch (e) {
        const log = (await adb('logcat', '-d')).split('\n');
        failures.push(`${i}: ${(e as Error).message}`);
        const from = log.findLastIndex((l) => /gRPC: Processing Back/.test(l)) - 60;
        if (failures.length < 3) console.log(`=== FAILURE ${failures.length} at ${i}\n${log.slice(Math.max(0, from)).map((l) => l.slice(0, 300)).join('\n')}\n=== END`);
      }
    }
  } finally { await b.dispose(); }
  t.diagnostic(`refused: ${JSON.stringify(failures)}`);
  assert.deepEqual(failures, []);
});
