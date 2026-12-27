import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AndroidDriver } from '../android/AndroidDriver.js';

// TEMPORARY: how often a swipe right after Home is refused.
const serial = process.env['APOLLO_SMOKE_ANDROID'];
const sampleApk = process.env['APOLLO_SAMPLE_APK'];
const run = promisify(execFile);
const adb = async (...args: string[]) => (await run('adb', ['-s', serial!, ...args], { maxBuffer: 256 << 20 })).stdout;
const start = () => new AndroidDriver({ device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' }, helperInstall: {} }).start();

// Home over adb: the driver does not see it, so its next swipe is what every driver did before the fix.
test('stress: swipe right after Home', { skip: !(serial && sampleApk), timeout: 900_000 }, async (t) => {
  const b = await start();
  const swipe = { type: 'swipe', from: { x: 160, y: 480 }, to: { x: 160, y: 192 }, durationMs: 600 } as const;
  const arms = { unguarded: { n: 0, refused: 0, other: 0, took: [] as number[] }, guarded: { n: 0, refused: 0, other: 0, took: [] as number[] } };
  const end = Date.now() + 9 * 60_000;
  try {
    for (let i = 0; Date.now() < end; i++) {
      const arm = arms[i % 2 ? 'guarded' : 'unguarded'];
      arm.n++;
      try {
        if (i % 2) await b.perform({ type: 'home' }); else await adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
        const at = Date.now();
        await b.perform(swipe);
        arm.took.push(Date.now() - at);
      } catch (e) {
        if (/refused input event/.test((e as Error).message)) arm.refused++; else { arm.other++; t.diagnostic((e as Error).message); }
      }
    }
  } finally { await b.dispose(); }
  for (const [name, a] of Object.entries(arms)) {
    a.took.sort((x, y) => x - y);
    t.diagnostic(`${name} refused: ${a.refused} of ${a.n}, other ${a.other}, median swipe ${a.took[a.took.length >> 1]} ms`);
  }
  assert.equal(arms.guarded.refused, 0);
});
