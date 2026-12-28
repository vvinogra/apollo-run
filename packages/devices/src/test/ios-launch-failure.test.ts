import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchFailure, type LaunchRecovery } from '../ios/launch-failure.js';
import { DriverActionError } from '../types.js';
import { makeIos } from './helpers.js';

const gone = (): Error => Object.assign(new Error('14 UNAVAILABLE: Connection dropped'), { code: 14 });
const late = (): Error => Object.assign(new Error('4 DEADLINE_EXCEEDED: Deadline exceeded after 60.002s'), { code: 4 });
const launch = (appId: string) => ({ type: 'launch_app', appId }) as const;
const runners = (spawned: { args: string[] }[]): number => spawned.filter((c) => c.args.includes('--console')).length;

test('iOS: launching an app that is not installed says so, not that the driver was lost', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  rpc.on('launchApp', () => { throw gone(); });
  await assert.rejects(driver.perform(launch('com.example.missing')), { message: 'launchApp failed: com.example.missing is not installed on this device' });
  assert.equal(runners(host.spawned), 2, 'the runner that ended is replaced');
  // An installed app that took the runner with it keeps the message that says that.
  await assert.rejects(driver.perform(launch('com.example.app')), { message: /driver connection lost during the action/ });
  await driver.dispose();
});

test('iOS: a launch that does not come back stops the app and replaces the runner', async () => {
  const { driver, rpc, host } = makeIos();
  await driver.start();
  rpc.on('launchApp', () => { throw late(); });
  const before = host.calls.length;
  await assert.rejects(driver.perform(launch('com.example.app')), (e: Error) => {
    assert.ok(e instanceof DriverActionError, String(e));
    assert.equal(e.message, 'launchApp failed: com.example.app did not finish launching in time; it was stopped and the driver restarted');
    return true;
  });
  const after = host.calls.slice(before).map((c) => c.args.join(' '));
  const ended = after.findIndex((c) => c.startsWith('simctl terminate') && c.endsWith(' com.example.app'));
  const restarted = after.findIndex((c) => c.startsWith('simctl listapps'));
  assert.ok(ended >= 0 && ended < restarted, `the app is stopped before the new runner is up: ${after.join(' | ')}`);
  assert.equal(runners(host.spawned), 2);
  // The next action goes to the new runner.
  await driver.perform({ type: 'home' });
  await driver.dispose();
});

test('iOS: only a launch that did not come back is explained', async () => {
  const asked: string[] = [];
  const recovery: LaunchRecovery = {
    installedApps: async () => { asked.push('list'); return []; },
    endApp: async () => { asked.push('end'); },
    restartRunner: async () => { throw new Error('no runner came up'); },
  };
  const refused = new DriverActionError('launchApp', 'App failed to reach foreground state: 1');
  assert.equal(await launchFailure(refused, 'com.example.app', recovery, undefined), refused);
  const cancelled = late();
  assert.equal(await launchFailure(cancelled, 'com.example.app', recovery, AbortSignal.abort()), cancelled);
  assert.deepEqual(asked, []);
  // A list that says nothing is not "not installed".
  const lost = new DriverActionError('launchApp', 'driver connection lost during the action', { cause: gone() });
  assert.equal(await launchFailure(lost, 'com.example.app', recovery, undefined), lost);
  const stuck = await launchFailure(late(), 'com.example.app', recovery, undefined);
  assert.match((stuck as Error).message, /did not finish launching in time; the driver could not be restarted: no runner came up/);
});
