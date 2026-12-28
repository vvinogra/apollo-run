import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock, FakeHost } from '../testing/fakes.js';
import { makeAndroid } from './helpers.js';

const APP = 'com.example.app';
const DUMP = 'shell dumpsys activity activities';

const hist = (n: number, component: string, task: number, tail = '') =>
  `    * Hist  #${n}: ActivityRecord{e67a3c${n} u0 ${component} t${task}${tail}\n`;
/** `dumpsys activity activities` with the app open, and while its force-stopped activity is still closing. */
const OPEN = hist(0, `${APP}/.MainActivity`, 124, '}');
const EXITING = hist(0, `${APP}/.MainActivity`, 124, ' f} isExiting}');
/** A Settings screen on top of the app, in the app's task, and what the force-stop leaves of that task. */
const UNDER_SETTINGS = hist(1, 'com.android.settings/.Settings', 124, '}') + OPEN;
const SETTINGS_LEFT = hist(0, 'com.android.settings/.Settings', 124, '}');
/** Names a gone activity, and holds another app's, a longer package's and another user's: none is a reason to wait. */
const GONE = `  mLastPausedActivity: ActivityRecord{e67a3c9 u0 ${APP}/.MainActivity t124 f}
    * Hist  #0: ActivityRecord{1111111 u0 com.android.launcher3/.Launcher t7}
    * Hist  #0: ActivityRecord{2222222 u0 ${APP}.other/.MainActivity t9}
    * Hist  #0: ActivityRecord{3333333 u10 ${APP}/.MainActivity t11}
`;

const stopLine = (time: string, reason: string, pkg = APP) =>
  `12-21 11:23:${time}   519   546 I ActivityManager: Force stopping ${pkg} appid=10194 user=-1: ${reason}\n`;
/** The system log before `pm clear`, holding an earlier clear's lines and another package's. */
const OLD_STOPS = `--------- beginning of system\n${stopLine('01.000', 'clear data')}${stopLine('01.100', 'clearApplicationUserData')}`
  + stopLine('02.000', 'clearApplicationUserData', `${APP}.other`);
/** What `pm clear` has logged when it returns, then also the force-stop it queued. */
const CLEARED = OLD_STOPS + stopLine('03.000', 'clear data');
const QUEUED_RAN = CLEARED + stopLine('03.400', 'clearApplicationUserData');

/** A driver whose device shows the dumps in turn, the last one from then on; the logs likewise, null for a failed read. */
function driverShowing(dumps: string[], logs: (string | null)[] = ['']) {
  const host = new FakeHost();
  const clock = new FakeClock();
  const made = makeAndroid({ host, clock });
  let reads = 0;
  let logReads = 0;
  const order: string[] = [];
  host.hooks.push((call) => {
    if (call.args.includes('logcat') && call.args.includes('-d')) {
      order.push('log');
      const log = logs[Math.min(logReads++, logs.length - 1)]!;
      return log === null ? { code: 1, stdout: '', stderr: 'logcat failed' } : { code: 0, stdout: log, stderr: '' };
    }
    const command = call.args.slice(call.args.indexOf('shell')).join(' ');
    if (command === `shell am force-stop ${APP}`) order.push('stop');
    if (command === `shell pm clear ${APP}`) order.push('clear');
    if (command !== DUMP) return undefined;
    order.push('read');
    return { code: 0, stdout: dumps[Math.min(reads++, dumps.length - 1)]!, stderr: '' };
  });
  made.rpc.on('launchApp', () => { order.push('launch'); return { success: true }; });
  return { ...made, clock, order };
}

async function clearAndLaunch(dumps: string[], logs?: (string | null)[]) {
  const made = driverShowing(dumps, logs);
  await made.driver.start();
  try {
    const before = made.clock.now();
    await made.driver.perform({ type: 'launch_app', appId: APP, clearState: true });
    return { order: made.order, waitedMs: made.clock.now() - before };
  } finally {
    await made.driver.dispose();
  }
}

test('Android launch_app with clearState clears only once the app has closed', async () => {
  const { order } = await clearAndLaunch([OPEN, EXITING, EXITING, GONE]);
  assert.deepEqual(order, ['read', 'stop', 'read', 'read', 'read', 'log', 'clear', 'log', 'read', 'launch']);
});

test("Android launch_app with clearState waits for another app's screen in the app's task to close", async () => {
  const { order } = await clearAndLaunch([UNDER_SETTINGS, SETTINGS_LEFT, SETTINGS_LEFT, GONE]);
  assert.deepEqual(order, ['read', 'stop', 'read', 'log', 'clear', 'log', 'read', 'read', 'launch']);
});

test('Android launch_app with clearState does not wait when the app was closed', async () => {
  const { order, waitedMs } = await clearAndLaunch([GONE]);
  assert.deepEqual(order, ['read', 'stop', 'read', 'log', 'clear', 'log', 'launch']);
  assert.equal(waitedMs, 0);
});

test('Android launch_app with clearState stops each wait after 10 s, then launches', async () => {
  const { order, waitedMs } = await clearAndLaunch([EXITING]);
  assert.equal(waitedMs, 20_000);
  assert.equal(order.at(-1), 'launch');
});

test('Android launch_app without clearState stops the app, and neither clears it nor waits', async () => {
  const { driver, host } = driverShowing([OPEN]);
  await driver.start();
  try {
    await driver.perform({ type: 'launch_app', appId: APP });
    assert.ok(!host.adbCommands().includes(DUMP));
    assert.ok(host.adbCommands().includes(`shell am force-stop ${APP}`));
    assert.ok(!host.adbCommands().includes(`shell pm clear ${APP}`));
  } finally {
    await driver.dispose();
  }
});

test('Android launch_app with clearState launches only after the force-stop pm clear queued has run', async () => {
  const { order } = await clearAndLaunch([GONE], [OLD_STOPS, CLEARED, CLEARED, QUEUED_RAN]);
  // The second stop waits for the lock the queued one holds.
  assert.deepEqual(order, ['read', 'stop', 'read', 'log', 'clear', 'log', 'log', 'log', 'stop', 'launch']);
});

test('Android launch_app with clearState does not wait on a log without the line pm clear writes', async () => {
  const { order, waitedMs } = await clearAndLaunch([GONE], [OLD_STOPS]);
  assert.deepEqual(order, ['read', 'stop', 'read', 'log', 'clear', 'log', 'launch']);
  assert.equal(waitedMs, 0);
});

test('Android launch_app with clearState stops waiting for the queued force-stop after 5 s', async () => {
  const { order, waitedMs } = await clearAndLaunch([GONE], [OLD_STOPS, CLEARED]);
  assert.equal(waitedMs, 5_000);
  assert.deepEqual(order.slice(-2), ['log', 'launch']);
});

test('Android launch_app with clearState launches when the device log cannot be read', async () => {
  // Unreadable from the start, then only after the clear.
  for (const [logs, reads] of [[[null], ['log', 'clear']], [[OLD_STOPS, null], ['log', 'clear', 'log']]] as const) {
    const { order, waitedMs } = await clearAndLaunch([GONE], [...logs]);
    assert.deepEqual(order, ['read', 'stop', 'read', ...reads, 'launch']);
    assert.equal(waitedMs, 0);
  }
});
