import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';

/**
 * A freshly booted CI emulator can change its configuration well after boot, which relaunches the app
 * in front: what a tap just put on the screen is gone, and a device test fails through no fault of the
 * code under test. The CI job waits before the tests, but how late that change can come is not known,
 * so a test the system relaunched the app under runs once more.
 */

/** Runs adb on the device under test and returns what it prints. */
export type DeviceAdb = (...args: string[]) => Promise<string>;

/**
 * The line of the event log (`logcat -b events -v epoch`) where the system's configuration changed and
 * `appId` was relaunched for it, at or after `since` (device seconds); undefined when it was not.
 * Starting the app again (`launch_app`) is a `wm_create_activity`, and an activity that asks to be
 * relaunched has no configuration change before it: neither counts.
 */
export function systemRelaunch(events: string, appId: string, since: number): string | undefined {
  let changed = false;
  for (const line of events.split('\n')) {
    const event = /^\s*(\d+\.\d+)\s.*?\b(configuration_changed|wm_relaunch(?:_resume)?_activity): (.*)$/.exec(line);
    if (!event || Number(event[1]) < since) continue;
    if (event[2] === 'configuration_changed') changed = true;
    // [user,token,task,package/.Activity,changed configuration bits]
    else if (changed && event[3]!.split(',')[3]?.startsWith(`${appId}/`)) return line.trim();
  }
  return undefined;
}

/**
 * Runs `body`. When it fails and the system relaunched `appId` while it ran, runs it once more, and says
 * so in the test's output: `body` must start the app again itself. For a body that changes no
 * configuration of the device. What relaunches the app every time still fails the second run.
 */
export async function rerunAfterSystemRelaunch(
  t: Pick<TestContext, 'diagnostic'>, adb: DeviceAdb, appId: string, body: () => Promise<void>,
): Promise<void> {
  const since = Number((await adb('shell', 'date', '+%s.%N')).trim());
  assert.ok(Number.isFinite(since), 'the device told its time');
  try {
    await body();
  } catch (error) {
    // A log that cannot be read must not replace what failed.
    const relaunch = await adb('logcat', '-d', '-b', 'events', '-v', 'epoch').then((log) => systemRelaunch(log, appId, since), () => undefined);
    if (!relaunch) throw error;
    t.diagnostic(`the system relaunched ${appId} during this test, which runs once more. Event: ${relaunch}. The first run failed: ${(error as Error).message}`);
    await body();
  }
}
