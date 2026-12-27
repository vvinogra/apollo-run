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

test('repro: the smoke test right after the sample app', { skip: !(serial && sampleApk) }, async (t) => {
  await adb('install', '-r', sampleApk!);
  for (const tag of ['InputDispatcher', 'InputDispatcherTouchState', 'InputDispatcherFocus', 'InputDispatcherInjection']) await adb('shell', 'setprop', `log.tag.${tag}`, 'DEBUG');
  const failures: string[] = [];
  const windows = async () => (await adb('shell', 'dumpsys', 'window', 'windows')).split('\n').filter((l) => /^ {2}Window #/.test(l)).map((l) => l.trim().slice(0, 110)).join('\n');
  for (let i = 0; i < 24; i++) {
    const reset = i % 2 === 0; // even: the sample app is stopped first; odd: it is left open, as before PR 145's change
    const a = await start();
    try {
      await a.perform({ type: 'launch_app', appId: 'app.apollo.sample', clearState: true });
      await pause(2_000);
      const d = (await a.observe()).hierarchy.find((n) => n.id === 'details');
      if (d) await a.perform({ type: 'tap', target: { x: d.bounds.x + d.bounds.width / 2, y: d.bounds.y + d.bounds.height / 2 } });
      await pause(1_200);
    } finally { await a.dispose({ reset }); }
    const b = await start();
    try {
      for (let n = 0; n < 6; n++) await b.observe();
      const before = await windows();
      await b.perform({ type: 'home' });
      await b.perform({ type: 'home' });
      await b.perform({ type: 'back' });
      try {
        await b.perform({ type: 'swipe', from: { x: 160, y: 480 }, to: { x: 160, y: 192 } });
      } catch (e) {
        const after = await windows();
        const log = (await adb('logcat', '-d', '-v', 'threadtime')).split('\n');
        failures.push(`${i} (reset ${reset}): ${(e as Error).message}`);
        const from = log.findLastIndex((l) => /gRPC: Processing Home/.test(l)) - 60;
        const to = log.findLastIndex((l) => /gRPC: Swipe failed/.test(l)) + 10;
        console.log(`=== FAILURE ${failures.length} at ${i}\n--- windows before\n${before}\n--- windows after\n${after}\n--- log\n${log.slice(Math.max(0, from), to).map((l) => l.slice(0, 330)).join('\n')}\n=== END`);
      }
      await b.perform({ type: 'home' });
    } finally { await b.dispose(); }
  }
  t.diagnostic(`refused: ${JSON.stringify(failures)}`);
  assert.deepEqual(failures, []);
});
