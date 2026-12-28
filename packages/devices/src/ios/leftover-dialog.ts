/**
 * A system dialog left open on an iOS simulator (a permission prompt no one answered) stops the
 * XCTest runner from starting: XCTest puts the runner in the background first, the dialog prevents
 * it, and the runner gives up after 30 s. Only restarting SpringBoard takes the dialog away;
 * terminating the app that asked leaves it on screen. iOS then stores the unanswered permission as
 * denied, so that is put back to "not asked yet" with `simctl privacy reset`.
 */
import { assertAppId } from '../core/quote.js';
import type { Simctl } from './simctl.js';

/**
 * How long XCTest takes to give up on a dialog, and some room for the runner to print it and exit
 * (measured: 30.5 s after its first output). A first attempt cut shorter would not learn the cause.
 */
export const DIALOG_DETECT_MS = 35_000;

const BLOCKED = /Failed to background test runner/i;

/** Whether the runner's output says that something on screen, a system dialog, kept it from starting. */
export function blockedByDialog(lines: readonly string[]): boolean {
  return lines.some((l) => BLOCKED.test(l));
}

/** TCC services an app asks for with a dialog -> `simctl privacy` services. */
const TCC_TO_SIMCTL: Record<string, string> = {
  kTCCServiceAddressBook: 'contacts',
  kTCCServiceCalendar: 'calendar',
  kTCCServiceCamera: 'camera',
  kTCCServiceMediaLibrary: 'media-library',
  kTCCServiceMicrophone: 'microphone',
  kTCCServiceMotion: 'motion',
  kTCCServicePhotos: 'photos',
  kTCCServicePhotosAdd: 'photos-add',
  kTCCServiceReminders: 'reminders',
  kTCCServiceSiri: 'siri',
};

/**
 * Take a leftover dialog off the simulator's screen by restarting SpringBoard. The function it
 * returns puts back the permissions that this turned from "not asked yet" into "denied"; call it
 * once the simulator has settled. `warn` gets what could not be put back.
 */
export async function clearLeftoverDialog(
  simctl: Simctl, udid: string,
  opts: { signal?: AbortSignal; warn?: (message: string) => void } = {},
): Promise<() => Promise<void>> {
  const { signal, warn = (m) => process.emitWarning(m) } = opts;
  const answers = (s?: AbortSignal): Promise<Map<string, string> | null> => simctl.permissionAnswers(udid, s).catch(() => null);
  const before = await answers(signal);
  await simctl.checked(['spawn', udid, 'launchctl', 'stop', 'com.apple.SpringBoard'], { signal, timeoutMs: 15_000 });
  // An unanswered location request is not stored, but locationd goes on waiting for its answer
  // and shows no dialog for the next request until it is restarted.
  await simctl.run(['spawn', udid, 'launchctl', 'stop', 'com.apple.locationd'], { signal, timeoutMs: 15_000 });
  // Without the signal: a cancelled start must not leave the permission denied either.
  return async () => {
    const after = before && await answers();
    if (!after) {
      warn('a system dialog left open on the iOS simulator was closed; if it asked for a permission, iOS may now have it as denied');
      return;
    }
    for (const [key, value] of after) {
      if (value !== '0' || before.has(key)) continue;
      const [service, app] = key.split('|') as [string, string];
      try {
        const name = TCC_TO_SIMCTL[service];
        if (!name) throw new Error('simctl cannot reset it');
        assertAppId(app);
        await simctl.checked(['privacy', udid, 'reset', name, app], { timeoutMs: 15_000 });
      } catch (e) {
        warn(`a permission dialog left open on the iOS simulator was closed, and iOS now has ${service.replace('kTCCService', '')} as denied for ${app}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  };
}
