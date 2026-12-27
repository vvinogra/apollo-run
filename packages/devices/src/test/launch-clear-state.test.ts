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

/** A driver whose device shows the dumps in turn, the last one from then on. */
function driverShowing(...dumps: string[]) {
  const host = new FakeHost();
  const clock = new FakeClock();
  const made = makeAndroid({ host, clock });
  let reads = 0;
  const order: string[] = [];
  host.hooks.push((call) => {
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

async function clearAndLaunch(...dumps: string[]) {
  const made = driverShowing(...dumps);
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
  const { order } = await clearAndLaunch(OPEN, EXITING, EXITING, GONE);
  assert.deepEqual(order, ['read', 'stop', 'read', 'read', 'read', 'clear', 'read', 'launch']);
});

test("Android launch_app with clearState waits for another app's screen in the app's task to close", async () => {
  const { order } = await clearAndLaunch(UNDER_SETTINGS, SETTINGS_LEFT, SETTINGS_LEFT, GONE);
  assert.deepEqual(order, ['read', 'stop', 'read', 'clear', 'read', 'read', 'launch']);
});

test('Android launch_app with clearState does not wait when the app was closed', async () => {
  const { order, waitedMs } = await clearAndLaunch(GONE);
  assert.deepEqual(order, ['read', 'stop', 'read', 'clear', 'launch']);
  assert.equal(waitedMs, 0);
});

test('Android launch_app with clearState stops each wait after 10 s, then launches', async () => {
  const { order, waitedMs } = await clearAndLaunch(EXITING);
  assert.equal(waitedMs, 20_000);
  assert.equal(order.at(-1), 'launch');
});

test('Android launch_app without clearState stops the app, and neither clears it nor waits', async () => {
  const { driver, host } = driverShowing(OPEN);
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
