import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock, FakeHost } from '../testing/fakes.js';
import { makeAndroid } from './helpers.js';

const APP = 'com.example.app';
const DUMP = 'shell dumpsys activity activities';

/** What `dumpsys activity activities` shows of the app while a force-stopped activity is still closing. */
const EXITING = `  * Task{c7e2ace #124 type=standard A=10195:${APP} U=0 visible=false sz=1}
    * Hist  #0: ActivityRecord{e67a3c9 u0 ${APP}/.MainActivity t124 f} isExiting}
`;
/** Names a gone activity, and holds another app's and a longer package's: none of them is a reason to wait. */
const GONE = `  mLastPausedActivity: ActivityRecord{e67a3c9 u0 ${APP}/.MainActivity t124 f}
    * Hist  #0: ActivityRecord{1111111 u0 com.android.launcher3/.Launcher t7}
    * Hist  #0: ActivityRecord{2222222 u0 ${APP}.other/.MainActivity t9}
    * Hist  #0: ActivityRecord{3333333 u10 ${APP}/.MainActivity t11}
`;

/** A driver whose device shows the app's activity for the first `exiting` reads of the dump. */
function driverWithClosingApp(exiting: number) {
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
    const stdout = reads++ < exiting ? EXITING : GONE;
    order.push(stdout === EXITING ? 'exiting' : 'gone');
    return { code: 0, stdout, stderr: '' };
  });
  made.rpc.on('launchApp', () => { order.push('launch'); return { success: true }; });
  return { ...made, clock, order };
}

test('Android launch_app with clearState clears only once the app has closed', async () => {
  const { driver, order } = driverWithClosingApp(2);
  await driver.start();
  try {
    await driver.perform({ type: 'launch_app', appId: APP, clearState: true });
    assert.deepEqual(order, ['stop', 'exiting', 'exiting', 'gone', 'clear', 'launch']);
  } finally {
    await driver.dispose();
  }
});

test('Android launch_app with clearState stops waiting after 10 s, then clears and launches', async () => {
  const { driver, clock, order } = driverWithClosingApp(Infinity);
  await driver.start();
  try {
    const before = clock.now();
    await driver.perform({ type: 'launch_app', appId: APP, clearState: true });
    assert.equal(clock.now() - before, 10_000);
    assert.deepEqual(order.slice(-2), ['clear', 'launch']);
  } finally {
    await driver.dispose();
  }
});

test('Android launch_app without clearState does not stop the app or wait', async () => {
  const { driver, host } = driverWithClosingApp(Infinity);
  await driver.start();
  try {
    await driver.perform({ type: 'launch_app', appId: APP });
    assert.ok(!host.adbCommands().includes(DUMP));
    assert.ok(!host.adbCommands().includes(`shell am force-stop ${APP}`));
  } finally {
    await driver.dispose();
  }
});
