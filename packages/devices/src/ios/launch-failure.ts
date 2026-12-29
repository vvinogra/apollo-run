// apollo-run: what a `launch_app` that did not come back means on iOS.
import { isDriverGone } from '../core/base-driver.js';
import { DriverActionError } from '../types.js';

const DEADLINE_EXCEEDED = 4;

export interface LaunchRecovery {
  /** What XCTest printed it could not open of this app, if it did. */
  said?(): string | undefined;
  /** Bundle ids installed on the device; empty when that cannot be said for this app. */
  installedApps(): Promise<readonly string[]>;
  /** End the app's processes from the host: the runner is waiting on them. Rejects when it cannot. */
  endApp(): Promise<void>;
  /** Replace a runner that is stuck in the launch. */
  restartRunner(): Promise<void>;
  /** The caller gave up on the launch: end the app and replace the runner, unless it still answers. */
  abandoned(): void;
}

const OPEN_FAILURE = /: Failed to (?:launch|activate) ([A-Za-z0-9._-]+): (.+)$/;

/** What a runner prints of an app XCTest could not open, just before it ends. */
export function xctestOpenFailure(line: string): { appId: string; said: string } | undefined {
  const found = OPEN_FAILURE.exec(line);
  return found ? { appId: found[1]!, said: found[2]!.slice(0, 500) } : undefined;
}

/** The error a failed `launch_app` ends with: `e`, or one that says what happened. */
export async function launchFailure(e: unknown, appId: string, recovery: LaunchRecovery, signal: AbortSignal | undefined): Promise<unknown> {
  if (signal?.aborted) {
    // Given up on, not answered (an answer is a DriverActionError): the launch may still hold the runner.
    if (!(e instanceof DriverActionError)) recovery.abandoned();
    return e;
  }
  // The runner ends rather than wait for ever for an app XCTest cannot open, and takes the reason with it.
  if (e instanceof DriverActionError) {
    if (!isDriverGone(e.cause)) return e;
    const ids = await recovery.installedApps().catch((): readonly string[] => []);
    if (ids.length > 0 && !ids.includes(appId)) return new DriverActionError('launchApp', `${appId} is not installed on this device`, { cause: e });
    const why = recovery.said?.();
    if (why) return new DriverActionError('launchApp', `${appId} could not be launched: ${why} (the driver connection was lost)`, { cause: e });
    if (ids.length > 0) return e;
    // A real device lists none of Apple's own apps, so a missing one cannot be told for sure.
    return appId.startsWith('com.apple.') ? new DriverActionError('launchApp', `${appId} could not be launched; it may not be installed (the driver connection was lost)`, { cause: e }) : e;
  }
  // An app that hangs as it starts keeps XCTest inside the launch: the runner answers nothing until replaced.
  if ((e as { code?: unknown } | null)?.code !== DEADLINE_EXCEEDED) return e;
  // The app first: a new runner could not read a screen held by an app that answers nothing.
  const stopped = await recovery.endApp().then(() => true, () => false);
  const outcome = await recovery.restartRunner().then(
    () => (stopped ? 'it was stopped and the driver restarted' : 'the driver was restarted, but the app could not be stopped'),
    (failed: unknown) => `the driver could not be restarted: ${failed instanceof Error ? failed.message : String(failed)}`,
  );
  return new DriverActionError('launchApp', `${appId} did not finish launching in time; ${outcome}`, { cause: e });
}
