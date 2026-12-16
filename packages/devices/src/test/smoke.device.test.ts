import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AndroidDriver } from '../android/AndroidDriver.js';
import { IosSimulatorDriver } from '../ios/IosSimulatorDriver.js';
import type { Driver } from '../types.js';

/**
 * On-device smoke test. Skipped unless a device is named:
 *   APOLLO_SMOKE_ANDROID=emulator-5554 npm test -w @apollo-run/devices
 *   APOLLO_SMOKE_IOS=<simulator udid>  npm test -w @apollo-run/devices
 * Driver artifacts come from APOLLO_ANDROID_DRIVER_APK / APOLLO_ANDROID_TEST_APK
 * / APOLLO_IOS_RUNNER_APP or the default build output paths. Naming a device
 * here is consent to install the driver helpers on it; a dev build without
 * apollo-checksums.json also needs APOLLO_ALLOW_UNVERIFIED_HELPERS=1.
 */
async function smoke(driver: Driver): Promise<void> {
  const obs = await driver.observe();
  assert.ok(obs.screenshot.length > 1000, 'real screenshot');
  assert.ok(obs.hierarchy.length > 0, 'real hierarchy');
  await driver.perform({ type: 'home' });
  // Home (and on Android, Back) on the home screen change nothing on screen, and must still
  // succeed. iOS has no system Back: its driver reports failure without a navigation bar.
  await driver.perform({ type: 'home' });
  if (driver.device.platform === 'android') await driver.perform({ type: 'back' });
  // Swipe up from the lower middle of the home screen (opens the app drawer on Android); every
  // driver must implement it, so the agent can scroll.
  const screen = obs.screen ?? { width: 1080, height: 2400 };
  const x = Math.round(screen.width / 2);
  await driver.perform({ type: 'swipe', from: { x, y: Math.round(screen.height * 0.75) }, to: { x, y: Math.round(screen.height * 0.3) } });
  await driver.perform({ type: 'home' });
  const stable = await driver.waitForStable({ capMs: 5_000 });
  assert.equal(typeof stable.stable, 'boolean');
}

const android = process.env['APOLLO_SMOKE_ANDROID'];
test('smoke: Android emulator', { skip: !android && 'set APOLLO_SMOKE_ANDROID=<serial>' }, async () => {
  const driver = await new AndroidDriver({ device: { id: android!, platform: 'android', kind: 'emulator', name: android!, osVersion: '' }, helperInstall: { consent: true } }).start();
  try { await smoke(driver); } finally { await driver.dispose(); }
});

const ios = process.env['APOLLO_SMOKE_IOS'];
test('smoke: iOS simulator', { skip: !ios && 'set APOLLO_SMOKE_IOS=<udid>' }, async (t) => {
  const started = Date.now();
  const driver = await new IosSimulatorDriver({ device: { id: ios!, platform: 'ios', kind: 'simulator', name: ios!, osVersion: '' }, helperInstall: { consent: true } }).start();
  // CI gives the runner a long readiness budget; print the real start time so a slowdown shows.
  t.diagnostic(`iOS driver started in ${Math.round((Date.now() - started) / 1000)}s`);
  try { await smoke(driver); } finally { await driver.dispose(); }
});
