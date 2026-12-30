import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { artifactsDir, testTempDir } from './helpers.js';

const module = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href);

/**
 * A driver as the MCP server has one (no `signals`: the shared registry), in a process of its own.
 * Each process it runs is a real one that only SIGKILL ends, and the process exits on a signal
 * before the cleanup has ended them, as the server does on a second signal.
 */
const SERVER = `
import { writeSync } from 'node:fs';
import { AndroidDriver } from ${module('../android/AndroidDriver.js')};
import { Adb } from ${module('../android/adb.js')};
import { defaultSpawner } from ${module('../core/process.js')};
import { ANDROID_HIERARCHY, FakeHost, FakeRpc, testPorts } from ${module('../testing/fakes.js')};

const [driverApk, testApk, tempRoot] = process.argv.slice(1);
const host = new FakeHost();
const rpc = new FakeRpc(ANDROID_HIERARCHY);
rpc.deviceId = 'emulator-5554';
const stubborn = 'process.on("SIGINT", () => {}); process.on("SIGTERM", () => {}); process.stdout.write("up"); setInterval(() => {}, 1000)';
const started = [];
const spawn = (file, args) => {
  host.spawn(file, args);
  const child = defaultSpawner(process.execPath, ['-e', stubborn]);
  started.push(new Promise((resolve) => child.stdout.once('data', resolve)));
  writeSync(1, 'child ' + child.pid + '\\n');
  return child;
};
const driver = new AndroidDriver({
  device: { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel 7', osVersion: '14' },
  rpc, adb: new Adb({ adbPath: 'adb', run: host.run, env: {} }), spawn, ports: testPorts(), tempRoot,
  artifacts: { driverApk, testApk }, readinessTimeoutMs: 5000, readinessPollMs: 10, helperInstall: { allowUnverified: true },
});
await driver.start();
await driver.startRecording(tempRoot + '/screen.mp4');
await driver.startLogCapture(tempRoot + '/device.log');
// Each ignores the signals from here on.
await Promise.all(started);
process.kill(process.pid, 'SIGTERM');
setTimeout(() => process.exit(143), 100);
`;

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

test('a process that exits on a signal leaves nothing its drivers run', { skip: process.platform === 'win32' }, async () => {
  const art = artifactsDir();
  const server = spawnSync(process.execPath, ['--input-type=module', '-e', SERVER, art.driverApk, art.testApk, testTempDir('apollo-tmproot-')], { encoding: 'utf8', timeout: 30_000 });
  const pids = [...server.stdout.matchAll(/^child (\d+)$/gm)].map((m) => Number(m[1]));
  try {
    assert.equal(server.status, 143, server.stderr);
    assert.equal(pids.length, 3, `the instrumentation, the recorder and the log stream: ${server.stdout}`);
    for (let i = 0; i < 100 && pids.some(alive); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(pids.filter(alive), []);
  } finally {
    // The ones this test itself started, if they were left behind.
    for (const pid of pids.filter(alive)) process.kill(pid, 'SIGKILL');
  }
});
