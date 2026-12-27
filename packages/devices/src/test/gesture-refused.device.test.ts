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

test('stress: swipe right after Home', { skip: !(serial && sampleApk), timeout: 900_000 }, async (t) => {
  let refused = 0; let other = 0;
  const b = await start();
  const swipe = { type: 'swipe', from: { x: 160, y: 480 }, to: { x: 160, y: 192 }, durationMs: 600 } as const;
  const n = 400;
  const took: number[] = [];
  try {
    for (let i = 0; i < n; i++) {
      try {
        await b.perform({ type: 'home' });
        const at = Date.now();
        await b.perform(swipe);
        took.push(Date.now() - at);
      } catch (e) {
        if (/refused input event/.test((e as Error).message)) refused++; else { other++; t.diagnostic((e as Error).message); }
      }
    }
  } finally { await b.dispose(); }
  const dropped = (await adb('logcat', '-d')).split('\n').filter((l) => /Dropped event because of pending overdue app switch/.test(l)).length;
  took.sort((x, y) => x - y);
  t.diagnostic(`refused: ${refused} of ${n}, other ${other}; dropped by the app switch rule ${dropped}; median swipe ${took[took.length >> 1]} ms`);
  assert.equal(refused + other, 0);
});
