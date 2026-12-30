/** Each driver says which actions its device cannot do, so the planner is not offered them. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AndroidDriver, IosDeviceDriver, IosSimulatorDriver, type DeviceInfo } from '../index.js';

const device = (platform: 'android' | 'ios', kind: DeviceInfo['kind'], id: string): DeviceInfo => ({ id, platform, kind, name: id, osVersion: '1' });

test('Android: only fingerprint needs an emulator', () => {
  const emulator = new AndroidDriver({ device: device('android', 'emulator', 'emulator-5554'), helperInstall: {} });
  const phone = new AndroidDriver({ device: device('android', 'physical', 'R58M123ABC'), helperInstall: {} });
  assert.deepEqual(emulator.unsupportedActions, []);
  assert.deepEqual(phone.unsupportedActions, ['biometric']);
});

test('Android over the network (adb connect, wireless debugging): no network switch either', () => {
  for (const [kind, id] of [['emulator', '127.0.0.1:5555'], ['physical', '192.168.1.20:5555'], ['physical', 'adb-R58M123-AbCdEf._adb-tls-connect._tcp']] as const) {
    const driver = new AndroidDriver({ device: device('android', kind, id), helperInstall: {} });
    assert.deepEqual(driver.unsupportedActions, ['set_network', 'biometric'], id);
  }
});

test('iOS: the simulator has no network switch; a real device also has no permissions or Face ID', () => {
  const sim = new IosSimulatorDriver({ device: device('ios', 'simulator', '11111111-2222-3333-4444-555555555555'), helperInstall: {} });
  assert.deepEqual(sim.unsupportedActions, ['set_network']);
  const phone = new IosDeviceDriver({
    device: device('ios', 'physical', '00008101-000A1B2C3D4E001E'),
    artifacts: { xctestrun: '/nonexistent.xctestrun', runnerApp: '/nonexistent.app' },
  });
  assert.deepEqual(phone.unsupportedActions, ['set_network', 'set_permissions', 'biometric']);
});
