import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { AndroidDriver } from '../android/AndroidDriver.js';

// TEMPORARY: measures how often a swipe is refused right after Back, and why.
const serial = process.env['APOLLO_SMOKE_ANDROID'];
const sampleApk = process.env['APOLLO_SAMPLE_APK'];
const run = promisify(execFile);
const adb = async (...args: string[]) => (await run('adb', ['-s', serial!, ...args], { maxBuffer: 64 << 20 })).stdout;

test('repro: swipe right after Back', { skip: !(serial && sampleApk) }, async (t) => {
  await adb('install', '-r', sampleApk!);
  const driver = await new AndroidDriver({ device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' }, helperInstall: {} }).start();
  const failures: string[] = [];
  const swipe = { type: 'swipe', from: { x: 160, y: 480 }, to: { x: 160, y: 192 } } as const;
  const attempt = async (label: string) => {
    const since = (await adb('shell', 'date', '+%m-%d %H:%M:%S.000')).trim();
    return async (action: () => Promise<void>) => {
      try { await action(); } catch (e) {
        failures.push(`${label}: ${(e as Error).message}`);
        const log = await adb('logcat', '-d', '-T', since);
        for (const l of log.split('\n').filter((l) => /InputDispatcher|ApolloAndroid: gRPC|onTransitionReady|Finish|Displayed|CoreBackPreview|InputManager-JNI/i.test(l)).slice(-40)) t.diagnostic(`${label} | ${l.slice(0, 260)}`);
      }
    };
  };
  try {
    const counts: Record<string, number> = {};
    for (let i = 0; i < 25; i++) {
      const go = await attempt(`home ${i}`);
      await go(async () => {
        await driver.perform({ type: 'home' });
        await driver.perform({ type: 'home' });
        await driver.perform({ type: 'back' });
        await driver.perform(swipe);
      });
      await driver.perform({ type: 'home' });
      await new Promise((r) => setTimeout(r, 700));
    }
    counts['home'] = failures.length;
    await driver.perform({ type: 'launch_app', appId: 'app.apollo.sample', clearState: true });
    await new Promise((r) => setTimeout(r, 3_000));
    for (let i = 0; i < 25; i++) {
      const obs = await driver.observe();
      const details = obs.hierarchy.find((n) => n.id === 'details');
      if (!details) { t.diagnostic(`app ${i}: not on main`); await driver.perform({ type: 'launch_app', appId: 'app.apollo.sample' }); await new Promise((r) => setTimeout(r, 2_000)); continue; }
      await driver.perform({ type: 'tap', target: { x: details.bounds.x + details.bounds.width / 2, y: details.bounds.y + details.bounds.height / 2 } });
      await new Promise((r) => setTimeout(r, 1_500));
      const go = await attempt(`app ${i}`);
      await go(async () => {
        await driver.perform({ type: 'back' });
        await driver.perform(swipe);
      });
      await new Promise((r) => setTimeout(r, 700));
    }
    counts['app'] = failures.length - counts['home']!;
    t.diagnostic(`refused: ${JSON.stringify(counts)} of 25 each`);
    assert.deepEqual(failures, []);
  } finally {
    await driver.dispose({ reset: true });
  }
});
