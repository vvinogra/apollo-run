import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deviceAdb, rerunAfterSystemRelaunch, systemRelaunch } from '../testing/relaunch.js';

const APP = 'app.apollo.sample';
/** Lines of an API 34 emulator's event log, `-v epoch`: a font scale change with the app in front. */
const CHANGE = '         1798498026.214   538   557 I configuration_changed: 1073741824';
const RELAUNCH = '         1798498026.714   538   557 I wm_relaunch_resume_activity: [0,131545529,73,app.apollo.sample/.MainActivity,40000000]';
/** What `am start -S` logs instead. */
const START = '         1798498058.617   538  1700 I wm_create_activity: [0,256695380,74,app.apollo.sample/.MainActivity,NULL,NULL,NULL,268435456]';

test('systemRelaunch: a configuration change that relaunched the app since the test started', () => {
  assert.equal(systemRelaunch(`${CHANGE}\n${RELAUNCH}\n`, APP, 1798498000), RELAUNCH.trim());
  assert.equal(systemRelaunch(`${CHANGE}\n${RELAUNCH.replace('_resume', '')}`, APP, 1798498000)?.includes('wm_relaunch_activity'), true);
});

test('systemRelaunch: nothing else counts', () => {
  const none = (events: string, since = 1798498000): void => assert.equal(systemRelaunch(events, APP, since), undefined, events);
  none(`${CHANGE}\n${RELAUNCH}`, 1798498027);
  // The change was before the test.
  none(`${CHANGE}\n${RELAUNCH}`, 1798498026.5);
  // The activity asked for it itself: no configuration change.
  none(RELAUNCH);
  // Another app, and one whose id only starts alike.
  none(`${CHANGE}\n${RELAUNCH.replace('app.apollo.sample/', 'com.android.settings/')}`);
  none(`${CHANGE}\n${RELAUNCH.replace('app.apollo.sample/', 'app.apollo.sample2/')}`);
  // A change that relaunched nothing, then a start of the app.
  none(`${CHANGE}\n${START}`);
});

/** A device whose clock reads 1798498000 and whose event log holds `events`. */
const device = (events: string) => async (...args: string[]): Promise<string> => (args[0] === 'shell' ? '1798498000.5\n' : events);

/** A body that fails its first `failures` runs, and the runs it had. */
function flaky(failures: number): { body: () => Promise<void>; runs: () => number } {
  let runs = 0;
  return {
    body: async () => {
      runs++;
      if (runs <= failures) throw new Error(`run ${runs} failed`);
    },
    runs: () => runs,
  };
}

test('rerunAfterSystemRelaunch: a test the system relaunched the app under runs once more, and says so', async () => {
  const said: string[] = [];
  const t = { diagnostic: (message: string) => void said.push(message) };
  const { body, runs } = flaky(1);
  await rerunAfterSystemRelaunch(t, device(`${CHANGE}\n${RELAUNCH}`), APP, body);
  assert.equal(runs(), 2);
  assert.equal(said.length, 1);
  assert.match(said[0]!, /wm_relaunch_resume_activity.*40000000.*The first run failed: run 1 failed/);
});

test('rerunAfterSystemRelaunch: other failures stand', async () => {
  const t = { diagnostic: () => undefined };
  const relaunched = device(`${CHANGE}\n${RELAUNCH}`);

  const passing = flaky(0);
  await rerunAfterSystemRelaunch(t, relaunched, APP, passing.body);
  assert.equal(passing.runs(), 1);

  const noRelaunch = flaky(1);
  await assert.rejects(rerunAfterSystemRelaunch(t, device(START), APP, noRelaunch.body), /run 1 failed/);
  assert.equal(noRelaunch.runs(), 1);

  const twice = flaky(2);
  await assert.rejects(rerunAfterSystemRelaunch(t, relaunched, APP, twice.body), /run 2 failed/);
  assert.equal(twice.runs(), 2);

  const noLog = flaky(1);
  const unreadable = async (...args: string[]): Promise<string> => {
    if (args[0] === 'shell') return '1798498000.5';
    throw new Error('adb: device offline');
  };
  await assert.rejects(rerunAfterSystemRelaunch(t, unreadable, APP, noLog.body), /run 1 failed/);
  assert.equal(noLog.runs(), 1);
});

test('deviceAdb runs the SDK adb, also with none on PATH', { skip: process.platform === 'win32' && 'the fake adb is a shell script' }, async (t) => {
  const sdk = await mkdtemp(path.join(tmpdir(), 'apollo-sdk-'));
  const names = ['ANDROID_HOME', 'PATH'] as const;
  const saved = names.map((name) => process.env[name]);
  t.after(async () => {
    names.forEach((name, i) => (saved[i] === undefined ? delete process.env[name] : (process.env[name] = saved[i])));
    await rm(sdk, { recursive: true, force: true });
  });
  await mkdir(path.join(sdk, 'platform-tools'));
  await writeFile(path.join(sdk, 'platform-tools', 'adb'), '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
  process.env['ANDROID_HOME'] = sdk;
  process.env['PATH'] = path.join(sdk, 'nothing');
  assert.equal(await deviceAdb('emulator-5554')('shell', 'date'), '-s emulator-5554 shell date\n');
});
