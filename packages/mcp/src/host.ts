/**
 * Host-agent mode: the host's own model drives a device through `observe_device` and `act_on_device`, with no model
 * configured here (no provider key, no budget). One `HostSessions` per server process, owned by the
 * RunService: a session leases its device from the same pool the runs use, so a run and a host
 * session never hold one device at once. One session at a time; it ends on `release_device`, after
 * HOST_IDLE_TIMEOUT_MS without a call, or at server shutdown.
 *
 * What the agent's live loop does with a planner action, `act_on_device` does with the host's: the action is
 * the planner's schema (`ACTION_VARIANTS`) with targets named by index or point instead of a
 * description, checked by the planner's ActionPolicy (`policyViolation`; the session's app ids, and
 * the user's opt-ins, the user-level config's `allow:`), turned into device actions by `intentToAction`. An index names an
 * element of the session's last observation and is checked against a fresh one first
 * (`validateTarget`, as pro does), so an index from a screen that changed is refused, never tapped.
 *
 * The host agent never picks its own boundary. A session is for one of the workspace envs' apps; a
 * session with no app needs the user's `other-apps` or `leave-app`, one for any other app
 * `other-apps`, and system apps and browsers (SYSTEM_APP_IDS) are never a session's app without
 * `other-apps`, even when an env names them. Before it performs anything, `act_on_device` takes a fresh
 * observation and judges it: once the foreground is outside the session's app only `back` or
 * `launch_app` of that app may follow (the live loop's rule); on a system dialog only tap and back
 * (on a permission prompt only back, without the `set-permissions` opt-in; on iOS, while a
 * SpringBoard alert is shown, nothing without that opt-in and only a tap on the alert with it);
 * no point of the action may lie in the status or navigation bar (`checkSystemBars`); and on
 * Android no touch may land on another app's window (a heads-up notification, an overlay) while
 * the app keeps the focus (`foreignTouchRefusal`; the keyboard excepted). On Android the driver's
 * device commands are locked to the app too. Before each device action after an action's first
 * (input_text with a target: the tap, then the typing) the screen is observed and judged again.
 * What changes between that observation and the device action itself is not seen: nothing makes
 * the two atomic.
 *
 * Host mode types no secrets: a `${secrets.*}` or `${memory.*}` placeholder anywhere in an action
 * is refused before anything is performed (`placeholderRefusal`). The host agent types only what
 * it already knows; secrets are for tests (`run_tests`). The secret values of every env of the
 * workspace are still masked, as defence in depth: added to the server's redactor (8 characters or
 * more) and to the session's own mask (`HostSession.mask`, 3 or more, the env loader's minimum; one
 * under 8 characters only as a whole word, not next to a letter or digit: `secretMask`), which
 * every node's text and every act error and refusal goes through, before any of it is cut (a
 * refusal quotes an element as the list does: `formatNode` with the call's scrub). Package names
 * are not scanned: the foreground app, `leftApp`, `systemDialog`, and the names a message quotes
 * (`scrubMessage`). An observation in which any node's text was masked, listed or not, sends no
 * screenshot; whether one was is decided in one pass over all of them (`masksAny`).
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  ActionIntent,
  formatNode,
  formatObservation,
  IME_PACKAGE,
  intentToAction,
  NORMALIZED_MAX,
  policyViolation,
  screenSize,
  toGrounding,
  untilAborted,
  validateTarget,
  sameElement,
  type ActionIntentType,
  type ActionPolicy,
  type FormattedObservation,
  type StepAction,
  type TargetGrounding,
} from '@apollo-run/agent';
import { DEFAULT_READINESS_TIMEOUT_MS, IOS_LAUNCH_TIMEOUT_MS, SPRINGBOARD, iosSystemAlerts, readinessTimeoutFromEnv, preferNear, usableDevices, isWirelessAdbSerial, type DeviceFilter, type DeviceInfo, type Driver, type Observation, type Platform, type Point, type UiNode } from '@apollo-run/devices';
import type { Env } from '@apollo-run/providers';
import { ALLOW_NAMES, withBuildAppIds } from '@apollo-run/runner';
import { createRedactor, REDACTED, secretForms } from '@apollo-run/security';
import { assertRealWithin, compileTestSource, isWithin, listEnvNames, nonTestPaths, TestCase, loadEnvFile, resolveEnv, secretPlaceholder, YamlSource, type Assertion, type LoadedEnv, type Workspace } from '@apollo-run/spec';
import { z } from 'zod';
import { HOST_ACTION_DESCRIPTIONS, HostAction, hostAction, HostActionArg, HostTarget, invalidAction, issueText } from './host-action.js';
import { imageScale, imageSize, imageType } from './image-size.js';
import { evaluateAssertion } from '@apollo-run/assertions';
import { describeTarget, MAX_RECORDED_ACTS, recordIntent, recordLine, stepsOf, testYaml, type RecordedAct } from './host-record.js';
import { ToolError, type ToolErrorCode } from './errors.js';
import { HostNetworkCapture, networkCutNotes, selectRequests, type HostRequest, type NetworkQuery } from './host-network.js';
import { HostLogCapture, maskTokens, selectLogLines, type LogQuery, type LogResult } from './host-logs.js';
import {
  changedElements,
  describeCondition,
  elementChanges,
  elementDetail,
  elementLines,
  findElement,
  listedLine,
  findRequest,
  pollUntil,
  previousElements,
  rememberElements,
  WAIT_CALL_MARGIN_MS,
  WAIT_POLL_MS,
  type ObservationChanges,
  type WaitCondition,
  type WaitHit,
} from './host-wait.js';
import type { HostRecordings } from './host-recording.js';
import { rememberInstall, resolveGivenSymbols, symbolicateCrashes, type FoundSymbols, type SymbolicatedCrash } from './host-symbols.js';
import { IOS_CAPTURE_OPT_IN, planIosCapture, type IosNetworkOptions } from './host-network-ios.js';
import { faultScopeRefusal, faultsOf, faultTlsRefusal, type FaultSummary } from './host-network-fault.js';
import { readAppState, type AppStateRequest, type AppStateResult } from './host-appstate.js';
import { readPerf, type PerfResult } from './host-perf.js';
import { MIN_SECRET_VALUE_LENGTH } from './redaction.js';
import type { InflightCalls, ToolImage } from './registry.js';
import { validateFaultRules, type FaultRule, type RunNetworkCaptureOptions } from '@apollo-run/network';
import type { HostAllow, LoadedRunLimits } from './run-config.js';
import type { McpPool } from './runs.js';

/** The opt-ins that widen what `act_on_device` may do: each name of ALLOW_NAMES with its ActionPolicy field. */
const HOST_POLICY_OPT_INS = Object.entries(ALLOW_NAMES).flatMap(([name, field]) => (field === null ? [] : [[name, field] as const]));

/**
 * How a refusal says what the user must do: opt-ins are theirs alone to give, in the `allow:` list
 * of the user-level config, and a session reads them when it is acquired.
 */
export const optInHint = (name: string): string =>
  `only the user can allow it: \`${name}\` in the allow: list of their user-level apollo config, then release_device and acquire_device again`;

/**
 * The opt-in that would lift `violation` (policyViolation's answer for `intent` under `policy`), or
 * undefined when none does (an app other than the session's is never acted on): the first one
 * whose grant alone changes the answer, so this follows the policy without repeating its rules.
 */
function optInFor(intent: ActionIntent, policy: ActionPolicy, violation: string): string | undefined {
  return HOST_POLICY_OPT_INS.find(([, field]) => policyViolation(intent, { ...policy, [field]: true }) !== violation)?.[0];
}

/** A session ends after this long without an observe_device or act_on_device call (10 min). */
export const HOST_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
/** Longest acquire_device waits for a device; a driver's start gets as long where hostStartTimeoutMs adds nothing. */
export const HOST_ACQUIRE_TIMEOUT_MS = 180_000;
/** How often a slow host call says what it is doing, for a client that asked for progress. */
export const HOST_PROGRESS_MS = 10_000;
/** The longest delay a timer holds; a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/**
 * Longest the driver of the device acquire_device holds may take to start: HOST_ACQUIRE_TIMEOUT_MS,
 * plus what `APOLLO_READINESS_TIMEOUT_MS` raises the driver's readiness budget by, plus, for an iOS
 * simulator, the wait for its runner to launch, which that budget does not count. One launch: a
 * restart that is as slow again does not fit.
 */
function hostStartTimeoutMs(device: Pick<DeviceInfo, 'platform' | 'kind'>, env: Env): number {
  const readiness = readinessTimeoutFromEnv(env);
  const launch = device.platform === 'ios' && device.kind === 'simulator' ? Math.max(IOS_LAUNCH_TIMEOUT_MS, readiness) : 0;
  return Math.min(MAX_TIMER_MS, HOST_ACQUIRE_TIMEOUT_MS + Math.max(0, readiness - DEFAULT_READINESS_TIMEOUT_MS) + launch);
}

/**
 * Progress notifications for a slow call (none when the client asked for none): one at once, one
 * when `doing` changes what it says, and one every `everyMs` until `stop`, so a client that starts
 * its own limit again at each one does not cancel the call. The seconds are the current step's.
 */
export function progressTicker(send: HostCallContext['progress'], everyMs: number, first: string): { doing(what: string): void; stop(): void } {
  if (!send) return { doing: () => undefined, stop: () => undefined };
  let since = Date.now();
  let what = first;
  let sent = 0;
  const tell = (): void => send({ progress: ++sent, message: `${what} (${Math.round((Date.now() - since) / 1000)} s)` });
  tell();
  const timer = setInterval(tell, everyMs);
  return { doing: (next) => { what = next; since = Date.now(); tell(); }, stop: () => clearInterval(timer) };
}
/** Largest screenshot sent inline (1.5 MiB, as inspect_trace); a bigger one is taken once more at HOST_SMALLER_SCREENSHOT_QUALITY, and not sent when still bigger. */
export const MAX_HOST_SCREENSHOT_BYTES = 1.5 * 1024 * 1024;
/**
 * The JPEG quality a screenshot over MAX_HOST_SCREENSHOT_BYTES is asked for once more (the drivers'
 * default is 80): about half the bytes, and text on it stays readable.
 */
export const HOST_SMALLER_SCREENSHOT_QUALITY = 40;
/**
 * observe's automatic screenshot: an element list with fewer elements than this that carry a text,
 * label or hint in the foreground app's own window (describedElements) is sparse, and the
 * screenshot is sent with it. See autoScreenshot.
 */
export const MIN_DESCRIBED_ELEMENTS = 5;
/** Session ids: `hs-` and 8 hex digits. */
export const HOST_SESSION_ID = /^hs-[0-9a-f]{8}$/;
/** Ended sessions remembered, so a call on one says why it ended. */
export const MAX_ENDED_SESSIONS = 20;
/** App ids a session may name: Android package names and iOS bundle ids. */
export const APP_ID = /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/;
/** Longest one observe_device or act_on_device call may run (60 s); then it is cancelled and the session is free again. */
export const HOST_CALL_TIMEOUT_MS = 60_000;
/** Most actions one `act_on_device` call may take. */
export const MAX_ACT_BATCH = 10;
/** Time added to an `act_on_device` call's limit for each action of a batch after the first. */
const ACT_BATCH_EXTRA_MS = 20_000;
/** Time added to the limit of a call that launches an app: a driver gives a launch 60 s of its own, then has to recover. */
const ACT_LAUNCH_EXTRA_MS = 60_000;

/** What `act_on_device` returns. `completed` (a batch only): how many of its actions ran through without an error. */
export interface HostActResult {
  action: string;
  performed: string[];
  error: string | null;
  completed?: number;
  /** Where the call's time went: observing before acting, the device actions, and the stable observation after each action. */
  timings: { observeMs: number; performMs: number; settleMs: number };
  observation: HostObservation;
  screenshot: HostScreenshot;
}
/** install_app's time limit: a large build takes a while to push and install. */
export const HOST_INSTALL_TIMEOUT_MS = 300_000;
/**
 * How long a call waits for a device call that an earlier observe or act left running when it was
 * cut short (5 s): the driver may not have returned yet. Still running then, the call is refused.
 */
export const HOST_PENDING_WAIT_MS = 5_000;
/**
 * Top share of the screen height taken as the status bar when the observation does not show it:
 * a drag from there opens the notification shade and quick settings (iOS: Notification and Control
 * Center). An iPhone's status bar is 54-62 of 852 pt (7.3%), Android's 24 dp (5.8% of a landscape
 * phone's 411 dp).
 */
export const STATUS_BAR_BAND = 0.08;
/**
 * Bottom share of the screen height taken as the navigation bar or home indicator when the
 * observation does not show it: a touch or swipe there goes home or to the app switcher.
 */
export const NAV_BAR_BAND = 0.08;
/**
 * Android with gesture navigation: the share of the screen's longer side the bottom gesture area takes. The bar is
 * 24 dp and the mandatory gesture area 32 dp: 3.5% of a 1080x2400 px phone's height at 420 dpi.
 */
const GESTURE_BAR_BAND = 0.04;
/**
 * Android in landscape: share of the width at each side taken as the navigation bar (a phone's
 * 3-button bar moves to the side, 48 dp of 800 dp) when the observation does not show it.
 */
export const SIDE_NAV_BAR_BAND = 0.06;
/** The least a band is, estimated or shown by the observation, in screen units (pixels on Android, points on iOS); at most a quarter of the screen. */
export const MIN_BAR_BAND = 60;
/**
 * Permission prompts. Without the user's `set-permissions` opt-in only `back` (which dismisses the
 * prompt, denying the permission) is performed on them: a tap might grant it.
 */
export const PERMISSION_PACKAGES: readonly string[] = ['com.android.permissioncontroller', 'com.google.android.permissioncontroller'];
/**
 * Packages that may be in the foreground without the session having left its app: permission and
 * install prompts and system dialogs (`android`: app not responding, ...). Only tap and back are
 * performed while one is in front (PERMISSION_PACKAGES and ANDROID_PACKAGE: see there). The live
 * loop has no such list (it treats any other package as outside the app). A keyboard is not a
 * foreground app.
 */
export const HOST_SYSTEM_PACKAGES: readonly string[] = [
  'android',
  ...PERMISSION_PACKAGES,
  'com.android.packageinstaller',
  'com.google.android.packageinstaller',
];
/** What `act_on_device` performs while one of HOST_SYSTEM_PACKAGES is in front (without the user's leave-app opt-in). */
export const SYSTEM_DIALOG_ACTIONS: readonly string[] = ['tap', 'back'];
/**
 * Android keyboards' packages (input methods), whose window may lie over the app's: a touch on one
 * is not a touch on another app (foreignTouchRefusal). Shared with the agent's swipe geometry.
 */
export { IME_PACKAGE };
/**
 * The `android` package shows the app-not-responding and crash dialogs, but also, up to API 33,
 * the share chooser and the app picker (ResolverActivity, ChooserActivity), which send the app's
 * content to another app. While it is in front only `back` is performed, and a tap only on an
 * app-not-responding or crash dialog's button (resource ids `android:id/aerr_*`: close, wait,
 * restart, report, app info, mute), without the user's leave-app opt-in.
 */
export const ANDROID_PACKAGE = 'android';
/** The resource ids (package part removed, as the hierarchy has them) of the app-not-responding and crash dialogs' buttons. */
export const AERR_BUTTON_ID = /^(android:id\/)?aerr_[A-Za-z0-9_]+$/;
/**
 * App ids that are never a session's app without the user's `other-apps` opt-in, even when a
 * workspace env names them (env files come with the workspace, which a pull request can change):
 * Android's system UI, settings, launchers, stores, phone, messages, files and shell, permission
 * and install prompts, Google Play services, browsers, Apple's own apps (`com.apple.*`: Settings,
 * Safari, SpringBoard, ...) and iOS browsers.
 */
export const SYSTEM_APP_IDS: readonly RegExp[] = [
  /^android$/,
  /^com\.android\.(settings|systemui|vending|shell|phone|dialer|contacts|mms|browser|chrome|documentsui|launcher\d*|packageinstaller|permissioncontroller|providers\.[\w.]+)$/,
  /^com\.google\.android\.(gms|gsf|packageinstaller|permissioncontroller|googlequicksearchbox|dialer|documentsui|apps\.messaging|apps\.[\w.]*launcher[\w.]*)$/i,
  /^com\.samsung\.android\.(dialer|messaging)$/,
  /^com\.chrome\.(beta|dev|canary)$/,
  /^org\.mozilla\./,
  /^com\.(sec\.android\.app\.(launcher|sbrowser)|microsoft\.emmx|brave\.browser|opera\.[\w.]+|duckduckgo\.mobile\.android|vivaldi\.browser|UCMobile\.intl)$/,
  /^com\.apple\./,
  /^(com\.microsoft\.msedge|com\.brave\.ios\.browser|com\.duckduckgo\.mobile\.ios|org\.mozilla\.ios\.firefox|com\.google\.chrome\.ios)$/i,
];
/** The refusal of an action that holds a `${secrets.*}` or `${memory.*}` placeholder. */
export const HOST_NO_SECRETS = 'host mode does not type secrets: type a value you already know, or put the step in a test that uses secrets: and run it with run_tests';
/** The same on a server that does not expose run_tests (the tests group is off): it names no tool. */
export const HOST_NO_SECRETS_NO_RUN_TOOL = 'host mode does not type secrets: type a value you already know, or put the step in a test that uses secrets: (`apollo-run run` runs it)';
/** A `${secrets.` or `${memory.` placeholder's start. */
const PLACEHOLDER = /\$\{\s*(secrets|memory)\s*\./i;

/** Whether `id` is a system app or browser (SYSTEM_APP_IDS). */
export function isSystemApp(id: string): boolean {
  return SYSTEM_APP_IDS.some((re) => re.test(id));
}

/**
 * Why `action` is refused for a placeholder, or undefined: any `${secrets.*}` or `${memory.*}` in
 * any string of it, nested ones too (input_text's text, a deep link's url, set_permissions' entries, ...).
 */
export function placeholderRefusal(action: unknown, path = 'action', runTool = true): string | undefined {
  if (typeof action === 'string') {
    const kind = PLACEHOLDER.exec(action)?.[1]?.toLowerCase();
    return kind ? `${path} holds a \${${kind}.*} placeholder: ${runTool ? HOST_NO_SECRETS : HOST_NO_SECRETS_NO_RUN_TOOL}; nothing was performed` : undefined;
  }
  if (Array.isArray(action)) {
    for (const [i, item] of action.entries()) {
      const found = placeholderRefusal(item, `${path}[${i}]`, runTool);
      if (found) return found;
    }
    return undefined;
  }
  if (action && typeof action === 'object') {
    for (const [key, value] of Object.entries(action)) {
      const found = placeholderRefusal(key, `${path} key`, runTool) ?? placeholderRefusal(value, `${path}.${key}`, runTool);
      if (found) return found;
    }
  }
  return undefined;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// The action schema `act_on_device` takes lives in host-action.ts; these names are part of this module's surface.
export { HOST_ACTION_DESCRIPTIONS, HostAction, hostAction, HostActionArg, HostTarget };

/** What observe and act return about a screen. */
export const HostObservation = z.object({
  /** Increases with every observation of the session; indices refer to the latest one. */
  seq: z.number().int(),
  foregroundApp: z.string(),
  screen: z.object({ width: z.number(), height: z.number() }).nullable(),
  /** The agent's compact element list: `[12] Button "Sign in" id="login" @(40,900,1000,120)`. */
  elements: z.string(),
  listed: z.number().int(),
  omitted: z.number().int(),
  /**
   * Set when the foreground is outside the session's app (and the user did not allow leaving it):
   * why, and that only `back` or `launch_app` of the session's app is allowed until it is back.
   */
  leftApp: z.string().nullable(),
  /**
   * The system dialog in front, or null: Android's permission or install prompt or system dialog
   * package (HOST_SYSTEM_PACKAGES) in the foreground, or on iOS `com.apple.springboard` while one of
   * its alerts is shown (the foreground stays the app). `act_on_device` performs only what it allows.
   */
  systemDialog: z.string().nullable(),
});
export type HostObservation = z.input<typeof HostObservation>;

/**
 * Whether the screenshot was sent as an image block, and why or why not (`note`). Null when the
 * call did not ask for one (`includeScreenshot: false`, or left out on act and wait_for_condition).
 */
export const HostScreenshot = z
  .object({
    sent: z.boolean(),
    mimeType: z.string().nullable(),
    /** The size of the image sent, else of the one taken. */
    bytes: z.number().int(),
    /** The sent image's size in pixels, read from its header; null when none was sent or the header could not be read. */
    width: z.number().int().nullable(),
    height: z.number().int().nullable(),
    /**
     * Image pixels times `scale` are `screen` units (the observation's `screen`, what act's points
     * and the element bounds use); null when none was sent, a size is unknown, or the image is not
     * the screen at one scale.
     */
    scale: z.number().nullable(),
    /** The JPEG quality the image was taken at when it was taken again to fit the size limit; else null (the driver's default). */
    quality: z.number().int().nullable(),
    /** Why it was not sent and how to get it, or why observe sent it on its own; null for a screenshot the call asked for. */
    note: z.string().nullable(),
  })
  .nullable();
export type HostScreenshot = z.input<typeof HostScreenshot>;

/** What a tool call gives the session manager. */
export interface HostCallContext {
  signal: AbortSignal;
  /** `ToolContext.progress`: acquire_device and install_app say what they are doing. */
  progress?: ((update: { progress: number; message?: string }) => void) | undefined;
  /** The server's redactor (`ctx.redact`). */
  redact(text: string): string;
  addSecret(value: string): void;
  attachImage(image: ToolImage): void;
  workspace(): Promise<Workspace>;
  /**
   * The tools the server exposes (`ToolContext.toolNames`): a refusal names a tool of another
   * group only when it is among them. Left out: every tool.
   */
  toolNames?: readonly string[];
  /**
   * The call this one runs inside (HostCall.inner): it runs as part of that call, which holds the
   * session, without the busy check or a time limit of its own. Any other call is refused as busy.
   */
  within?: object;
}

export interface HostSessionsDeps {
  /** The RunService's pool, created on first need; throws once it was released at shutdown. */
  pool(): McpPool;
  /** The user's limits and `allow:` opt-ins (RunService.limits). */
  limits(workspace: Workspace | undefined): Promise<LoadedRunLimits>;
  /** Where the env files' secrets are read from. */
  env: Env;
  inflight: InflightCalls;
  log(line: string): void;
  /** Default HOST_IDLE_TIMEOUT_MS. */
  idleMs?: number;
  /** How long acquire_device waits for a device. Default HOST_ACQUIRE_TIMEOUT_MS. */
  acquireTimeoutMs?: number;
  /** How long its driver may then take to start. Default: by the device (HOST_ACQUIRE_TIMEOUT_MS, more for an iOS simulator). */
  startTimeoutMs?: number;
  /** How often acquire_device and install_app say what they are doing. Default HOST_PROGRESS_MS. */
  progressMs?: number;
  /** `driver.waitForStable` settings for every observation (tests shorten them). */
  stable?: { pollMs?: number; capMs?: number };
  /** Default HOST_CALL_TIMEOUT_MS. */
  callTimeoutMs?: number;
  /** Default HOST_PENDING_WAIT_MS. */
  pendingWaitMs?: number;
  /** mitmdump for `captureNetwork` sessions (tests: a fake mitmdump). */
  networkCapture?: RunNetworkCaptureOptions;
  /** iOS capture (host-network-ios.ts): the kept mitmproxy directory, simctl, the LAN address (tests: fakes). */
  iosNetwork?: IosNetworkOptions;
}

export interface SaveAsTestRequest {
  name: string;
  /** Relative to the workspace tests directory. */
  file: string;
  /** Record numbers to keep, in this order (default: all). */
  steps?: readonly number[];
  /** assert: checks appended after the steps, in the test DSL's own shape. */
  assert?: readonly Assertion[];
  tags?: readonly string[];
  overwrite?: boolean;
  dryRun?: boolean;
}

export interface SaveAsTestResult {
  /** Relative to the workspace root. */
  file: string;
  written: boolean;
  yaml: string;
  warnings: string[];
  /** Whether each `assert` holds on the session's latest observation, in order; absent without checks or an observation. */
  assertsHold?: boolean[];
  /** Every recorded step, numbered: what `steps` picks from. */
  recorded: string[];
}

export interface AcquireRequest {
  platform?: Platform;
  deviceId?: string;
  app?: string;
  env?: string;
  /** Capture the device's network traffic for `get_network_requests` (Android, mitmdump). */
  captureNetwork?: boolean;
}

interface LastObservation {
  seq: number;
  obs: Observation;
  /** The listed elements by index: what an `index` target may name. */
  listed: ReadonlyMap<number, UiNode>;
}

/**
 * Why an observation cannot show that an element is absent, or undefined: it may be in the part not
 * read, and a screen with no element is one not drawn yet or a driver hiccup, as `not_visible` has it.
 */
const notAReading = (obs: Observation): string | undefined =>
  obs.hierarchyTruncated ? 'the screen was read only in part' : obs.hierarchy.length === 0 ? 'no element was read from the screen' : undefined;

/** One leased device driven by the host. */
export class HostSession {
  readonly controller = new AbortController();
  last: LastObservation | undefined;
  seq = 0;
  /** Why the foreground is outside the session's app, as the latest observation showed it (see HostObservation.leftApp). */
  leftApp: string | undefined;
  /** The foreground app of the last screenshot a call of this session sent; undefined until one was (autoScreenshot). */
  shownApp: string | undefined;
  /** A call was cut short (cancelled or over its time limit): the device is reset when it is given back. */
  interrupted = false;
  /** The user allowed any app for a session (`other-apps`), not only the envs' apps. */
  otherApps = false;
  /** Android: the app the driver's device commands are locked to, and the deep link schemes the lock admits. */
  locked: { appId: string; schemes: Set<string> } | undefined;
  /** The observe_device or act_on_device call running now; one at a time. */
  busy: Promise<unknown> | undefined;
  /** What `busy` is (`act tap`), for messages. */
  calling: string | undefined;
  /** The token of the call that holds the session now: a call whose context is `within` it runs inside it. */
  holder: object | undefined;
  /**
   * Masks the secret values of every env of the workspace, from 3 characters (the server's redactor
   * masks from 8; under 8 only as a whole word: secretMask): every node's text and every act error
   * and refusal goes through it, after the redactor.
   */
  mask: (text: string) => string = (text) => text;
  /**
   * Package names a message may quote, left as they are by scrubMessage: the session's apps, the
   * system dialogs' packages, and the foreground app and window packages of every observation the
   * session took (`saw`). A short secret must not hide the app the agent is told to go back to.
   */
  readonly packages = new Set<string>([...HOST_SYSTEM_PACKAGES, SPRINGBOARD]);
  /**
   * The latest driver call, until it settles: a call cut short stops waiting for its driver call,
   * which may still run. The next call waits for it (HOST_PENDING_WAIT_MS) or is refused.
   */
  pending: { what: string; settled: Promise<void>; recorderStop?: boolean } | undefined;
  timer: NodeJS.Timeout | undefined;
  /** The device log capture (`get_app_logs`), set once acquire started it. */
  logs: HostLogCapture | undefined;
  /** The network capture (`get_network_requests`), when acquire was asked for it. */
  network: HostNetworkCapture | undefined;
  /** The user allowed network-faults when the session was acquired. */
  faultsAllowed = false;
  /** install_app may install the session's app: an env names it for this platform and it is no system app (other-apps does not widen this). */
  installable = false;
  /** The acts whose device actions all ran, in order (save_as_test); at most MAX_RECORDED_ACTS. */
  readonly recorded: RecordedAct[] = [];
  /** Acts recorded so far, dropped ones included: the next record's `n` is this plus 1. */
  recordedCount = 0;
  /** The session's screen recordings (`record_screen`, host-recording.ts), once one was started; stopped at release. */
  recordings: HostRecordings | undefined;
  /** What install_app last installed (export_bug_report names the build). */
  installed: { appId: string; version: string | null } | undefined;

  constructor(
    readonly id: string,
    /** The pool the driver was leased from; it goes back there. */
    readonly pool: McpPool,
    readonly driver: Driver,
    readonly device: DeviceInfo,
    readonly appIds: readonly string[],
    readonly policy: ActionPolicy,
    /** The env the session's default app came from; its secret values are in the server's redactor. */
    readonly env: LoadedEnv | undefined,
  ) {
    for (const id of appIds) this.packages.add(id);
  }

  /** Remember the package names `obs` shows (`packages`); returns it. */
  saw<T extends Observation>(obs: T): T {
    if (obs.foregroundApp) this.packages.add(obs.foregroundApp);
    for (const n of obs.hierarchy) if (n.package) this.packages.add(n.package);
    return obs;
  }
}

/** Why `act_on_device` did nothing: the call is a tool error. */
/**
 * A refusal of a host tool call: nothing was done. Its code defaults to `not_allowed` for a
 * "refused by policy" message (an opt-in the user did not give) and `refused` otherwise.
 */
export class HostRefusal extends ToolError {
  override readonly name = 'HostRefusal';
  constructor(message: string, code?: ToolErrorCode) {
    super(code ?? (message.startsWith('refused by policy') ? 'not_allowed' : 'refused'), message);
  }
}

/** Host-agent sessions of one server process. See the top of this file. */
export class HostSessions {
  readonly #deps: HostSessionsDeps;
  #session: HostSession | undefined;
  /** Set while an acquire_device call is leasing, so a second one is refused. */
  #acquiring = false;
  #closed = false;
  readonly #ended = new Map<string, string>();
  /** What the user must undo by hand after an ended session (a real iPhone's Wi-Fi proxy), by session id. */
  readonly #reminders = new Map<string, string>();
  /** Sessions whose device is being given back now (#end), by id: close and release_device wait for them. */
  readonly #ending = new Map<string, Promise<void>>();

  constructor(deps: HostSessionsDeps) {
    this.#deps = deps;
  }

  /** How often a slow call tells a client that asked for progress. */
  get progressMs(): number {
    return this.#deps.progressMs ?? HOST_PROGRESS_MS;
  }

  get idleMs(): number {
    return this.#deps.idleMs ?? HOST_IDLE_TIMEOUT_MS;
  }

  /** The active session, if any. */
  get active(): HostSession | undefined {
    return this.#session;
  }

  /**
   * Lease a device for the host and start its driver. Refused while a session is active (one at a
   * time), at shutdown, and when every matching device is leased by a run of this server.
   */
  async acquire(req: AcquireRequest, ctx: HostCallContext): Promise<HostSession> {
    if (this.#closed) throw new HostRefusal('the server is shutting down; no device is leased', 'unavailable');
    if (this.#session) {
      throw new HostRefusal(
        `host session ${this.#session.id} already holds device ${this.#session.device.id}: one session at a time; ` +
          `use it, or call release_device with session "${this.#session.id}" first`,
      'busy');
    }
    if (this.#acquiring) throw new HostRefusal('another acquire_device call is leasing a device; wait for it', 'busy');
    this.#acquiring = true;
    const progress = progressTicker(ctx.progress, this.progressMs, 'waiting for a device');
    try {
      return await this.#acquire(req, ctx, progress.doing);
    } finally {
      progress.stop();
      this.#acquiring = false;
    }
  }

  async #acquire(req: AcquireRequest, ctx: HostCallContext, doing: (what: string) => void): Promise<HostSession> {
    if (req.app !== undefined && !APP_ID.test(req.app)) throw new HostRefusal(`app "${req.app}" is not a package name or bundle id`, 'invalid');
    let workspace: Workspace | undefined;
    try {
      workspace = await ctx.workspace();
    } catch (err) {
      // No project named yet (set_workspace): not the same as a project without a workspace.
      if (err instanceof ToolError) throw err;
      if (req.env !== undefined) throw new Error(`env ${req.env}: no workspace: ${messageOf(err)}`);
    }
    const env = await this.#loadEnv(workspace, req.env);
    const { allow, allowOtherApps, names, allowSource, ignored } = await this.#deps.limits(workspace);
    // Why a user config's allow: (or mcp:) grants nothing here: an untrusted file, or no workspace to judge it by.
    for (const why of ignored) this.#deps.log(`host: ${why}`);
    // Every env file of the workspace: their apps are what a session may be for, and their secret
    // values (all of them, not only the session env's) are masked in every result of the session.
    const envs = await this.#workspaceEnvs(workspace);
    const secrets = secretValues([env, ...envs]);
    // A session with no app would have no boundary (no app to stay in, nothing locked): only the user's opt-in allows one.
    const appless = allowOtherApps || allow.allowLeaveApp;
    // The platforms the session's app is for; undefined when any device may be leased (the user's opt-in).
    let appPlatforms: Platform[] | undefined;
    if (req.app !== undefined) {
      if (!allowOtherApps) {
        if (isSystemApp(req.app)) throw new HostRefusal(systemAppRefusal(req.app), 'not_allowed');
        appPlatforms = appPlatformsOf(envAppIds([env, ...envs]), req.app, req.platform);
      }
    } else if (!appless) {
      appPlatforms = envAppPlatforms(env, req.platform);
    }
    const pool = this.#deps.pool();
    const filter = await this.#pick(pool, req, ctx.signal, appPlatforms);
    // The wait for a device and the start of its driver each have their own limit: a device locked
    // by another process is not waited for as long as a slow driver may take.
    const waitMs = this.#deps.acquireTimeoutMs ?? HOST_ACQUIRE_TIMEOUT_MS;
    const waiting = AbortSignal.timeout(waitMs);
    // Set once the pool holds a device.
    let start: { id: string; limitMs: number; timeout: AbortSignal; signal: AbortSignal } | undefined;
    const startSignal = (device: DeviceInfo): AbortSignal => {
      doing(`starting the driver of ${device.id}`);
      const limitMs = this.#deps.startTimeoutMs ?? hostStartTimeoutMs(device, this.#deps.env);
      const timeout = AbortSignal.timeout(limitMs);
      start = { id: device.id, limitMs, timeout, signal: AbortSignal.any([ctx.signal, timeout]) };
      return start.signal;
    };
    let driver: Driver;
    try {
      driver = await pool.acquire(filter, AbortSignal.any([ctx.signal, waiting]), { startSignal });
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      if (start?.timeout.aborted) throw new Error(`the driver of ${start.id} did not start within ${Math.round(start.limitMs / 1000)} s: ${messageOf(err)}`);
      if (!start && waiting.aborted) throw new Error(`no device was leased within ${Math.round(waitMs / 1000)} s: ${messageOf(err)}`);
      throw err;
    }
    doing(`setting up the session on ${driver.device.id}`);
    // The device is leased: whatever goes wrong from here (the call was cancelled meanwhile, the
    // server is closing, a secret value cannot be added to the redactor), it is given back.
    let logs: HostLogCapture | undefined;
    let network: HostNetworkCapture | undefined;
    try {
      ctx.signal.throwIfAborted();
      if (this.#closed) throw new HostRefusal('the server is shutting down; the device was given back', 'unavailable');
      const device = driver.device;
      if (appPlatforms && !appPlatforms.includes(device.platform)) {
        const what = req.app !== undefined ? `app "${req.app}" is not the ${device.platform} app of any env of this workspace` : `the session's env names no ${device.platform} app`;
        throw new HostRefusal(`${what}, and the leased device ${device.id} is ${device.platform}; the device was given back`);
      }
      const envApp = env?.app[device.platform];
      const appIds = req.app !== undefined ? [req.app] : envApp && APP_ID.test(envApp) ? [envApp] : [];
      if (appIds.length === 0 && !appless) throw new HostRefusal(`${noAppRefusal(env, device.platform)}; the device was given back`, 'not_allowed');
      const system = allowOtherApps ? undefined : appIds.find(isSystemApp);
      if (system !== undefined) throw new HostRefusal(`${systemAppRefusal(system)}; the device was given back`, 'not_allowed');
      // Host mode types no secret; the envs' values only go to the server's redactor (as for a
      // run; 8 characters or more) and to the session's mask (3 or more), so whatever a screen or
      // an error shows of them is masked in every result.
      for (const value of secrets) ctx.addSecret(value);
      const id = `hs-${randomBytes(4).toString('hex')}`;
      const session = new HostSession(id, pool, driver, device, appIds, hostPolicy(appIds, allow), env);
      session.otherApps = allowOtherApps;
      session.installable = appIds[0] !== undefined && !isSystemApp(appIds[0]) && envAppIds([env, ...envs])[device.platform].has(appIds[0]);
      session.mask = secretMask(secrets);
      // A real iPhone sees only the apps it is told about: a store or TestFlight app may be in no list it reads.
      if (appIds.length > 0) await driver.expectApps?.(appIds, start?.signal ?? ctx.signal);
      ctx.signal.throwIfAborted();
      if (this.#closed) throw new HostRefusal('the server is shutting down; the device was given back', 'unavailable');
      // The device log, for `get_app_logs`: a driver that cannot capture it leaves a capture saying why.
      logs = await HostLogCapture.start(driver, ctx.signal);
      session.logs = logs;
      if (logs.unavailable !== undefined) this.#deps.log(`host session ${id}: ${logs.unavailable}`);
      ctx.signal.throwIfAborted();
      if (this.#closed) throw new HostRefusal('the server is shutting down; the device was given back', 'unavailable');
      session.faultsAllowed = names.includes('network-faults');
      if (req.captureNetwork) {
        if (device.platform === 'ios' && !names.includes('ios-network-capture')) throw new HostRefusal(`${IOS_CAPTURE_OPT_IN}; the device was given back`, 'not_allowed');
        try {
          const ios = device.platform === 'ios'
            ? await planIosCapture(device, { bundleId: appIds[0], appFile: env?.appFile?.ios }, this.#deps.iosNetwork ?? {}, ctx.signal)
            : undefined;
          network = await HostNetworkCapture.open(driver, this.#deps.networkCapture ?? {}, ctx.signal, { faults: session.faultsAllowed, ...(ios ? { ios } : {}) });
        } catch (err) {
          ctx.signal.throwIfAborted();
          throw new HostRefusal(`captureNetwork: ${messageOf(err).split('\n')[0]}; the device was given back (acquire without captureNetwork to go on without it)`);
        }
        session.network = network;
        for (const note of network.routeNotes()) this.#deps.log(`host session ${id}: WARNING: ${note}`);
        // The LAN proxy's password: shown once (acquire's networkSetup), masked in every other result.
        const password = network.setup?.proxyPassword;
        if (password) session.mask = secretMask([...secrets, password]);
        if (network.listening.host === '0.0.0.0') {
          this.#deps.log(`host session ${id}: WARNING: mitmdump listens on 0.0.0.0:${network.listening.port ?? '?'} (every network interface of this machine) for a real iPhone's Wi-Fi proxy, with proxy authentication, serving only the first device that authenticates, until release`);
        }
        ctx.signal.throwIfAborted();
        if (this.#closed) throw new HostRefusal('the server is shutting down; the device was given back', 'unavailable');
      }
      if (appIds[0] !== undefined && device.platform === 'android' && driver.setLockedPackage) {
        // adb commands (launch, stop, clear, permissions, deep links) stay inside the app for the lease.
        driver.setLockedPackage(appIds[0]);
        session.locked = { appId: appIds[0], schemes: new Set() };
      }
      this.#session = session;
      this.#arm(session);
      this.#deps.log(`host session ${id} leased ${device.id} (${device.platform}; apps: ${appIds.join(', ') || 'none'}; opt-ins: ${names.length ? `${names.join(', ')} (allow: in ${allowSource})` : 'none'})`);
      return session;
    } catch (err) {
      await network?.close(ctx.redact);
      await logs?.stop(driver);
      await pool.release(driver).catch((releaseErr: unknown) => this.#deps.log(`host: giving back ${driver.device.id} failed: ${messageOf(releaseErr)}`));
      throw err;
    }
  }

  /**
   * Every env file of the workspace, loaded with its secrets (read from the server's environment,
   * as the session env's): their `app:` ids and secret values. One that does not load is logged
   * and left out. A secret of 1 or 2 characters does not keep an env out (it cannot be masked).
   */
  async #workspaceEnvs(workspace: Workspace | undefined): Promise<LoadedEnv[]> {
    if (!workspace) return [];
    let files: { name: string; file: string }[] = [];
    try {
      files = await listEnvNames(workspace);
    } catch (err) {
      this.#deps.log(`host session: env files not listed: ${messageOf(err)}`);
    }
    const envs: LoadedEnv[] = [];
    for (const { name, file } of files) {
      try {
        await assertRealWithin(workspace.envDir, file, 'env file');
        envs.push(this.#withBuildAppIds(await loadEnvFile(file, { name, processEnv: this.#deps.env, cwd: workspace.root, allowShortSecrets: true })));
      } catch (err) {
        this.#deps.log(`host session: env ${name} not read for its app and secrets: ${messageOf(err)}`);
      }
    }
    return envs;
  }

  /** `env` with app ids its builds hold where the env file names a build but no id (withBuildAppIds). */
  #withBuildAppIds(env: LoadedEnv): LoadedEnv {
    const built = withBuildAppIds(env);
    for (const note of built.notes) this.#deps.log(`host session: env ${env.name}: ${note}`);
    return built.env;
  }

  /** The session's env (its app is the default app): the one named, else the workspace's default when there is one. */
  async #loadEnv(workspace: Workspace | undefined, name: string | undefined): Promise<LoadedEnv | undefined> {
    if (!workspace) return undefined;
    try {
      const env = await resolveEnv(workspace, name, { processEnv: this.#deps.env, cwd: workspace.root });
      return env.name === 'none' ? undefined : this.#withBuildAppIds(env);
    } catch (err) {
      // A named env must load; without a name the session simply has no env.
      if (name !== undefined) throw err;
      this.#deps.log(`host session: no env loaded: ${messageOf(err)}`);
      return undefined;
    }
  }

  /**
   * The pool filter for this request: a matching device that no run of this server leases, by id
   * (when one is ready), so the acquire does not queue behind a run. Refused when every matching
   * device the pool would lease or wait for (`usableDevices`: not a shut-down simulator, nor one the
   * pool quarantined after a failed reset) is leased by a run. Devices locked by another process
   * are not visible here: the acquire then waits for them, bounded by its time limit. With
   * `appPlatforms`, only devices of those platforms match (the platforms the session's app is for).
   */
  async #pick(pool: McpPool, req: AcquireRequest, signal: AbortSignal, appPlatforms?: readonly Platform[]): Promise<DeviceFilter> {
    const platform = req.platform ?? (appPlatforms?.length === 1 ? appPlatforms[0] : undefined);
    const filter: DeviceFilter = { ...(platform ? { platform } : {}), ...(req.deviceId ? { id: req.deviceId } : {}) };
    const devices = await untilAborted(pool.list(signal), signal);
    const named = devices.filter((d) => (!req.platform || d.platform === req.platform) && (!req.deviceId || d.id === req.deviceId));
    const matching = named.filter((d) => !appPlatforms || appPlatforms.includes(d.platform));
    if (matching.length === 0) {
      if (named.length > 0 && appPlatforms) {
        const what = req.app !== undefined
          ? `app "${req.app}" is the ${appPlatforms.join(' and ')} app of this workspace's envs`
          : `the session's env names only ${appPlatforms.length === 1 ? `an ${appPlatforms[0]}` : 'an android and an ios'} app (its app:)`;
        throw new HostRefusal(
          `${what}, and ${req.deviceId ? `device ${req.deviceId} is ${named[0]!.platform}` : `no ${appPlatforms.join(' or ')} device is connected`}`,
        'no_device',
      );
      }
      throw new HostRefusal(
        req.deviceId
          ? `device ${req.deviceId} is not connected${req.platform ? ` as an ${req.platform} device` : ''}; list_devices shows the devices`
          : `no ${platform ?? ''}${platform ? ' ' : ''}device is connected; start an emulator or simulator, or plug one in (diagnose_setup says what is missing)`,
        'no_device',
      );
    }
    const leased = new Set(pool.leased?.() ?? []);
    // A device the pool never waits for (shut down, unauthorized) or never leases again (quarantined
    // after its reset failed) is no alternative to a busy one, nor a device to pin. As the pool
    // chooses, one behind an adb server that counts as remote is none while there is a nearer one.
    const usable = new Set(usableDevices(matching, pool));
    const choice = preferNear(matching.filter((d) => leased.has(d.id) || usable.has(d)));
    const busy = choice.filter((d) => leased.has(d.id));
    const free = choice.filter((d) => !leased.has(d.id));
    if (free.length === 0 && busy.length > 0) {
      const away = [...usable].some((d) => !choice.includes(d)) ? ' not behind a remote adb server' : '';
      const every = busy.length === matching.length ? 'every matching device' : `every usable matching device${away}`;
      const which = busy.length === 1 ? `device ${busy[0]!.id} is` : `${every} (${busy.map((d) => d.id).join(', ')}) is`;
      throw new HostRefusal(`${which} in use by a run of this server; wait for the run to end (get_run) or stop it (stop_run), then acquire again`, 'busy');
    }
    const ready = free.find((d) => (d.state ?? 'ready') === 'ready');
    // None ready: the pool waits for a booting one, or says why none can be used.
    return ready ? { ...filter, id: ready.id } : filter;
  }

  /** The session `id`, or a refusal saying it ended and why. */
  get(id: string): HostSession {
    const session = this.#session;
    if (session && session.id === id) return session;
    const ended = this.#ended.get(id);
    if (ended !== undefined) throw new HostRefusal(`host session ${id} has ended (${ended}); call acquire_device for a new one`, 'not_found');
    throw new HostRefusal(`no host session ${id}; call acquire_device first`, 'not_found');
  }

  /**
   * Release the session's device. Resolves once the device is given back; idempotent for a known session.
   * Giving back can take as long as a driver's start (one that died is started again to put the device's
   * settings back), so `progress` is told while it goes on.
   */
  async release(id: string, reason = 'released by release_device', progress?: HostCallContext['progress']): Promise<{ deviceId: string | null; alreadyEnded: string | null; reminder?: string }> {
    const telling = async (given: Promise<unknown> | undefined): Promise<void> => {
      if (!given) return;
      const ticker = progressTicker(progress, this.progressMs, 'giving the device back');
      try {
        await given;
      } finally {
        ticker.stop();
      }
    };
    const session = this.#session;
    if (!session || session.id !== id) {
      const ended = this.#ended.get(id);
      if (ended !== undefined) {
        // Ended a moment ago (idle, shutdown) and still being given back: resolve once it is.
        await telling(this.#ending.get(id));
        const reminder = this.#reminders.get(id);
        return { deviceId: null, alreadyEnded: ended, ...(reminder ? { reminder } : {}) };
      }
      throw new HostRefusal(`no host session ${id}`, 'not_found');
    }
    await telling(this.#end(session, reason));
    const reminder = this.#reminders.get(id);
    return { deviceId: session.device.id, alreadyEnded: null, ...(reminder ? { reminder } : {}) };
  }

  /**
   * Shutdown: end the session (its call in flight is aborted first) and give its device back.
   * Resolves once that is done, and once every session that was already ending (release_device,
   * the idle timer) is given back too, so the pool is never released under a device still being
   * given back (and reset). Tracked in `inflight`; never rejects. Later acquires are refused.
   */
  close(reason: string): Promise<void> {
    this.#closed = true;
    const session = this.#session;
    if (session) void this.#end(session, reason);
    const ending = [...this.#ending.values()];
    if (ending.length === 0) return Promise.resolve();
    return this.#deps.inflight.track(Promise.all(ending).then(() => undefined));
  }

  /**
   * Take an observation. `includeScreenshot` true sends the screenshot, false none, and left out
   * the call decides (autoScreenshot: when the image tells what the element list does not). With
   * `changes`, compared with the session's previous one (elementChanges): unless most of the screen
   * changed, `elements` lists only the added elements and the kept ones whose index changed (their
   * indices valid for act, as always), with the list's header and notes (changedElements).
   */
  observe(
    session: HostSession,
    includeScreenshot: boolean | undefined,
    ctx: HostCallContext,
    changes = false,
  ): Promise<{ observation: HostObservation; screenshot: HostScreenshot; changes?: ObservationChanges }> {
    return this.#call(session, ctx, 'observe_device', async (signal, scrub) => {
      const network = session.network;
      if (network && (await this.#device(session, (sig) => network.check(scrub.text, sig), signal))) {
        this.#deps.log(`host session ${session.id}: mitmdump stopped; ${network.stoppedNote}`);
      }
      const before = previousElements(session);
      const obs = await this.#stable(session, signal);
      const { observation, masked, listed } = this.#record(session, obs, scrub.text);
      const screenshot =
        includeScreenshot === false ? null : await this.#screenshot(session, obs, { masked, listed }, includeScreenshot === true ? 'asked' : 'auto', ctx, signal, scrub);
      if (!changes) return { observation, screenshot };
      const diff = elementChanges(before, elementLines(observation.elements));
      return { observation: diff.full ? observation : { ...observation, elements: changedElements(observation.elements, diff) }, screenshot, changes: diff };
    });
  }

  /**
   * Wait until `condition` holds or `timeoutMs` passed (host-wait.ts), checking it every
   * WAIT_POLL_MS (a request reads the capture's live flows: nothing restarts), then
   * return a fresh observation: the one an element condition matched on, else a stable one. A log
   * condition reads the session app's lines (every app's without an app, which needs the leave-app
   * or other-apps opt-in, as `get_app_logs`), a request one needs a captureNetwork session; both see only
   * what came after the wait began. Every text is compared after the call's scrub, and what
   * matched is returned masked. Not matched at the timeout is a result, not an error.
   */
  waitFor(
    session: HostSession,
    condition: WaitCondition,
    timeoutMs: number,
    includeScreenshot: boolean,
    ctx: HostCallContext,
  ): Promise<{ matched: boolean; condition: string; detail: string | null; elapsedMs: number; observation: HostObservation; screenshot: HostScreenshot }> {
    return this.#call(
      session,
      ctx,
      `wait_for_condition ${condition.kind}`,
      async (signal, scrub) => {
        const check = await this.#waitCheck(session, condition, signal, scrub.text);
        // One reading without an element is not yet gone: a list reloading has one like it.
        const { hit, elapsedMs } = await pollUntil(check, { timeoutMs, pollMs: WAIT_POLL_MS, signal, confirm: condition.kind === 'gone' });
        const obs = hit?.obs ?? (await this.#stable(session, signal));
        const { observation, masked, listed } = this.#record(session, obs, scrub.text);
        // Why a 'gone' missed, when the screen does not show the element and yet cannot say it is gone.
        const unread = !hit && condition.kind === 'gone' && !findElement(obs, condition.text, scrub.text) ? notAReading(obs) : undefined;
        return {
          matched: hit !== undefined,
          condition: describeCondition(condition, scrub.text),
          detail: hit?.detail ?? (unread === undefined ? null : `cannot tell whether it is gone: ${unread}`),
          elapsedMs,
          observation,
          screenshot: includeScreenshot ? await this.#screenshot(session, obs, { masked, listed }, 'asked', ctx, signal, scrub) : null,
        };
      },
      timeoutMs + WAIT_CALL_MARGIN_MS,
    );
  }

  /** wait_for_condition's check of `condition` (refused here when the session cannot see it); `final` is the last one, at the timeout. */
  async #waitCheck(session: HostSession, condition: WaitCondition, signal: AbortSignal, scrub: (text: string) => string): Promise<(final: boolean) => Promise<WaitHit | undefined>> {
    const text = condition.text;
    if (condition.kind === 'element' || condition.kind === 'gone') {
      let seen: string | undefined;
      return async () => {
        const obs = await this.#observeNow(session, signal, scrub);
        if (condition.kind === 'element') {
          // Only an element the list shows: its [index] is one act accepts.
          const { formatted } = hostElements(obs, scrub, session.device.platform);
          const node = findElement(obs, text, scrub, formatted.listed);
          return node ? { detail: listedLine(formatted.text, node.index) ?? elementDetail(node, scrub), obs } : undefined;
        }
        // Gone: no shown element holds it, listed or not; the detail carries no index.
        const node = findElement(obs, text, scrub);
        if (node) seen = elementDetail(node, scrub).replace(/^\[\d+\] /, '');
        return node || notAReading(obs) !== undefined ? undefined : { detail: seen === undefined ? null : `gone: ${seen}`, obs };
      };
    }
    if (condition.kind === 'log') {
      const capture = session.logs;
      if (!capture || capture.unavailable !== undefined) throw new HostRefusal(`no device log to wait on: ${capture?.unavailable ?? 'no device log capture'}`);
      const app = session.appIds[0];
      if (app === undefined && !session.policy.allowLeaveApp && !session.otherApps) {
        throw new HostRefusal('refused by policy: this session has no app, and every app\'s log lines need the leave-app or other-apps opt-in (in the allow: list of the user-level config)');
      }
      // Each check reads only what came after the previous one (the app's processes are learned
      // from every line by capture.learn, so nothing read before is needed again).
      let from = await capture.size();
      const appProcessIds = session.driver.appProcessIds?.bind(session.driver);
      return async () => {
        if (app !== undefined) await capture.learn(app);
        const read = await capture.read(from);
        from = Math.max(from, read.end);
        if (app !== undefined && appProcessIds) {
          const pids = await this.#device(session, (s) => appProcessIds(app, s), signal).catch((err: unknown) => {
            if (signal.aborted) throw err;
            return [] as number[];
          });
          for (const pid of pids) capture.learned.pids.add(pid);
        }
        const filter = app !== undefined ? { appId: app, pids: capture.learned.pids, processes: capture.learned.processes } : undefined;
        const found = selectLogLines(read.lines, { since: 'session', scope: app !== undefined ? 'app' : 'all', match: text, maxLines: Number.MAX_SAFE_INTEGER }, filter, scrub, read.cut);
        return found.lines[0] !== undefined ? { detail: found.lines[0] } : undefined;
      };
    }
    const capture = session.network;
    if (!capture) {
      throw new HostRefusal(
        'network capture is off in this session: release_device, then acquire_device with captureNetwork: true (Android, or iOS with the ' +
          'user\'s ios-network-capture opt-in; needs mitmdump), to wait for a request',
      );
    }
    if (session.device.platform === 'android' && /^\s*(?:[a-z]+\s+)?(?:https|wss):\/\//i.test(text)) {
      throw new HostRefusal(
        'refused: HTTPS is not captured on Android (the app does not trust the capture\'s certificate, so it passes through untouched), ' +
          'so an https:// request can never be seen; wait for an element or a log line instead',
      );
    }
    const stopped = (when: string): HostRefusal =>
      new HostRefusal(
        `network capture stopped ${when}, so no request can be waited for: ${capture.problems.join('; ') || 'no problem was recorded'}; ` +
          'release_device, then acquire_device with captureNetwork: true to capture again',
      );
    const checkCapture = async (): Promise<void> => {
      if (await this.#device(session, (s) => capture.check(scrub, s), signal)) this.#deps.log(`host session ${session.id}: mitmdump stopped; ${capture.stoppedNote}`);
    };
    await checkCapture();
    if (!capture.running) throw stopped('before the wait');
    // Everything captured so far came before the wait.
    const before = new Set(capture.poll(scrub));
    return async () => {
      await checkCapture();
      const found = findRequest(capture.poll(scrub), text, (r) => !before.has(r));
      if (found !== undefined) return { detail: found };
      // Stopped (mitmdump exited): nothing more can come.
      if (!capture.running) throw stopped('during the wait');
      return undefined;
    };
  }

  /**
   * Perform one action. Refused (HostRefusal, nothing performed) when it holds a `${secrets.*}` or
   * `${memory.*}` placeholder (placeholderRefusal: host mode types no secrets), is invalid, the
   * policy refuses it, or an index is not in the last observation; then, judged on a fresh
   * observation taken first: when the foreground is outside the session's app and the action is
   * not `back` or `launch_app` of the app, a system dialog is in front and the action is not one it
   * allows (on the `android` package a tap only on an app-not-responding or crash dialog's button;
   * on an iOS SpringBoard alert nothing without the set-permissions opt-in, a tap on the alert with it), an
   * index is no longer on the screen, a point of the action lies in the system bars, or (Android) a
   * touch lands on another app's window. Before each device action after the first the screen is
   * observed and judged again: refused there, the rest is not performed and `error` says why, as
   * for a device error. Either way a fresh observation follows. Errors and refusals go through the
   * session's mask (they may quote the screen; the package names they quote are kept: scrubMessage),
   * and an element a refusal quotes is masked before it is cut, as in the element list.
   *
   * A batch (up to MAX_ACT_BATCH actions) runs in one call: the placeholder, device and policy checks run on
   * every action first (one refused there refuses the call); each later action is judged on the
   * stable observation after the one before it, with its indices looked up in the observation the
   * agent named them from; a point of a later action runs only when the element it named in that
   * observation is still in place (pointRefusal). A later action refused there, or a device error, stops the batch with
   * `error`; `completed` counts the actions that ran through. Only the last observation is recorded.
   */
  act(
    session: HostSession,
    action: HostAction | readonly HostAction[],
    includeScreenshot: boolean,
    ctx: HostCallContext,
  ): Promise<HostActResult> {
    const batch = Array.isArray(action) ? (action as readonly HostAction[]) : [action as HostAction];
    if (batch.length === 0 || batch.length > MAX_ACT_BATCH) throw new HostRefusal(`actions must hold 1 to ${MAX_ACT_BATCH} actions`, 'invalid');
    const label = batch.map((a) => a.type).join(', ');
    // A batch gets time for each action after the first, on top of one call's limit, and a launch more.
    const extraMs = (batch.length - 1) * ACT_BATCH_EXTRA_MS + (batch.some((a) => a.type === 'launch_app') ? ACT_LAUNCH_EXTRA_MS : 0);
    const longMs = extraMs > 0 ? HOST_CALL_TIMEOUT_MS + extraMs : undefined;
    return this.#call(session, ctx, `act_on_device ${label}`, async (signal, scrub) => {
      // Checked for every action before anything is performed: the whole call is refused.
      const intents = batch.map((a) => {
        const placeholder = placeholderRefusal(a, batch.length > 1 ? `actions[${batch.indexOf(a)}]` : 'action', ctx.toolNames?.includes('run_tests') ?? true);
        if (placeholder !== undefined) throw new HostRefusal(placeholder, 'not_allowed');
        const { intent, targets } = toIntent(a);
        // Before the policy: no opt-in lifts what the device cannot do.
        if ((session.driver.unsupportedActions as readonly string[] | undefined)?.includes(intent.type)) {
          // What an Android device lacks only through its serial: say so.
          const android = session.device.platform === 'android';
          let why = '';
          if (intent.type === 'biometric' && android && session.device.kind === 'emulator') why = ' (fingerprint simulation needs the emulator\'s own emulator-NNNN serial)';
          if (intent.type === 'set_network' && android && isWirelessAdbSerial(session.device.id)) {
            why = ' (it is reached over the network with adb connect or wireless debugging, so turning its network off would disconnect it)';
          }
          throw new HostRefusal(
            `this device cannot do ${intent.type}${batch.length > 1 ? ` (action ${batch.indexOf(a) + 1})` : ''}: ` +
              `${session.device.platform} ${session.device.kind} ${session.device.id}${why}; nothing was performed (see unsupportedActions of acquire_device)`,
          );
        }
        const violation = policyViolation(intent, session.policy);
        if (violation !== undefined) {
          const optIn = optInFor(intent, session.policy, violation);
          throw new HostRefusal(
            `refused by policy${batch.length > 1 ? ` (action ${batch.indexOf(a) + 1}, ${intent.type})` : ''}: ${violation}; nothing was performed. ` +
              (optIn !== undefined
                ? `${intent.type}${intent.type === 'launch_app' ? ' with clearState' : ''} needs the ${optIn} opt-in: ${optInHint(optIn)}`
                : `This session's app is ${session.appIds.join(', ') || 'none'}: to drive another app, release_device and acquire_device with its app id ` +
                  "(an app no workspace env names needs the user's other-apps opt-in)"),
          );
        }
        return { intent, targets };
      });
      // Every index names an element of the observation the agent saw before this call.
      const last = listedIn(session, intents.flatMap((i) => i.targets));
      const timings = { observeMs: 0, performMs: 0, settleMs: 0 };
      const clock = <T>(key: keyof typeof timings, run: () => Promise<T>): Promise<T> => {
        const started = Date.now();
        return run().finally(() => { timings[key] += Date.now() - started; });
      };
      const performed: string[] = [];
      let error: string | null = null;
      let completed = 0;
      // The screen the first action is judged on is observed now (the last observation may be stale);
      // each later one is judged on the stable observation that followed the action before it.
      let actOn = await clock('observeMs', () => this.#observeNow(session, signal, scrub.text));
      let obs: Observation | undefined;
      for (const [n, { intent, targets }] of intents.entries()) {
        // A point of a later action was picked on the screen the agent saw before this call: run
        // only when that spot still shows the same element (the screen may have changed since).
        const moved = n > 0 ? pointRefusal(intent.type, targets, session.last, actOn, scrub.text) : undefined;
        const one = moved !== undefined ? { refusal: moved, performed: [], error: null } : await this.#actOne(session, intent, targets, last, actOn, signal, scrub, clock);
        if (one.refusal !== undefined) {
          // The first action refused: nothing was performed, the call is refused as for a single action.
          if (n === 0) throw new HostRefusal(one.refusal);
          error = scrub.message(`action ${n + 1} (${intent.type}) was not performed: ${one.refusal}`);
          break;
        }
        performed.push(...one.performed);
        obs = await clock('settleMs', () => this.#stable(session, signal));
        if (one.error !== null) {
          error = batch.length > 1 ? scrub.message(`action ${n + 1} (${intent.type}): ${one.error}`) : one.error;
          break;
        }
        completed++;
        actOn = obs;
      }
      obs ??= await clock('settleMs', () => this.#stable(session, signal));
      const { observation, masked, listed } = this.#record(session, obs, scrub.text);
      return {
        action: label, performed, error,
        ...(batch.length > 1 ? { completed } : {}),
        timings,
        observation,
        screenshot: includeScreenshot ? await this.#screenshot(session, obs, { masked, listed }, 'asked', ctx, signal, scrub) : null,
      };
    }, longMs);
  }

  /**
   * One action of `act_on_device`, judged on `actOn`: `refusal` when it may not run there (foreground,
   * grounding, system bars, touches; nothing performed), else what was performed and the device's
   * error, or why a device action after the first was refused on the screen observed again.
   */
  async #actOne(
    session: HostSession,
    intent: ActionIntent,
    targets: readonly HostTarget[],
    last: LastObservation | undefined,
    actOn: Observation,
    signal: AbortSignal,
    scrub: CallScrub,
    clock: <T>(key: 'observeMs' | 'performMs', run: () => Promise<T>) => Promise<T>,
  ): Promise<{ refusal?: string; performed: string[]; error: string | null }> {
    const platform = session.device.platform;
    let steps: StepAction[];
    let groundings: TargetGrounding[];
    try {
      session.leftApp = outsideApp(session, actOn);
      const front = foregroundRefusal(session, intent, actOn);
      if (front !== undefined) throw new HostRefusal(front);
      const bars = session.policy.allowLeaveApp ? undefined : systemBars(actOn, platform);
      groundings = groundTargets(targets, last, actOn, bars, scrub.text);
      try {
        steps = intentToAction(intent, groundings, actOn);
      } catch (err) {
        throw new HostRefusal(messageOf(err));
      }
      checkSystemBars(steps, actOn, session.policy, platform);
      for (const step of steps) {
        const touch = touchRefusal(session, step, actOn, scrub.text);
        if (touch !== undefined) throw new HostRefusal(touch);
      }
    } catch (err) {
      if (err instanceof HostRefusal) return { refusal: err.message, performed: [], error: null };
      throw err;
    }
    const performed: string[] = [];
    let error: string | null = null;
    // `get_app_logs` since the last act reads from here.
    if (session.logs) session.logs.marks.act = await session.logs.size();
    if (session.network) {
      session.network.actMs = Date.now();
      const network = session.network;
      if (await this.#device(session, (sig) => network.check(scrub.text, sig), signal)) this.#deps.log(`host session ${session.id}: mitmdump stopped; ${network.stoppedNote}`);
    }
    for (const [i, step] of steps.entries()) {
      try {
        signal.throwIfAborted();
        let note: string | undefined;
        if (step.type === 'wait') await sleep(step.ms, undefined, { signal });
        else {
          if (i > 0) {
            // A device action before it (the tap that focuses a field) may have brought another
            // app or a system dialog to the front: judged again on the screen as it is now.
            const now = await clock('observeMs', () => this.#observeNow(session, signal, scrub.text));
            const refusal = foregroundRefusal(session, step, now) ?? touchRefusal(session, step, now, scrub.text);
            if (refusal !== undefined) {
              error = scrub.message(`after ${performed.at(-1) ?? 'the observation'} the screen was observed again: ${refusal}`);
              break;
            }
          }
          if (step.type === 'deep_link') admitScheme(session, step.url);
          const result = await clock('performMs', () => this.#device(session, (s) => session.driver.perform(step, s), signal));
          note = result?.note;
        }
        performed.push(note === undefined ? describeAction(step) : `${describeAction(step)} (${note})`);
      } catch (err) {
        if (signal.aborted) throw err;
        // A driver error may echo what it was sent or what the screen shows: masked.
        error = scrub.message(messageOf(err));
        break;
      }
    }
    if (error === null && performed.length > 0) {
      // Kept for save_as_test: each target as the screen the action was judged on showed it.
      const targetsOf = groundings.map((g) =>
        describeTarget(g.kind === 'planner-index' || g.kind === 'element' ? g.node : 'point' in g ? namedAt(g.point, actOn) : undefined, 'point' in g ? g.point : undefined, scrub.text),
      );
      const kept = recordIntent(intent, scrub.text, session.packages);
      session.recorded.push({ n: ++session.recordedCount, intent: kept.intent, targets: targetsOf, maskedFields: kept.maskedFields, sessionApps: session.appIds });
      if (session.recorded.length > MAX_RECORDED_ACTS) session.recorded.shift();
    }
    return { performed, error };
  }

  /**
   * The session's device log (see host-logs.ts): since the session began, the last act_on_device call or
   * the last get_app_logs call; the app's lines unless `scope` is `all`, which needs the leave-app or other-apps
   * opt-in. Every line is masked (the call's scrub, then maskTokens).
   */
  logs(session: HostSession, query: LogQuery, ctx: HostCallContext): Promise<Omit<LogResult, 'crashes'> & { crashes: SymbolicatedCrash[]; capture: string | null; app: string | null }> {
    return this.#call(session, ctx, 'get_app_logs', async (signal, scrub) => {
      const capture = session.logs;
      if (!capture || capture.unavailable !== undefined) {
        return { lines: [], matched: 0, truncated: false, crashes: [], warnings: [], capture: capture?.unavailable ?? 'no device log capture', app: session.appIds[0] ?? null };
      }
      const app = session.appIds[0];
      if (query.scope === 'all' && !session.policy.allowLeaveApp && !session.otherApps) {
        throw new HostRefusal(
          'refused by policy: every app\'s log lines need the leave-app or other-apps opt-in (in the allow: list of the user-level config); ' +
            `scope "app" returns ${app ?? 'the session app'}'s lines`,
        );
      }
      if (query.scope === 'app' && app === undefined) throw new HostRefusal('this session has no app, so there are no app lines: use scope "all"');
      const from = query.since === 'session' ? 0 : query.since === 'last_act' ? capture.marks.act : capture.marks.read;
      const learned = capture.learned;
      // The app's processes may be named before this call's window (a `Start proc` line): learned from every line.
      if (app !== undefined) await capture.learn(app);
      const read = await capture.read(from);
      let pids: number[] = [];
      if (query.scope === 'app' && app !== undefined && session.driver.appProcessIds) {
        const appProcessIds = session.driver.appProcessIds.bind(session.driver);
        pids = await this.#device(session, (s) => appProcessIds(app, s), signal).catch((err: unknown) => {
          if (signal.aborted) throw err;
          return [];
        });
      }
      for (const pid of pids) learned.pids.add(pid);
      const filter = query.scope === 'app' && app !== undefined ? { appId: app, pids: learned.pids, processes: learned.processes } : undefined;
      const result = selectLogLines(read.lines, query, filter, scrub.text, read.cut, read.offsets);
      capture.marks.read = read.end;
      // Crashes mapped back to source with the build's symbols (host-symbols.ts), else with a note.
      const root = await ctx.workspace().then((w) => w.root, () => undefined);
      const crashes = await symbolicateCrashes(session, result.crashes, { signal, scrub: (t) => maskTokens(scrub.text(t)), ...(root !== undefined ? { root } : {}) });
      return { ...result, crashes, capture: null, app: app ?? null };
    });
  }

  /**
   * The session's captured requests (host-network.ts): read from the capture's live flows file, so
   * nothing restarts and the device proxy stays as it is. Off unless acquire had captureNetwork.
   * `https` names the servers whose requests were never recorded (Android), or says that nothing was;
   * `cut` says what the result left out and which parameters get it (networkCutNotes).
   */
  network(
    session: HostSession,
    query: NetworkQuery,
    ctx: HostCallContext,
  ): Promise<{ capture: string | null; requests: HostRequest[]; matched: number; problems: string[]; https: string[]; cut: string[]; faults: FaultSummary[] }> {
    return this.#call(session, ctx, 'get_network_requests', async (signal, scrub) => {
      const capture = session.network;
      if (!capture) {
        return {
          capture: 'off: network capture was not asked for; release_device, then acquire_device with captureNetwork: true (Android; iOS with the ios-network-capture opt-in; needs mitmdump)',
          requests: [],
          matched: 0,
          problems: [],
          https: [],
          cut: [],
          faults: [],
        };
      }
      if (await this.#device(session, (s) => capture.check(scrub.text, s), signal)) this.#deps.log(`host session ${session.id}: mitmdump stopped; ${capture.stoppedNote}`);
      const all = capture.poll(scrub.text);
      // Requests the session logged but no longer keeps: all of them for `session`, the unread ones for `last_read`.
      const firstNumber = capture.logged - all.length;
      const dropped = query.since === 'session' ? firstNumber : query.since === 'last_read' ? Math.max(0, firstNumber - capture.readMark) : 0;
      const { requests, matched } = selectRequests(all, query, capture.actMs, { firstNumber, readMark: capture.readMark });
      capture.readMark = capture.logged;
      return {
        capture: capture.running ? null : 'stopped: see warnings',
        requests,
        matched,
        problems: [...capture.routeNotes(), ...capture.problems],
        https: [...capture.httpsNotes(scrub.text), ...capture.silentNotes()],
        cut: networkCutNotes({ left: matched - requests.length, limit: query.max, dropped }),
        faults: faultsOf(capture.faults, scrub.text),
      };
    });
  }

  /**
   * Replace the captured session's fault rules (host-network-fault.ts); an empty list clears them.
   * Refused without capture, and without the user's network-faults opt-in at acquire; outside an
   * iOS simulator's local capture, a rule whose match has no host is refused (faultScopeRefusal).
   */
  networkFault(session: HostSession, rules: readonly FaultRule[], ctx: HostCallContext): Promise<{ faults: FaultSummary[] }> {
    return this.#call(session, ctx, 'set_network_faults', async (_signal, scrub) => {
      if (!session.faultsAllowed) {
        throw new HostRefusal('refused by policy: set_network_faults needs the user\'s opt-in, network-faults in the allow: list of the user-level config (then release_device and acquire_device again)');
      }
      const capture = session.network;
      if (!capture) throw new HostRefusal('set_network_faults needs a captured session: release_device, then acquire_device with captureNetwork: true');
      if (!capture.faultsLoaded || !capture.running) throw new HostRefusal('the network capture is not running (see the warnings of get_network_requests); release_device and acquire again to set faults');
      try {
        const valid = validateFaultRules(rules);
        const scope = faultScopeRefusal(valid, capture.setup?.mode === 'simulator')
          ?? (session.device.platform === 'android' ? faultTlsRefusal(valid, capture.httpsServers(), capture.poll(scrub.text).map((r) => r.url)) : undefined);
        if (scope) throw new HostRefusal(`refused: ${scope}`);
        return { faults: faultsOf(capture.setFaults(rules), scrub.text) };
      } catch (err) {
        if (err instanceof RangeError) throw new HostRefusal(`invalid fault rules: ${err.message}`, 'invalid');
        throw err;
      }
    });
  }

  /**
   * Install a build of the session's app (`file` inside the workspace root, else the session env's
   * app_file for the device's platform), refused before any device command unless its app id is
   * the session's (Driver.installApp's expectedAppId), then launch it unless `launch` is false.
   * `clearState` needs the clear-state opt-in. Allowed up to HOST_INSTALL_TIMEOUT_MS.
   */
  installApp(
    session: HostSession,
    req: { file?: string; symbols?: string; launch: boolean; clearState: boolean },
    ctx: HostCallContext,
  ): Promise<{ appId: string; version: string | null; file: string; symbols: string | null; launched: boolean; observation: HostObservation }> {
    const progress = progressTicker(ctx.progress, this.progressMs, 'preparing the install');
    return this.#call(
      session,
      ctx,
      'install_app',
      async (signal, scrub) => {
        const app = session.appIds[0];
        if (app === undefined) throw new HostRefusal('this session has no app; install_app installs only the session\'s app');
        if (!session.installable) {
          throw new HostRefusal(`install_app installs only an app a workspace env names for ${session.device.platform} (app:), and not a system app; ${app} is not one`);
        }
        const install = session.driver.installApp?.bind(session.driver);
        if (!install) throw new HostRefusal(`the ${session.device.platform} driver of ${session.device.id} cannot install apps`, 'unavailable');
        if (req.clearState && !req.launch) throw new HostRefusal('clearState applies to the launch: drop it, or launch', 'invalid');
        if (req.clearState && !session.policy.allowClearState) {
          throw new HostRefusal(
            'refused by policy: clearState wipes the app\'s data, which needs the clear-state opt-in (in the allow: list of the user-level config); ' +
              'nothing was installed: leave clearState out to install over the app\'s data',
          );
        }
        // The build's symbols (host-symbols.ts): inside the workspace, checked before anything is installed.
        let symbols: FoundSymbols | undefined;
        if (req.symbols !== undefined) {
          const workspace = await ctx.workspace();
          symbols = await resolveGivenSymbols(workspace.root, req.symbols).catch((err: unknown) => {
            throw new HostRefusal(messageOf(err));
          });
        }
        let file: string;
        let shown: string;
        if (req.file !== undefined) {
          const workspace = await ctx.workspace();
          const resolved = path.resolve(workspace.root, req.file);
          try {
            await assertRealWithin(workspace.root, resolved, `app file "${req.file}"`);
            // The path checked is the one installed: a link swapped in later is not followed.
            file = await realpath(resolved);
            await assertRealWithin(workspace.root, file, `app file "${req.file}"`);
          } catch (err) {
            throw new HostRefusal((err as NodeJS.ErrnoException).code === 'ENOENT' ? `app file "${req.file}" does not exist` : messageOf(err), 'not_found');
          }
          shown = path.relative(workspace.root, resolved);
        } else {
          const envFile = session.env?.appFile?.[session.device.platform];
          if (!envFile) {
            throw new HostRefusal(`no file given and the session env ${session.env ? `"${session.env.name}" ` : ''}has no app_file for ${session.device.platform}; pass file (inside the workspace)`);
          }
          file = envFile;
          // Not the user's full host path: relative to the workspace when inside it, else the env's name for it.
          const root = await ctx.workspace().then((w) => w.root, () => undefined);
          shown = root !== undefined && isWithin(root, envFile) ? path.relative(root, envFile) : `app_file.${session.device.platform} of env ${session.env!.name}`;
        }
        progress.doing(`installing the app on ${session.device.id}`);
        const installed = await this.#device(session, (s) => install(file, { expectedAppId: app, signal: s }), signal).catch((err: unknown) => {
          if (signal.aborted) throw err;
          throw new Error(messageOf(err).split(file).join(shown));
        });
        // Crashes logged from here on are the new build's (host-symbols.ts picks symbols per crash).
        await rememberInstall(session, file, symbols, await session.logs?.size());
        let launched = false;
        if (req.launch) {
          progress.doing('launching the app');
          await this.#device(session, (s) => session.driver.perform({ type: 'launch_app', appId: app, ...(req.clearState ? { clearState: true } : {}) }, s), signal);
          launched = true;
        }
        this.#deps.log(`host session ${session.id}: installed ${installed.appId} from ${scrub.text(shown)}${launched ? ' and launched it' : ''}`);
        progress.doing('reading the screen');
        const obs = await this.#stable(session, signal);
        const { observation } = this.#record(session, obs, scrub.text);
        const version = [installed.version, installed.build && `(${installed.build})`].filter(Boolean).join(' ');
        session.installed = { appId: installed.appId, version: version || null };
        return { appId: installed.appId, version: version || null, file: scrub.text(shown), symbols: symbols ? scrub.text(symbols.shown) : null, launched, observation };
      },
      HOST_INSTALL_TIMEOUT_MS,
    ).finally(progress.stop);
  }

  /** Read the session app's own data, read-only and masked (host-appstate.ts). */
  appState(session: HostSession, req: AppStateRequest, ctx: HostCallContext): Promise<AppStateResult> {
    return this.#call(session, ctx, 'get_app_state', (signal, scrub) => {
      const app = session.appIds[0];
      if (app === undefined) throw new HostRefusal('this session has no app; get_app_state reads the session app\'s data');
      return readAppState(session.driver, session.device.platform, app, req, scrub.text, (run) => this.#device(session, run, signal), signal);
    });
  }

  /** The session app's frame statistics and memory, `reset` first when asked (host-perf.ts). */
  perf(session: HostSession, reset: boolean, ctx: HostCallContext): Promise<PerfResult> {
    return this.#call(session, ctx, 'get_app_performance', (signal) => {
      const app = session.appIds[0];
      if (app === undefined) throw new HostRefusal('this session has no app; get_app_performance measures the session app');
      return readPerf(session.driver, session.device.platform, app, reset, (run) => this.#device(session, run, signal));
    });
  }

  /**
   * The whole view hierarchy of a fresh, stable observation (uiTreeText), every string through the
   * call's scrub. It does not become the session's last observation: act's indices still come
   * from observe. No screenshot.
   */
  uiTree(session: HostSession, maxNodes: number, ctx: HostCallContext): Promise<{ foregroundApp: string; nodes: number; shown: number; tree: string }> {
    return this.#call(session, ctx, 'get_ui_tree', async (signal, scrub) => {
      const obs = await this.#stable(session, signal);
      const { text, shown } = uiTreeText(obs, maxNodes, scrub.text);
      return { foregroundApp: obs.foregroundApp, nodes: obs.hierarchy.length, shown, tree: text };
    });
  }

  /**
   * The session's recorded acts as a YAML test (host-record.ts): `steps` picks records by number
   * (default all). The test is compiled before anything is written; it is written only inside the
   * workspace tests directory (real paths: no symlink out), never over an existing file unless
   * `overwrite`, and not at all with `dryRun`. Texts the agent gives go through the call's scrub.
   */
  async saveAsTest(session: HostSession, req: SaveAsTestRequest, ctx: HostCallContext): Promise<SaveAsTestResult> {
    const scrub = (text: string): string => session.mask(ctx.redact(text));
    const warnings: string[] = [];
    const recorded = session.recorded;
    if (recorded.length === 0) throw new HostRefusal('nothing recorded yet: only act_on_device calls whose device actions all ran are recorded');
    let picked = recorded;
    if (req.steps) {
      const byN = new Map(recorded.map((r) => [r.n, r]));
      const missing = req.steps.filter((n) => !byN.has(n));
      if (missing.length) throw new HostRefusal(`no recorded step ${missing.join(', ')}; the recorded steps are ${recorded[0]!.n}-${recorded.at(-1)!.n} (dryRun lists them)`, 'not_found');
      picked = req.steps.map((n) => byN.get(n)!);
    }
    const { steps, warnings: stepWarnings } = stepsOf(picked);
    warnings.push(...stepWarnings);
    if (steps.length === 0) throw new HostRefusal(`no step can be saved: ${warnings.join('; ')}`);
    // Every string of a check is masked; a check that held a secret says which kind it was.
    const asserts = (req.assert ?? []).map((a) => {
      const kind = Object.keys(a)[0]!;
      const json = JSON.stringify(a);
      const masked = JSON.parse(JSON.stringify(a, (_k, v: unknown) => (typeof v === 'string' ? scrub(v) : v))) as Assertion;
      if (JSON.stringify(masked) !== json) warnings.push(`a ${kind} check held a secret value and shows ${REDACTED}`);
      return masked;
    });
    // Judged as a run judges them, on the masked screen: a check cannot probe for a secret.
    const seen = session.last?.obs;
    const assertsHold = seen && asserts.length ? assertionsHold(asserts, seen, scrub) : undefined;
    const name = scrub(req.name);
    if (name !== req.name) warnings.push(`the name held a secret value and shows ${REDACTED}`);
    const yaml = testYaml({ name, ...(req.tags ? { tags: req.tags } : {}), steps, asserts });
    const recordedLines = recorded.map(recordLine);
    const workspace = await ctx.workspace();
    const rel = req.file.replace(/\\/g, '/');
    if (path.isAbsolute(req.file) || rel.split('/').includes('..') || !/\.ya?ml$/i.test(rel) || rel.includes('#')) {
      throw new HostRefusal(`file "${req.file}" must be a relative .yaml or .yml path inside the tests directory (${path.relative(workspace.root, workspace.testsDir) || '.'}), without .. or #`, 'invalid');
    }
    const file = path.resolve(workspace.testsDir, rel);
    try {
      await assertRealWithin(workspace.testsDir, file, `test file "${req.file}"`);
    } catch (err) {
      throw new HostRefusal(messageOf(err));
    }
    // Only where a test is listed (listTestFiles): not in a dot directory, nor in the config, env, flows or suites (tests: . puts them under the tests dir).
    // Compared case-folded too: on a case-insensitive disk `Flows/x.yaml` is the flows directory.
    const fold = (p: string): string => p.toLowerCase();
    if (
      rel.split('/').some((seg) => seg.startsWith('.') || fold(seg) === 'node_modules') ||
      nonTestPaths(workspace).some((p) => isWithin(p, file) || isWithin(fold(p), fold(file)))
    ) {
      throw new HostRefusal(`file "${req.file}" is not where tests are listed (a dot directory, node_modules, or the config, env, flows or suites); pick a path under the tests directory`);
    }
    // a.yml (or a.YAML) next to a.yaml would be a second test with the same id.
    const stem = (name: string): string => name.replace(/\.ya?ml$/i, '');
    const siblings = await readdir(path.dirname(file)).catch(() => [] as string[]);
    const twin = siblings.find((n) => n !== path.basename(file) && /\.ya?ml$/i.test(n) && stem(n) === stem(path.basename(file)));
    if (twin !== undefined) {
      throw new HostRefusal(`${path.relative(workspace.root, path.join(path.dirname(file), twin))} exists and has the same test id; use that file (overwrite) or another name`);
    }
    // Compiled as the run would compile it (the session env's variables), so a test that would not run is not written.
    try {
      await compileTestSource(YamlSource.parse(yaml, file), { workspace, ...(session.env ? { env: session.env } : {}) });
    } catch (err) {
      throw new HostRefusal(`the recorded test does not compile: ${scrub(messageOf(err))}`);
    }
    const shown = path.relative(workspace.root, file);
    if (req.dryRun) return { file: shown, written: false, yaml, warnings, ...(assertsHold ? { assertsHold } : {}), recorded: recordedLines };
    if (req.overwrite && (await stat(file).then(() => true, () => false))) {
      // Only a test is replaced: not any other YAML file that happens to sit where tests are listed.
      // Its shape only (a test's name and steps): it may use another env's variables.
      try {
        (await YamlSource.read(file)).validate(TestCase);
      } catch {
        throw new HostRefusal(`${shown} exists and is not a test; overwrite replaces only a test: pick another file`);
      }
    }
    await mkdir(path.dirname(file), { recursive: true });
    await assertRealWithin(workspace.testsDir, file, `test file "${req.file}"`).catch((err: unknown) => {
      throw new HostRefusal(messageOf(err));
    });
    try {
      await writeFile(file, yaml, { flag: req.overwrite ? 'w' : 'wx' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new HostRefusal(`${shown} exists; pass overwrite: true to replace it, or another file`);
      throw err;
    }
    this.#deps.log(`host session ${session.id}: saved ${steps.length} recorded steps as ${shown}`);
    return { file: shown, written: true, yaml, warnings, ...(assertsHold ? { assertsHold } : {}), recorded: recordedLines };
  }

  /**
   * One call of `session` (#call: one at a time, time-limited, its errors scrubbed) for the
   * host-<feature>.ts modules: `fn` gets the call's signal and scrub, and `device` to run a driver
   * call as the session tracks them (#device).
   */
  run<T>(session: HostSession, ctx: HostCallContext, what: string, fn: (call: HostCall) => Promise<T>, longMs?: number): Promise<T> {
    return this.#call(
      session,
      ctx,
      what,
      (signal, scrub, token) => fn({ signal, scrub, device: (run) => this.#device(session, run, signal), inner: (c) => ({ ...c, signal, within: token }) }),
      longMs,
    );
  }

  /**
   * Run one observe_device or act_on_device call: one at a time per session, the idle timer paused meanwhile, cut
   * short after `callTimeoutMs` (HOST_CALL_TIMEOUT_MS) so a device that stops answering frees the
   * session. A call cut short marks the session interrupted: its device is reset when given back.
   * The driver call it was waiting for may still run: the next call waits for it first (#settle).
   * `fn` gets the call's scrub (CallScrub: the server's redactor, then the session's mask); an
   * error or refusal it throws goes through its `message` too.
   */
  async #call<T>(
    session: HostSession,
    ctx: HostCallContext,
    what: string,
    fn: (signal: AbortSignal, scrub: CallScrub, token: object) => Promise<T>,
    /** This call's time limit, when longer than callTimeoutMs (install_app). */
    longMs?: number,
  ): Promise<T> {
    if (session.busy && ctx.within !== undefined && ctx.within === session.holder) {
      // Inside the call that holds the session (HostCall.inner): its signal, time limit and busy state.
      const text = (value: string): string => session.mask(ctx.redact(value));
      const scrub: CallScrub = { text, message: (value) => scrubMessage(value, session.packages, text) };
      try {
        return await fn(ctx.signal, scrub, ctx.within);
      } catch (err) {
        throw scrubError(err, scrub.message);
      }
    }
    if (session.busy) throw new HostRefusal(`host session ${session.id} is busy with another call; wait for it`, 'busy');
    const base = this.#deps.callTimeoutMs ?? HOST_CALL_TIMEOUT_MS;
    const limitMs = longMs !== undefined ? Math.max(base, longMs) : base;
    const timeout = AbortSignal.timeout(limitMs);
    const signal = AbortSignal.any([ctx.signal, session.controller.signal, timeout]);
    clearTimeout(session.timer);
    session.calling = what;
    const text = (value: string): string => session.mask(ctx.redact(value));
    const scrub: CallScrub = { text, message: (value) => scrubMessage(value, session.packages, text) };
    const token = {};
    const call = this.#settle(session, signal).then(() => fn(signal, scrub, token));
    session.busy = call;
    session.holder = token;
    try {
      return await call;
    } catch (err) {
      if (signal.aborted) session.interrupted = true;
      if (timeout.aborted && !ctx.signal.aborted && !session.controller.signal.aborted) {
        const limit = limitMs < 1000 ? `${limitMs} ms` : `${Math.round(limitMs / 1000)} s`;
        throw new Error(
          `${what} did not finish within ${limit} and was cancelled (the device or its driver is not answering); ` +
            `the session can be used again (observe_device) once the device answers, or release_device gives the device back and resets it`,
        );
      }
      throw scrubError(err, scrub.message);
    } finally {
      session.busy = undefined;
      session.calling = undefined;
      session.holder = undefined;
      if (this.#session === session) this.#arm(session);
    }
  }

  /**
   * Wait, at most `pendingWaitMs` (HOST_PENDING_WAIT_MS), for a driver call an earlier call left
   * running when it was cut short. Refused when it still runs: the device is still doing it.
   */
  async #settle(session: HostSession, signal: AbortSignal): Promise<void> {
    const pending = session.pending;
    if (!pending) return;
    // A recorder stopping at its length cap: record stop returns that stop, record start is refused as stopping.
    if (pending.recorderStop && session.calling?.startsWith('record_screen ')) return;
    const stop = new AbortController();
    let settled: boolean;
    try {
      settled = await Promise.race([
        pending.settled.then(() => true),
        sleep(this.#deps.pendingWaitMs ?? HOST_PENDING_WAIT_MS, false, { signal: AbortSignal.any([signal, stop.signal]) }),
      ]);
    } finally {
      stop.abort();
    }
    if (!settled && session.pending === pending) {
      throw new HostRefusal(
        `the previous action is still running on the device (${pending.what} was cut short, but its driver call has not returned); ` +
          'nothing was done: try again in a moment, or release_device gives the device back and resets it',
      'busy');
    }
  }

  /** A driver call of the session's call, tracked in `session.pending` until it settles (it may outlive the call). */
  #device<T>(session: HostSession, run: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    let call: Promise<T>;
    try {
      call = run(signal);
    } catch (err) {
      return Promise.reject(err);
    }
    trackPending(session, session.calling ?? 'a call', call);
    return untilAborted(call, signal);
  }

  #arm(session: HostSession): void {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      if (this.#session !== session || session.busy) return;
      const minutes = this.idleMs / 60_000;
      void this.#deps.inflight.track(this.#end(session, `idle for ${minutes >= 1 ? `${Math.round(minutes)} min` : `${this.idleMs} ms`}`));
    }, this.idleMs);
    session.timer.unref();
  }

  /**
   * End `session`: abort its call, wait for it, give the device back. It is reset (the session's
   * apps stopped, the home screen) when a call was cut short (its driver call may still run).
   * Called again while that runs, it returns the same promise (in #ending until it settles).
   */
  #end(session: HostSession, reason: string): Promise<void> {
    if (this.#session === session) this.#session = undefined;
    const running = this.#ending.get(session.id);
    if (running) return running;
    if (this.#ended.has(session.id)) return Promise.resolve();
    this.#ended.set(session.id, reason);
    // A real iPhone's Wi-Fi proxy was set by the user: nothing resets it, and mitmdump stops now.
    // Kept for a release_device after the idle timeout or shutdown, and logged.
    const undo = session.network?.setup?.mode === 'wifi-proxy' ? session.network.setup.undo : undefined;
    if (undo) {
      const reminder = `network capture stopped; ${undo.join('; ')}`;
      this.#reminders.set(session.id, reminder);
      this.#deps.log(`host session ${session.id}: ${reminder}`);
    }
    while (this.#ended.size > MAX_ENDED_SESSIONS) {
      const oldest = this.#ended.keys().next().value!;
      this.#ended.delete(oldest);
      this.#reminders.delete(oldest);
    }
    const done = this.#giveBack(session, reason).finally(() => this.#ending.delete(session.id));
    this.#ending.set(session.id, done);
    return done;
  }

  /** #end's work: never rejects. */
  async #giveBack(session: HostSession, reason: string): Promise<void> {
    clearTimeout(session.timer);
    const interrupted = session.busy !== undefined || session.interrupted || session.pending !== undefined;
    session.controller.abort(new Error(`host session ended: ${reason}`));
    await session.busy?.catch(() => undefined);
    // A recording still running is stopped and kept (host-recording.ts).
    await session.recordings?.stopRunning('release', (line) => this.#deps.log(`host session ${session.id}: ${line}`));
    // A recorder whose stop did not return in time may still run on the device: reset it too.
    const reset = interrupted || session.recordings?.unsettled !== undefined;
    await session.logs?.stop(session.driver);
    await session.network?.close(session.mask);
    try {
      await session.pool.release(session.driver, reset ? { reset: true } : undefined);
      this.#deps.log(`host session ${session.id} released ${session.device.id}${reset ? ' (reset)' : ''}: ${reason}`);
    } catch (err) {
      this.#deps.log(`host session ${session.id}: releasing ${session.device.id} failed: ${messageOf(err)}`);
    }
  }

  #stable(session: HostSession, signal: AbortSignal): Promise<Observation> {
    return this.#device(session, (s) => session.driver.waitForStable({ ...this.#deps.stable, signal: s }), signal).then((obs) => session.saw(obs));
  }

  /**
   * An observation now, without waiting for the screen to settle (act judges the screen on it). With
   * `scrub`, a recording running now is marked when the screen shows a secret value (as #record does).
   */
  #observeNow(session: HostSession, signal: AbortSignal, scrub?: (text: string) => string, quality?: number): Promise<Observation> {
    const atQuality = quality === undefined ? undefined : session.driver.observeAtQuality?.bind(session.driver);
    return this.#device(session, (s) => (atQuality && quality !== undefined ? atQuality(quality, s) : session.driver.observe(s)), signal).then((obs) => {
      const running = session.recordings?.current;
      if (scrub && running && !running.secretSeen && hostElements(obs, scrub, session.device.platform).masked) running.secretSeen = true;
      return session.saw(obs);
    });
  }

  /**
   * Format `obs` as the agent's element list (hostElements) and make it the session's last
   * observation (`masked`: `scrub` masked the text of some node, listed or not). Also judges
   * whether the session has left its app, and the system dialog in front. The foreground app,
   * `leftApp` and `systemDialog` are package names (and fixed words): not scanned.
   */
  #record(session: HostSession, obs: Observation, scrub: (text: string) => string): { observation: HostObservation; masked: boolean; listed: ReadonlyMap<number, UiNode> } {
    const { formatted, masked } = hostElements(obs, scrub, session.device.platform);
    rememberElements(session, formatted.text);
    // A recording running now shows that secret value unmasked (host-recording.ts).
    if (masked && session.recordings?.current) session.recordings.current.secretSeen = true;
    const byIndex = new Map(obs.hierarchy.map((n) => [n.index, n]));
    const listed = new Map([...formatted.listed.keys()].flatMap((i) => (byIndex.has(i) ? [[i, byIndex.get(i)!] as const] : [])));
    const seq = ++session.seq;
    session.last = { seq, obs, listed };
    session.leftApp = outsideApp(session, obs);
    const dialog = systemDialogIn(session, obs);
    const screen = screenSize(obs);
    return {
      observation: {
        seq,
        foregroundApp: obs.foregroundApp,
        screen: screen ? { width: screen.width, height: screen.height } : null,
        elements: formatted.text,
        listed: listed.size,
        omitted: formatted.omitted,
        leftApp: session.leftApp ?? null,
        systemDialog: dialog ?? null,
      },
      masked,
      listed,
    };
  }

  /**
   * The screenshot of `obs` for a result, attached as an image when it is sent. Never sent when a
   * value in the observation's text was masked (pixels cannot be), or it is not an image. In `auto`
   * mode (observe without includeScreenshot) it is sent only when autoScreenshot says the image
   * tells what the element list does not; the note says which way it went and how to get it.
   *
   * One over MAX_HOST_SCREENSHOT_BYTES is taken once more at HOST_SMALLER_SCREENSHOT_QUALITY: a
   * second observation, a moment later, so its own texts are checked for a masked value before its
   * image is sent, and the result says the quality. Still too big, or the driver ignores the
   * quality: not sent.
   *
   * What is sent comes with its pixel size (from the image header) and the factor that turns image
   * pixels into `screen` units (imageScale): an agent that reads a position off the image needs it.
   */
  async #screenshot(
    session: HostSession,
    obs: Observation,
    shown: { masked: boolean; listed: ReadonlyMap<number, UiNode> },
    mode: 'asked' | 'auto',
    ctx: HostCallContext,
    signal: AbortSignal,
    scrub: CallScrub,
  ): Promise<HostScreenshot> {
    const bytes = obs.screenshot.byteLength;
    const mimeType = imageType(obs.screenshot);
    const withheld = (note: string): HostScreenshot => ({ sent: false, mimeType: mimeType ?? null, bytes, width: null, height: null, scale: null, quality: null, note });
    if (shown.masked) return withheld('the screen shows a secret value (masked in the element list, or on an element it does not list), so its screenshot is not sent');
    if (!mimeType) return withheld('the screenshot is not a PNG or JPEG, so it is not sent');
    const notes: string[] = [];
    if (mode === 'auto') {
      const auto = autoScreenshot(session.shownApp, obs, shown.listed, session.device.platform);
      if (!auto.send) return withheld(auto.note);
      notes.push(auto.note);
    }
    let image = obs.screenshot;
    let type = mimeType;
    let from = obs;
    let quality: number | null = null;
    if (bytes > MAX_HOST_SCREENSHOT_BYTES) {
      const over = `the screenshot is ${bytes} bytes, over the ${MAX_HOST_SCREENSHOT_BYTES} byte limit`;
      const described = 'the element list and get_ui_tree describe the screen';
      if (!session.driver.observeAtQuality) return withheld(`${over}, and this driver cannot take it at a lower quality, so it is not sent; ${described}`);
      let again: Observation;
      try {
        again = await this.#observeNow(session, signal, scrub.text, HOST_SMALLER_SCREENSHOT_QUALITY);
      } catch (err) {
        if (signal.aborted) throw err;
        return withheld(`${over}, and taking it again at JPEG quality ${HOST_SMALLER_SCREENSHOT_QUALITY} failed (${scrub.message(messageOf(err))}), so it is not sent; ${described}`);
      }
      const againType = imageType(again.screenshot);
      if (hostElements(again, scrub.text, session.device.platform).masked) {
        return withheld(`${over}, and when it was taken again the screen showed a secret value, so it is not sent; ${described}`);
      }
      if (!againType || again.screenshot.byteLength > MAX_HOST_SCREENSHOT_BYTES) {
        return withheld(
          `${over}, and still ${again.screenshot.byteLength} bytes when taken again at JPEG quality ${HOST_SMALLER_SCREENSHOT_QUALITY}, so it is not sent; ${described}`,
        );
      }
      image = again.screenshot;
      type = againType;
      from = again;
      quality = HOST_SMALLER_SCREENSHOT_QUALITY;
      notes.push(`the first screenshot was ${bytes} bytes, over the ${MAX_HOST_SCREENSHOT_BYTES} byte limit: this one was taken again at JPEG quality ${quality}`);
    }
    ctx.attachImage({ data: image, mimeType: type });
    session.shownApp = from.foregroundApp;
    const size = imageSize(image);
    return {
      sent: true,
      mimeType: type,
      bytes: image.byteLength,
      width: size?.width ?? null,
      height: size?.height ?? null,
      scale: imageScale(screenSize(from), size) ?? null,
      quality,
      note: notes.length ? notes.join('; ') : null,
    };
  }
}

/**
 * The session's last observation, when a target names an element of it: each index must be listed
 * there. Refused when there is none yet, or an index is not listed.
 */
function listedIn(session: HostSession, targets: readonly HostTarget[]): LastObservation | undefined {
  const last = session.last;
  if (!targets.some((t) => 'index' in t)) return last;
  if (!last) throw new HostRefusal('no observation yet: call observe_device, then name an element by its [index]');
  for (const t of targets) {
    if ('index' in t && !last.listed.has(t.index)) {
      throw new HostRefusal(`element [${t.index}] is not listed in the last observation (#${last.seq}); use an index it lists, a point, or call observe_device again`, 'invalid');
    }
  }
  return last;
}

/**
 * Groundings for the action's targets, in targetsOf order, on `actOn` (the fresh observation). An
 * index (listed in `last`) is checked on it (validateTarget): found in place or moved, the action
 * uses where it is now; gone or ambiguous, it is refused. With `bars`, an element whose tap point
 * is in a system bar but that reaches out of it is acted on in its part outside the bars
 * (intoSafeArea), unless another element covers it there. A refusal quotes the element as the list
 * does, its text masked by `scrub` before it is cut.
 */
function groundTargets(
  targets: readonly HostTarget[],
  last: LastObservation | undefined,
  actOn: Observation,
  bars: SystemBars | undefined,
  scrub: (text: string) => string,
): TargetGrounding[] {
  const screen = screenSize(actOn);
  return targets.map((t): TargetGrounding => {
    if ('index' in t) {
      const node = last!.listed.get(t.index)!;
      const v = validateTarget(node, last!.obs, actOn);
      if (v.status === 'missing') {
        throw new HostRefusal(
          `element ${formatNode(node, 'grounder', scrub)} is no longer on the screen as observation #${last!.seq} showed it ` +
            `(${v.reason}); nothing was done: call observe_device again`,
        );
      }
      let g: TargetGrounding;
      try {
        g = toGrounding({ reason: 'host index', result: { status: 'index', index: v.node.index } }, actOn, new Map([[v.node.index, v.node]]));
      } catch (err) {
        throw new HostRefusal(messageOf(err));
      }
      if (g.kind !== 'element') throw new HostRefusal(`element [${t.index}] could not be resolved`);
      return { kind: 'planner-index', point: bars ? intoSafeArea(g.point, g.node, bars, actOn, scrub) : g.point, index: g.index, node: g.node };
    }
    if (screen && (t.x >= screen.width || t.y >= screen.height)) {
      throw new HostRefusal(`point (${t.x}, ${t.y}) is outside the ${screen.width}x${screen.height} screen`, 'invalid');
    }
    const normalized = screen
      ? { x: Math.round((t.x / screen.width) * NORMALIZED_MAX), y: Math.round((t.y / screen.height) * NORMALIZED_MAX) }
      : { x: 0, y: 0 };
    return { kind: 'point', point: { x: t.x, y: t.y }, normalized, reason: 'host point' };
  });
}

/**
 * Why a point target of a later batch action may not run on `actOn`, or undefined when it may. The
 * agent picked the point on `last` (the observation before the call); the element that point named
 * there (namedAt, else the element it lands on) must still be in place on `actOn` (validateTarget
 * `ok`) and still hold the point. A point on no element must still be on none. Without an
 * observation before the call, a point of a later action is refused. A swipe or drag may also run
 * when the point's scrollable container (the nearest scrollable element holding it) is still in
 * place and holds it: an earlier swipe moved the content under the point, as meant. A swipe also runs
 * when the element it lands on, or its scroll container, is still shown holding the point, wherever
 * its bounds went (hiding the keyboard lays the window's root out again).
 */
function pointRefusal(
  type: ActionIntentType,
  targets: readonly HostTarget[],
  last: LastObservation | undefined,
  actOn: Observation,
  scrub: (text: string) => string,
): string | undefined {
  for (const t of targets) {
    if ('index' in t) continue;
    const p = { x: t.x, y: t.y };
    const at = `point (${Math.round(t.x)}, ${Math.round(t.y)})`;
    const redo = 'nothing was done: call observe_device and name the element by its [index] or a point on the new screen';
    if (!last) return `${at} of a later action was picked with no observation before this call; ${redo}`;
    const then = namedAt(p, last.obs) ?? elementAt(p, last.obs);
    if (!then) {
      const now = elementAt(p, actOn);
      if (now) return `${at} showed no element in observation #${last.seq} but now lands on ${formatNode(now, 'grounder', scrub)}: the screen changed; ${redo}`;
      continue;
    }
    const inPlace = (node: UiNode): boolean => {
      const v = validateTarget(node, last.obs, actOn);
      return v.status === 'ok' && inside(p, v.node.bounds);
    };
    if (inPlace(then)) continue;
    if (type === 'swipe' || type === 'drag') {
      const hit = elementAt(p, last.obs);
      const container = hit && lineage(hit, last.obs).find((n) => n.scrollable);
      if (container && inPlace(container)) continue;
    }
    // A swipe only scrolls: the element it lands on, or its scroll container, may have been laid out
    // again (hiding the keyboard resizes the window's root) as long as it is still there and holds the point.
    if (type === 'swipe') {
      const hit = elementAt(p, last.obs);
      const holders = hit ? lineage(hit, last.obs).filter((n) => n === hit || n.scrollable) : [];
      const shown = (n: UiNode): boolean => n.visibleToUser !== false && inside(p, n.bounds);
      if (holders.some((h) => actOn.hierarchy.some((n) => shown(n) && sameElement(h, n)))) continue;
    }
    return `${at} named ${formatNode(then, 'grounder', scrub)} in observation #${last.seq}, which is no longer there: the screen changed; ${redo}`;
  }
  return undefined;
}

/** Whether each check holds on `obs` as a run reads it, with every text of the screen through `scrub`. */
function assertionsHold(asserts: readonly Assertion[], obs: Observation, scrub: (text: string) => string): boolean[] {
  const clean = (v: string | undefined): string | undefined => (v ? scrub(v) : v);
  const hierarchy = obs.hierarchy.map((n) => ({
    ...n,
    ...(n.text !== undefined ? { text: clean(n.text) } : {}),
    ...(n.label !== undefined ? { label: clean(n.label) } : {}),
    ...(n.hint !== undefined ? { hint: clean(n.hint) } : {}),
    ...(n.id !== undefined ? { id: clean(n.id) } : {}),
  })) as UiNode[];
  return asserts.map((a) => evaluateAssertion(a, { ...obs, hierarchy }, { scrub }).passed);
}

const inside = (p: Point, b: UiNode['bounds']): boolean => p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;

/** The longest get_ui_tree text. */
export const MAX_UI_TREE_CHARS = 200_000;
/** get_ui_tree's `limit`: its default and its largest value. */
export const DEFAULT_UI_TREE_NODES = 500;
export const MAX_UI_TREE_NODES = 3000;

/**
 * `obs`'s hierarchy as an indented tree (children under their parent, in order), one node a line:
 * `[index] Role "text" label="..." hint="..." id="..." @(x,y,w,h) flags pkg=...`, every string
 * through `scrub` and cut at 200 characters, at most `maxNodes` nodes and MAX_UI_TREE_CHARS. A cut
 * tree ends with a note that says how many nodes are left out and what to do: raise `limit` (up to
 * MAX_UI_TREE_NODES), or, at the largest limit or the character cap, that there is no more to ask for.
 */
export function uiTreeText(obs: Observation, maxNodes: number, scrub: (text: string) => string): { text: string; shown: number } {
  const byIndex = new Map(obs.hierarchy.map((n) => [n.index, n]));
  const isChild = new Set(obs.hierarchy.flatMap((n) => n.children));
  const roots = obs.hierarchy.filter((n) => !isChild.has(n.index));
  const field = (v: string): string => {
    const m = scrub(v).replace(/\s+/g, ' ');
    return JSON.stringify(m.length > 200 ? `${m.slice(0, 199)}…` : m);
  };
  const lines: string[] = [];
  let chars = 0;
  let tooLong = false;
  const seen = new Set<number>();
  const stack: { node: UiNode; depth: number }[] = roots.reverse().map((node) => ({ node, depth: 0 }));
  while (stack.length && lines.length < maxNodes) {
    const { node: n, depth } = stack.pop()!;
    if (seen.has(n.index)) continue;
    seen.add(n.index);
    const b = n.bounds;
    const flags = [
      !n.enabled && 'disabled', n.checked === true && 'checked', n.checked === false && 'unchecked', n.focused && 'focused', n.selected && 'selected', n.scrollable && 'scrollable',
      n.editable && 'editable', n.clickable && 'clickable', n.visibleToUser === false && 'hidden',
    ].filter(Boolean);
    const line =
      `${'  '.repeat(Math.min(depth, 40))}[${n.index}] ${scrub(n.role).slice(0, 80)}` +
      (n.text ? ` ${field(n.text)}` : '') +
      (n.label ? ` label=${field(n.label)}` : '') +
      (n.hint ? ` hint=${field(n.hint)}` : '') +
      (n.id ? ` id=${field(n.id)}` : '') +
      ` @(${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.width)},${Math.round(b.height)})` +
      (flags.length ? ` ${flags.join(' ')}` : '') +
      (n.package ? ` pkg=${scrub(n.package).slice(0, 200)}` : '');
    if (chars + line.length + 1 > MAX_UI_TREE_CHARS) {
      tooLong = true;
      break;
    }
    lines.push(line);
    chars += line.length + 1;
    for (const c of [...n.children].reverse()) {
      const child = byIndex.get(c);
      if (child) stack.push({ node: child, depth: depth + 1 });
    }
  }
  const more = obs.hierarchy.length - lines.length;
  if (more > 0) {
    // What the agent can do about it, with get_ui_tree's own `limit` where that helps.
    const next = tooLong
      ? `: the tree is cut at ${MAX_UI_TREE_CHARS} characters, which a higher limit does not change; observe_device lists the elements on the screen`
      : lines.length < maxNodes
        ? ''
        : maxNodes < MAX_UI_TREE_NODES
          ? `: call get_ui_tree again with a higher limit (this call: ${maxNodes}, at most ${MAX_UI_TREE_NODES})`
          : `: limit is at its maximum (${MAX_UI_TREE_NODES}); observe_device lists the elements on the screen`;
    lines.push(`(${more} more nodes not shown${next})`);
  }
  return { text: lines.join('\n'), shown: lines.length - (more > 0 ? 1 : 0) };
}

/**
 * The element a touch at `p` names: the one it lands on (elementAt, so whatever is drawn on top),
 * or its nearest ancestor with a text, label or hint (an unlabelled icon inside a labelled button
 * names the button). None when no such element holds it (a bare container's id would hide the point).
 */
function namedAt(p: Point, obs: Observation): UiNode | undefined {
  const hit = elementAt(p, obs);
  return hit && lineage(hit, obs).find((n) => n.text || n.label || n.hint);
}

/**
 * The element a touch at `p` lands on, as far as `obs` shows: the last one in hierarchy order (a
 * child after its parent, a later sibling drawn over an earlier one) that is shown and holds `p`.
 */
export function elementAt(p: Point, obs: Observation): UiNode | undefined {
  return obs.hierarchy.filter((n) => n.bounds.width > 0 && n.bounds.height > 0 && n.visibleToUser !== false && inside(p, n.bounds)).pop();
}

/** `node` and its ancestors in `obs`, from `node` up (the hierarchy's children lists). */
function lineage(node: UiNode, obs: Observation): UiNode[] {
  const parent = new Map<number, UiNode>();
  for (const n of obs.hierarchy) for (const c of n.children) if (!parent.has(c)) parent.set(c, n);
  const out: UiNode[] = [];
  const seen = new Set<number>();
  for (let n: UiNode | undefined = node; n && !seen.has(n.index); n = parent.get(n.index)) {
    seen.add(n.index);
    out.push(n);
  }
  return out;
}

/**
 * Why `action` is not performed on the foreground `obs` shows, or undefined: outside the session's
 * app (outsideApp) anything but `back` or `launch_app` of the app, and on a system dialog what it
 * does not allow (systemDialogRefusal).
 */
function foregroundRefusal(session: HostSession, action: { type: string; appId?: string }, obs: Observation): string | undefined {
  const left = outsideApp(session, obs);
  if (left !== undefined && action.type !== 'back' && !(action.type === 'launch_app' && action.appId !== undefined && session.appIds.includes(action.appId))) {
    return `${left}; ${action.type} was not performed (staying outside the app needs the user's opt-in, allow: leave-app in the user-level config)`;
  }
  return systemDialogRefusal(session, action.type, obs);
}

/**
 * The system dialog in front as `obs` shows it, or undefined (HostObservation.systemDialog): on
 * Android the foreground when it is one of HOST_SYSTEM_PACKAGES, on iOS SPRINGBOARD while one of
 * its alerts is shown (iosSystemAlerts). Not one the session's apps name.
 */
function systemDialogIn(session: HostSession, obs: Observation): string | undefined {
  if (session.device.platform === 'ios') return iosSystemAlerts(obs).length > 0 && !session.appIds.includes(SPRINGBOARD) ? SPRINGBOARD : undefined;
  const front = obs.foregroundApp;
  return HOST_SYSTEM_PACKAGES.includes(front) && !session.appIds.includes(front) ? front : undefined;
}

/**
 * Why `type` is not performed while a system dialog (systemDialogIn) is in front, or undefined. iOS
 * has no back that dismisses an alert, and any SpringBoard alert may be a permission prompt: without
 * the user's set-permissions nothing is performed while one is shown, with it only a tap (on it:
 * touchRefusal), and the leave-app opt-in lifts the latter, as on Android.
 */
function systemDialogRefusal(session: HostSession, type: string, obs: Observation): string | undefined {
  const front = systemDialogIn(session, obs);
  if (front === undefined) return undefined;
  if (session.device.platform === 'ios') {
    if (!session.policy.allowSetPermissions) {
      return (
        `a system alert (${front}) is shown over the app, maybe a permission prompt: without the user's opt-in (allow: ` +
        'set-permissions in the user-level config) nothing is performed while it is shown (iOS has no back that dismisses it, and a tap may ' +
        `grant the permission); ${type} was not performed (observe_device still works; the user can answer it on the device)`
      );
    }
    if (!session.policy.allowLeaveApp && type !== 'tap') {
      return `a system alert (${front}) is shown over the app: only a tap on it is performed; ${type} was not performed`;
    }
    return undefined;
  }
  if (PERMISSION_PACKAGES.includes(front) && !session.policy.allowSetPermissions && type !== 'back') {
    return (
      `a permission prompt (${front}) is in the foreground: without the user's opt-in (allow: set-permissions in the user-level config) only back (which dismisses ` +
      `it, denying the permission) is performed on it; ${type} was not performed`
    );
  }
  if (!session.policy.allowLeaveApp && !SYSTEM_DIALOG_ACTIONS.includes(type)) {
    return `a system dialog (${front}) is in the foreground: only ${SYSTEM_DIALOG_ACTIONS.join(' and ')} are performed on it; ${type} was not performed`;
  }
  return undefined;
}

/**
 * Why a touch of `step` is not performed where it lands on `obs`, or undefined: dialogTapRefusal,
 * iosAlertTapRefusal, foreignTouchRefusal. The element a refusal quotes has its text masked by
 * `scrub` before it is cut (formatNode), as in the element list.
 */
function touchRefusal(session: HostSession, step: StepAction, obs: Observation, scrub: (text: string) => string): string | undefined {
  return dialogTapRefusal(session, step, obs, scrub) ?? iosAlertTapRefusal(session, step, obs, scrub) ?? foreignTouchRefusal(session, step, obs, scrub);
}

/**
 * iOS: why a tap `step` is not performed while a SpringBoard alert is shown (systemDialogRefusal
 * lets only a tap through, with set-permissions), or undefined: it must land on one of the alerts.
 * Lifted by the user's leave-app.
 */
function iosAlertTapRefusal(session: HostSession, step: StepAction, obs: Observation, scrub: (text: string) => string): string | undefined {
  if (session.device.platform !== 'ios' || step.type !== 'tap' || session.policy.allowLeaveApp || systemDialogIn(session, obs) === undefined) return undefined;
  if (iosSystemAlerts(obs).some((a) => inside(step.target, a.bounds))) return undefined;
  const hit = elementAt(step.target, obs);
  return (
    `a system alert (${SPRINGBOARD}) is shown over the app: only a tap on it is performed, and a tap at ` +
    `(${Math.round(step.target.x)}, ${Math.round(step.target.y)}) lands outside it, on ${hit ? formatNode(hit, 'grounder', scrub) : 'no element'}; ` +
    'tap was not performed'
  );
}

/**
 * Android: why a touch of `step` is not performed because it lands on another app's window while
 * the app keeps the focus (a heads-up notification, a bubble, another app's overlay), or undefined.
 * The hierarchy holds every window (the driver's window roots, in no z-order), so every shown node
 * under a touch point (touchPoints) counts, not only the last: one whose package is not the
 * session's apps', the foreground's (a system dialog's own rules are systemDialogRefusal's) or a
 * keyboard's (IME_PACKAGE) makes it a refusal. Nodes without a package (iOS) are not judged.
 * Lifted by the user's leave-app.
 */
function foreignTouchRefusal(session: HostSession, step: StepAction, obs: Observation, scrub: (text: string) => string): string | undefined {
  if (session.policy.allowLeaveApp || session.device.platform !== 'android') return undefined;
  const own = (pkg: string): boolean => pkg === obs.foregroundApp || session.appIds.includes(pkg) || IME_PACKAGE.test(pkg);
  for (const { what, point } of touchPoints(step, screenSize(obs) ?? { width: 0, height: 0 })) {
    const over = obs.hierarchy.filter(
      (n) => n.package !== undefined && !own(n.package) && n.bounds.width > 0 && n.bounds.height > 0 && n.visibleToUser !== false && inside(point, n.bounds),
    );
    const node = over.at(-1);
    if (!node) continue;
    return (
      `${what} at (${Math.round(point.x)}, ${Math.round(point.y)}) lands on a window of ${JSON.stringify(node.package)} over the app ` +
      `(${formatNode(node, 'grounder', scrub)}: a notification, a bubble or another app's overlay), not on ` +
      `${session.appIds.join(' or ') || JSON.stringify(obs.foregroundApp)}; nothing was done: call observe_device again once it is gone, or aim ` +
      "elsewhere (leaving the app needs the user's opt-in, allow: leave-app in the user-level config)"
    );
  }
  return undefined;
}

/**
 * Why a tap `step` is not performed on the `android` package's screen `obs` shows (ANDROID_PACKAGE:
 * a share chooser or app picker up to API 33, or an app-not-responding or crash dialog), or
 * undefined: it must land on an `aerr_*` button or inside one. Lifted by the user's leave-app.
 */
function dialogTapRefusal(session: HostSession, step: StepAction, obs: Observation, scrub: (text: string) => string): string | undefined {
  if (step.type !== 'tap' || obs.foregroundApp !== ANDROID_PACKAGE || session.appIds.includes(ANDROID_PACKAGE) || session.policy.allowLeaveApp) return undefined;
  const hit = elementAt(step.target, obs);
  if (hit && lineage(hit, obs).some((n) => AERR_BUTTON_ID.test(n.id ?? ''))) return undefined;
  const at = `(${Math.round(step.target.x)}, ${Math.round(step.target.y)})`;
  return (
    `the android system package is in the foreground (a share chooser or app picker, or an app-not-responding or crash dialog): only back, ` +
    `and a tap on an app-not-responding or crash dialog's button (android:id/aerr_*), are performed on it, and a tap at ${at} lands on ` +
    `${hit ? formatNode(hit, 'grounder', scrub) : 'no element'}; tap was not performed (back dismisses it; leaving the app needs the ` +
    "user's opt-in, allow: leave-app in the user-level config)"
  );
}

/**
 * Why `obs` is outside the session's app, or undefined when it is not (or it is not judged: the
 * user allowed leaving the app, or the session has no app, which only their opt-in allows). The
 * session's apps and HOST_SYSTEM_PACKAGES (permission and install prompts, system dialogs) are inside.
 */
function outsideApp(session: HostSession, obs: Observation): string | undefined {
  if (session.policy.allowLeaveApp || session.appIds.length === 0) return undefined;
  const front = obs.foregroundApp;
  if (front && (session.appIds.includes(front) || HOST_SYSTEM_PACKAGES.includes(front))) return undefined;
  const apps = session.appIds.join(' or ');
  const what = front ? `${JSON.stringify(front)} is in the foreground` : 'the foreground app is unknown (the home screen, or an app this driver did not launch)';
  return `the session has left its app: ${what}, not ${apps}; only back, or launch_app of ${apps}, may follow until it is back`;
}

/** The `app:` ids of `envs`, per platform. */
function envAppIds(envs: readonly (LoadedEnv | undefined)[]): Record<Platform, Set<string>> {
  const apps: Record<Platform, Set<string>> = { android: new Set(), ios: new Set() };
  for (const env of envs) {
    for (const p of ['android', 'ios'] as const) {
      const id = env?.app[p];
      if (id !== undefined && APP_ID.test(id)) apps[p].add(id);
    }
  }
  return apps;
}

/**
 * The platforms whose app some env of the workspace (`apps`: envAppIds) names `app` as: what a
 * session for `app` may lease without the user's `other-apps` opt-in. Refused when no env names
 * it (for `platform`).
 */
function appPlatformsOf(apps: Record<Platform, Set<string>>, app: string, platform: Platform | undefined): Platform[] {
  const platforms = (['android', 'ios'] as const).filter((p) => apps[p].has(app));
  const optIn = "a session for any other app needs the user's opt-in, allow: other-apps in the user-level config";
  if (platforms.length === 0) {
    const known = [...new Set([...apps.android, ...apps.ios])];
    throw new HostRefusal(
      `app "${app}" is not the app of any env of this workspace (${known.length ? `their apps: ${known.join(', ')}` : 'no env names an app'}); ` +
        `leave app out for the env's app; ${optIn}`,
      'not_allowed',
    );
  }
  if (platform && !platforms.includes(platform)) {
    throw new HostRefusal(`app "${app}" is not the ${platform} app of any env of this workspace (it is their ${platforms.join(' and ')} app); ${optIn}`, 'not_allowed');
  }
  return platform ? [platform] : platforms;
}

/** The secret values `envs` have (an unset secret has none, so nothing to mask). */
function secretValues(envs: readonly (LoadedEnv | undefined)[]): Set<string> {
  const values = new Set<string>();
  for (const env of envs) {
    for (const name of env?.vault.names ?? []) {
      try {
        values.add(env!.vault.resolve(secretPlaceholder(name)));
      } catch {
        // No value: nothing to mask.
      }
    }
  }
  return values;
}

/**
 * HostSession.mask for `secrets`: each value of 3 characters or more (`@apollo-run/security`'s
 * minimum, the env loader's too), in its NFC and NFD forms and the encodings the redactor knows
 * (URL, JSON, HTML, base64), replaced by `***`. A value under 8 characters (MIN_SECRET_VALUE_LENGTH,
 * below which the server's redactor masks nothing) is masked only as a whole word, where none of
 * those forms is next to a letter or digit (`maskWords`): a 4-digit PIN `1234` in `PIN: 1234`, not in
 * `id:row-12345`; `shop` alone, not in `shopping`. Longer values are masked wherever they are.
 */
export function secretMask(secrets: Iterable<string>): (text: string) => string {
  const long: string[] = [];
  const short: string[] = [];
  for (const value of secrets) (value.length < MIN_SECRET_VALUE_LENGTH ? short : long).push(value, value.normalize('NFC'), value.normalize('NFD'));
  const masks: ((text: string) => string)[] = [];
  // Longest first, as the redactor does: a short value inside a long one does not leave the rest of it.
  if (long.length > 0) masks.push(createRedactor(long));
  const words = secretForms(short);
  if (words.length > 0) masks.push((text) => maskWords(text, words));
  if (masks.length === 0) return (text) => text;
  return (text) => masks.reduce((out, mask) => mask(out), text);
}

/** A letter or digit: what a short secret value may not be next to to be masked (maskWords). */
const WORD_CHAR = /[A-Za-z0-9]/;

/** `text` with each of `forms` (longest first) replaced by `***` where it is not next to a letter or digit. */
function maskWords(text: string, forms: readonly string[]): string {
  let out = text;
  for (const form of forms) {
    let at = out.indexOf(form);
    if (at < 0) continue;
    const parts: string[] = [];
    let from = 0;
    while (at >= 0) {
      const end = at + form.length;
      if (WORD_CHAR.test(out.charAt(at - 1)) || WORD_CHAR.test(out.charAt(end))) {
        at = out.indexOf(form, at + 1);
        continue;
      }
      parts.push(out.slice(from, at), REDACTED);
      from = end;
      at = out.indexOf(form, end);
    }
    if (parts.length > 0) out = parts.join('') + out.slice(from);
  }
  return out;
}

/** What one observe_device or act_on_device call masks with. */
/**
 * Track `work`, a driver call that may outlive the call that started it (or that runs outside any
 * call: a recording's length cap stop), in `session.pending`, with what was pending already: the
 * next call waits for all of it (HOST_PENDING_WAIT_MS) or is refused.
 */
export function trackPending(session: HostSession, what: string, work: Promise<unknown>, opts: { recorderStop?: boolean } = {}): void {
  const before = session.pending;
  const own = work.then(() => undefined, () => undefined);
  // Only a recorder's stop (and nothing else) pending: `record_screen` calls handle it themselves.
  const recorderStop = opts.recorderStop === true && (before === undefined || before.recorderStop === true);
  const pending = { what, settled: before ? Promise.all([before.settled, own]).then(() => undefined) : own, ...(recorderStop ? { recorderStop } : {}) };
  session.pending = pending;
  void pending.settled.then(() => {
    if (session.pending === pending) session.pending = undefined;
  });
}

/** What HostSessions.run gives its function. */
export interface HostCall {
  signal: AbortSignal;
  scrub: CallScrub;
  /** Run a driver call as the session tracks them (a call cut short leaves it pending). */
  device<T>(run: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /**
   * A context for HostSessions calls (observe, logs, network...) made inside this one: they run as
   * part of it, so the session stays held for the whole of it (no other call can come between).
   */
  inner(ctx: HostCallContext): HostCallContext;
}

export interface CallScrub {
  /** What a screen shows (a node's text, label, hint or id): the server's redactor, then the session's mask. */
  text: (text: string) => string;
  /** A whole message (an error, a refusal): `text`, but the package names it quotes are kept (scrubMessage). */
  message: (text: string) => string;
}

/**
 * `text` through `scrub`, but for the whole package names of `packages` in it (not inside a longer
 * dotted name), which are kept as they are: a refusal that says to go back to `com.example.shop`
 * must say so even when `shop` is a secret value. Secrets cannot be in them in any meaningful way
 * (the app's own build names them); the text around them is scrubbed piece by piece.
 */
export function scrubMessage(text: string, packages: ReadonlySet<string>, scrub: (text: string) => string): string {
  const names = [...packages].filter((name) => name.length > 0 && text.includes(name));
  if (names.length === 0) return scrub(text);
  names.sort((a, b) => b.length - a.length);
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&'));
  const re = new RegExp(`(?<![\\w.-])(${escaped.join('|')})(?![\\w-]|\\.\\w)`);
  // With the name captured, split puts each name at an odd index, the text around it at even ones.
  return text.split(re).map((piece, i) => (i % 2 === 1 ? piece : scrub(piece))).join('');
}

/** The free text of every node of `obs` (text, label, hint, id): what an observation masks, listed or not. */
function nodeTexts(obs: Observation): string[] {
  const texts: string[] = [];
  for (const n of obs.hierarchy) for (const text of [n.text, n.label, n.hint, n.id]) if (text) texts.push(text);
  return texts;
}

/**
 * Whether `scrub` masks any of `texts`, each taken on its own, in one pass over all of them joined
 * by NUL: masking costs per pass and per secret form, and a screen holds thousands of strings (each
 * on its own: 65-500 ms for 5,000 nodes and 40 secrets). No secret value holds a NUL, and a short
 * one's word boundary (maskWords) is the same at a NUL as at the end of a text: what the joined pass
 * masks is what each text's own pass does. A text that changed is checked on its own (a match across
 * a NUL is not one); when a match joined two texts (fewer parts) or a text holds a NUL, every text is
 * checked on its own.
 */
export function masksAny(texts: readonly string[], scrub: (text: string) => string): boolean {
  const each = (): boolean => texts.some((t) => scrub(t) !== t);
  if (texts.some((t) => t.includes('\0'))) return each();
  const joined = texts.join('\0');
  const out = scrub(joined);
  if (out === joined) return false;
  const parts = out.split('\0');
  if (parts.length !== texts.length) return each();
  return parts.some((part, i) => part !== texts[i] && scrub(texts[i]!) !== texts[i]);
}

/**
 * The element list of `obs`, the agent's grounder format, each node's text masked by `scrub` before
 * it is cut (formatNode), and `masked`: whether `scrub` masks the text, label, hint or id of any node
 * of the hierarchy, listed or not (one past the list's limits, hidden or off screen may still be in
 * the screenshot). Decided first, in one pass (masksAny): when nothing is masked the list is
 * formatted without scanning again. The foreground app (a package name) is not scanned. A cut
 * list's note says what to do next (withOmittedHint).
 */
export function hostElements(obs: Observation, scrub: (text: string) => string, platform: Platform): { formatted: FormattedObservation; masked: boolean } {
  const masked = masksAny(nodeTexts(obs), scrub);
  const nodeScrub = masked ? scrub : (text: string): string => text;
  // formatObservation scrubs the foreground app for its header: a node whose text is that same
  // package name is left too, showing nothing the observation's foregroundApp does not.
  const app = obs.foregroundApp;
  const formatted = formatObservation(obs, { mode: 'grounder', scrub: (text) => (text === app ? text : nodeScrub(text)), platform });
  return { formatted: { ...formatted, text: withOmittedHint(formatted.text) }, masked };
}

/**
 * How many elements of the list tell an agent what is on the app's screen: the listed ones (`listed`,
 * hostElements) that carry a text, a label or a hint, in the foreground app's own window.
 *
 * This follows how the list is built (formatObservation, grounder mode): it keeps every shown,
 * on-screen node that has a name, an id or looks interactive. Of those, a node with only an id or
 * only a role names nothing an agent can read (Android's framework containers all have ids:
 * `content`, `statusBarBackground`), so an id alone does not count. Nor does a node of another
 * window, which says nothing about the app's content: on Android one whose package is not the
 * foreground app's (System UI's clock and battery, the navigation buttons, the keyboard's keys), on
 * iOS one inside the status bar element. A canvas, a game, a map, a camera preview, or a WebView or
 * Flutter screen without semantics leaves few or none.
 */
export function describedElements(obs: Observation, listed: ReadonlyMap<number, UiNode>, platform: Platform): number {
  const statusBars = platform === 'ios' ? obs.hierarchy.filter((n) => IOS_STATUS_BAR_ROLE.test(n.role)).map((n) => n.bounds) : [];
  const within = (b: UiNode['bounds'], bar: UiNode['bounds']): boolean =>
    b.x >= bar.x && b.y >= bar.y && b.x + b.width <= bar.x + bar.width && b.y + b.height <= bar.y + bar.height;
  let count = 0;
  for (const n of listed.values()) {
    if (!(n.text || n.label || n.hint)) continue;
    if (n.package !== undefined && n.package !== obs.foregroundApp) continue;
    if (statusBars.some((bar) => within(n.bounds, bar))) continue;
    count++;
  }
  return count;
}

/** What observe's automatic screenshot decided, and the note its result carries. */
export interface AutoScreenshot {
  send: boolean;
  /** `first`: none sent yet; `app`: another app than the last one sent showed; `sparse`: the list says little; `listed`: not needed. */
  why: 'first' | 'app' | 'sparse' | 'listed';
  note: string;
}

/**
 * Whether observe sends the screenshot when the call did not say (`includeScreenshot` left out).
 * The element list is what an agent acts on, and an image costs it about 1,500 tokens, so the image
 * is sent only when it tells what the list does not:
 *
 * - `first`: the session has sent no screenshot yet (`shownApp` undefined): the first look;
 * - `app`: the foreground app is not the one the last screenshot sent showed (another app came to
 *   the front since, whichever call observed it meanwhile);
 * - `sparse`: fewer than MIN_DESCRIBED_ELEMENTS elements describe the screen (describedElements).
 *
 * Otherwise (`listed`) it is left out, and the note says how to get it.
 */
export function autoScreenshot(shownApp: string | undefined, obs: Observation, listed: ReadonlyMap<number, UiNode>, platform: Platform): AutoScreenshot {
  const how = 'includeScreenshot: true always sends it, false never';
  if (shownApp === undefined) {
    return { send: true, why: 'first', note: `sent as the session's first screenshot; later ones come when the foreground app changes or the element list is sparse (${how})` };
  }
  if (shownApp !== obs.foregroundApp) {
    return { send: true, why: 'app', note: `sent because the foreground app changed since the last screenshot (${JSON.stringify(shownApp)} then)` };
  }
  const described = describedElements(obs, listed, platform);
  if (described < MIN_DESCRIBED_ELEMENTS) {
    return {
      send: true,
      why: 'sparse',
      note:
        `sent because the element list is sparse (${described} element${described === 1 ? '' : 's'} with a text or label in the app's window, under ` +
        `${MIN_DESCRIBED_ELEMENTS}): aim by the image where the list names nothing, multiplying its pixels by scale`,
    };
  }
  return {
    send: false,
    why: 'listed',
    note:
      `not sent: the element list describes this screen (${described} elements with a text or label, and the app is the one the last ` +
      'screenshot showed); pass includeScreenshot: true to get the image',
  };
}

/** What the host's element list says after "(N more elements not listed": how to get at them. */
export const OMITTED_ELEMENTS_HINT = 'get_ui_tree lists every node (aim at one by a point inside its bounds), or scroll (a swipe action) and call observe_device again';
/** formatObservation's note under a cut element list (the planner reads it as it is). */
const OMITTED_NOTE = /^\((\d+) more elements not listed\)$/;

/**
 * An element list (formatObservation's text) for the host agent: the note that ends a cut list also
 * says what to do next (OMITTED_ELEMENTS_HINT). Only that last line changes, and only here: the
 * planner's and grounder's prompts keep formatObservation's own text.
 */
export function withOmittedHint(elements: string): string {
  const at = elements.lastIndexOf('\n') + 1;
  const note = OMITTED_NOTE.exec(elements.slice(at));
  return note ? `${elements.slice(0, at)}(${note[1]} more elements not listed: ${OMITTED_ELEMENTS_HINT})` : elements;
}

/** `err` with its message through `scrub` (a refusal or a device error may quote the screen); itself when nothing was masked. */
function scrubError(err: unknown, scrub: (text: string) => string): unknown {
  if (!(err instanceof Error)) return err;
  const message = scrub(err.message);
  if (message === err.message) return err;
  // The code stays: masking a message does not change what the agent should do about it.
  if (err instanceof HostRefusal) return new HostRefusal(message, err.code);
  if (err instanceof ToolError) return new ToolError(err.code, message);
  const out = new Error(message);
  out.name = err.name;
  return out;
}

/** Without `app`, the session's app is its env's: the platforms the env names a (non-system) app for, or a refusal. */
function envAppPlatforms(env: LoadedEnv | undefined, platform: Platform | undefined): Platform[] {
  const apps = env?.app ?? {};
  const named = (['android', 'ios'] as const).filter((p) => (platform === undefined || p === platform) && apps[p] !== undefined && APP_ID.test(apps[p]));
  if (named.length === 0) throw new HostRefusal(noAppRefusal(env, platform), 'not_allowed');
  const usable = named.filter((p) => !isSystemApp(apps[p]!));
  if (usable.length === 0) throw new HostRefusal(systemAppRefusal(apps[named[0]!]!), 'not_allowed');
  return usable;
}

/** Why a session without `app` has no app. */
function noAppRefusal(env: LoadedEnv | undefined, platform: Platform | undefined): string {
  const which = platform ?? 'android or ios';
  const why = env
    ? `env ${env.name} names no ${which} app (app: in its env file)`
    : 'no env of this workspace was loaded, so none names the app';
  return (
    `acquire_device needs the app the session is for, and ${why}; name it with app (one of the workspace envs' app: ids), or set env to an ` +
    `env that names one; a session with no app has nothing to stay in, so it needs the user's opt-in, allow: other-apps or ` +
    'leave-app in the user-level config'
  );
}

/** Why a system app or browser is not a session's app. */
function systemAppRefusal(app: string): string {
  return (
    `app "${app}" is a system app or browser: it is never a session's app without the user's opt-in, allow: other-apps ` +
    'in the user-level config, even when a workspace env names it (env files come with the workspace)'
  );
}

type Edge = 'top' | 'bottom' | 'left' | 'right';

/** Where the system bars are on a screen: points past a band's line are in that bar. */
export interface SystemBars {
  /** Points with y below this are in the status bar. */
  top: number;
  /** Points with y at or past this are in the navigation bar or home indicator. */
  bottom: number;
  /** Android in landscape: points with x below `left`, or at or past `right`, are in a side navigation bar; else 0 and the width. */
  left: number;
  right: number;
  /** How each line was found, for messages. */
  how: Record<Edge, string>;
}

const SYSTEM_UI_PACKAGE = 'com.android.systemui';
/** Android resource ids (package part removed) of the status and navigation bar views an app's window or System UI shows. */
const STATUS_BAR_ID = /^(statusBarBackground|status_bar|status_bar_container)$/;
const NAV_BAR_ID = /^(navigationBarBackground|navigation_bar|navigation_bar_frame|navigation_bar_view)$/;
/** Those of them the platform puts in an app's own window, behind the system bars. */
const WINDOW_BAR_BACKGROUND_ID = /^(statusBarBackground|navigationBarBackground)$/;
/** iOS: XCUIElementTypeStatusBar (25), as the hierarchy parser names an unmapped type. */
const IOS_STATUS_BAR_ROLE = /^(status_bar|element_25)$/;

/**
 * The system bars of `obs`'s screen, or undefined when its size is unknown. Each bar the
 * observation shows is taken from it: Android's status bar and navigation bar views
 * (`statusBarBackground`, `navigationBarBackground`, System UI's `status_bar`, ...) and iOS's
 * status bar element. A view of the foreground app with one of System UI's ids is the app's own, such
 * as bottom tabs with the id `navigation_bar`, and no system bar. A bar it does not show is estimated:
 * STATUS_BAR_BAND of the height at the top, NAV_BAR_BAND at the bottom (GESTURE_BAR_BAND with Android's
 * gesture navigation), and on Android in landscape (width over height) SIDE_NAV_BAR_BAND of
 * the width at each side, each at least MIN_BAR_BAND and at most a quarter of the screen. A bar it
 * shows never makes a band narrower than MIN_BAR_BAND (or a quarter of the screen, if less): a 1 px
 * `statusBarBackground` does not open the top of the screen to drags.
 */
export function systemBars(obs: Observation, platform: Platform): SystemBars | undefined {
  const screen = screenSize(obs);
  if (!screen) return undefined;
  const { width, height } = screen;
  const band = (share: number, size: number): number => Math.round(Math.min(size / 4, Math.max(share * size, MIN_BAR_BAND)));
  const estimated = (share: number, of: string): string => `${share * 100}% of the screen ${of}, at least ${MIN_BAR_BAND}: the observation shows no such bar`;
  const shown = obs.hierarchy.filter((n) => n.bounds.width > 0 && n.bounds.height > 0 && n.visibleToUser !== false);
  const ofApp = (n: UiNode): boolean =>
    n.package !== undefined && n.package === obs.foregroundApp && n.package !== SYSTEM_UI_PACKAGE && !WINDOW_BAR_BACKGROUND_ID.test(n.id ?? '');
  const named = (n: UiNode): string => (n.id ? `"${n.id}"` : n.role);
  // The least band a bar the observation shows leaves, across (`height`) or along (`width`) the screen.
  const least = { height: Math.round(Math.min(height / 4, MIN_BAR_BAND)), width: Math.round(Math.min(width / 4, MIN_BAR_BAND)) };
  const observed = (what: string, n: UiNode, raised: boolean): string =>
    `${what} ${named(n)} the observation shows${raised ? `, widened to the ${MIN_BAR_BAND} minimum` : ''}`;
  const bars: SystemBars = {
    top: band(STATUS_BAR_BAND, height),
    bottom: height - band(NAV_BAR_BAND, height),
    left: 0,
    right: width,
    how: { top: estimated(STATUS_BAR_BAND, 'height'), bottom: estimated(NAV_BAR_BAND, 'height'), left: '', right: '' },
  };
  const status = shown.filter((n) => (platform === 'ios' ? IOS_STATUS_BAR_ROLE.test(n.role) : STATUS_BAR_ID.test(n.id ?? '') && !ofApp(n)) && n.bounds.y <= 1 && n.bounds.width >= width / 2);
  if (status.length) {
    const n = status.reduce((a, b) => (b.bounds.y + b.bounds.height > a.bounds.y + a.bounds.height ? b : a));
    const edge = n.bounds.y + n.bounds.height;
    bars.top = Math.max(edge, least.height);
    bars.how.top = observed('the status bar', n, edge < least.height);
  }
  if (platform !== 'android') return bars;
  // System UI lists a 3-button bar as it does the status bar, but no bar with gesture navigation: its status bar
  // without a navigation bar (not even a hidden one) means gestures, whose area is much lower than a button bar.
  if (status.some((n) => n.package === SYSTEM_UI_PACKAGE) && !obs.hierarchy.some((n) => NAV_BAR_ID.test(n.id ?? '') && !ofApp(n))) {
    bars.bottom = height - band(GESTURE_BAR_BAND, Math.max(width, height));
    bars.how.bottom = `${GESTURE_BAR_BAND * 100}% of the screen's longer side, at least ${MIN_BAR_BAND}: gesture navigation, as System UI shows no navigation bar`;
  }
  const nav = shown.filter((n) => NAV_BAR_ID.test(n.id ?? '') && !ofApp(n));
  const atBottom = nav.filter((n) => n.bounds.y + n.bounds.height >= height - 1 && n.bounds.width >= width / 2);
  if (atBottom.length) {
    const n = atBottom.reduce((a, b) => (b.bounds.y < a.bounds.y ? b : a));
    bars.bottom = Math.min(n.bounds.y, height - least.height);
    bars.how.bottom = observed('the navigation bar', n, n.bounds.y > height - least.height);
  }
  if (width <= height) return bars;
  const atRight = nav.filter((n) => n.bounds.x + n.bounds.width >= width - 1 && n.bounds.height >= height / 2 && n.bounds.x > width / 2);
  const atLeft = nav.filter((n) => n.bounds.x <= 1 && n.bounds.height >= height / 2 && n.bounds.x + n.bounds.width < width / 2);
  if (atRight.length || atLeft.length) {
    for (const n of atRight) {
      bars.right = Math.min(bars.right, n.bounds.x, width - least.width);
      bars.how.right = observed('the navigation bar', n, n.bounds.x > width - least.width);
    }
    for (const n of atLeft) {
      bars.left = Math.max(bars.left, n.bounds.x + n.bounds.width, least.width);
      bars.how.left = observed('the navigation bar', n, n.bounds.x + n.bounds.width < least.width);
    }
  } else if (!atBottom.length) {
    // Landscape, and no navigation bar shown: a phone's 3-button bar may be at either side.
    bars.left = band(SIDE_NAV_BAR_BAND, width);
    bars.right = width - bars.left;
    bars.how.left = bars.how.right = `${SIDE_NAV_BAR_BAND * 100}% of the screen width (landscape), at least ${MIN_BAR_BAND}: the observation shows no navigation bar`;
  }
  return bars;
}

/** The bar `p` is in, or undefined. */
function barAt(p: Point, bars: SystemBars): Edge | undefined {
  if (p.y < bars.top) return 'top';
  if (p.y >= bars.bottom) return 'bottom';
  if (p.x < bars.left) return 'left';
  if (p.x >= bars.right) return 'right';
  return undefined;
}

/**
 * `p` (the tap point of `target`) moved into the part of the target outside the system bars, when
 * it is in a bar and that part is at least 4 units each way (the middle of the part, on each axis
 * `p` is outside it); else `p` (checkSystemBars refuses it). Refused (HostRefusal) when what a touch
 * at the moved point lands on in `obs` (elementAt) is neither the target nor inside it: another
 * element covers that part of it. The refusal quotes that element with its text masked by `scrub`
 * before it is cut (formatNode).
 */
export function intoSafeArea(p: Point, target: UiNode, bars: SystemBars, obs: Observation, scrub: (text: string) => string): Point {
  if (barAt(p, bars) === undefined) return p;
  const { bounds } = target;
  const x0 = Math.max(bounds.x, bars.left);
  const x1 = Math.min(bounds.x + bounds.width, bars.right);
  const y0 = Math.max(bounds.y, bars.top);
  const y1 = Math.min(bounds.y + bounds.height, bars.bottom);
  if (x1 - x0 < 4 || y1 - y0 < 4) return p;
  const moved = { x: p.x >= x0 && p.x < x1 ? p.x : Math.round((x0 + x1) / 2), y: p.y >= y0 && p.y < y1 ? p.y : Math.round((y0 + y1) / 2) };
  const hit = elementAt(moved, obs);
  if (!hit || !lineage(hit, obs).some((n) => n.index === target.index)) {
    throw new HostRefusal(
      `element [${target.index}]'s tap point (${Math.round(p.x)}, ${Math.round(p.y)}) is in a system bar, and where it reaches out of the bars, ` +
        `at (${moved.x}, ${moved.y}), a touch lands on ${hit ? formatNode(hit, 'grounder', scrub) : 'no element'}, not on it; nothing was done: ` +
        'aim inside the app\'s content',
    );
  }
  return moved;
}

/**
 * Where a pinch's two fingers go: on a horizontal line through the centre, up to 90% of the way to
 * the nearest edge (at least 20 units), as the Android driver places them. (XCUITest pinches the
 * element under the centre, inside it.)
 */
function pinchFingers(center: Point, screen: { width: number; height: number }): Point[] {
  const r = Math.max(20, 0.9 * Math.min(center.x, screen.width - center.x - 1, center.y, screen.height - center.y - 1));
  return [{ x: center.x - r, y: center.y }, { x: center.x + r, y: center.y }];
}

/** Every point a device action touches first: a tap's or long press's, a swipe's or drag's start, a pinch's centre and fingers. */
function touchPoints(step: StepAction, screen: { width: number; height: number }): { what: string; point: Point }[] {
  switch (step.type) {
    case 'tap': return [{ what: (step.repeat ?? 1) > 1 ? `a tap (x${step.repeat})` : 'a tap', point: step.target }];
    case 'long_press': return [{ what: 'a long press', point: step.target }];
    case 'swipe': case 'drag': return [{ what: `a ${step.type} starting`, point: step.from }];
    case 'pinch': return [{ what: 'a pinch centred', point: step.center }, ...pinchFingers(step.center, screen).map((point) => ({ what: 'a pinch finger', point }))];
    default: return [];
  }
}

/**
 * Refuse an action any of whose touch points (touchPoints: taps, long presses, the start of a
 * swipe or drag, a pinch's centre and fingers; input_text's tap on its field) lies in the system
 * bars (systemBars): from there the system opens the notification shade or quick settings, or goes
 * home or to the app switcher, outside the app. Allowed with the user's leave-app opt-in.
 */
export function checkSystemBars(steps: readonly StepAction[], obs: Observation, policy: ActionPolicy, platform: Platform): void {
  if (policy.allowLeaveApp) return;
  const touches = steps.flatMap((s) => touchPoints(s, screenSize(obs) ?? { width: 0, height: 0 }));
  if (touches.length === 0) return;
  const bars = systemBars(obs, platform);
  if (!bars) throw new HostRefusal(`the screen size is unknown, so ${touches[0]!.what} cannot be checked against the system bars; call observe_device again`);
  const optIn = 'nothing was done; aim inside the app\'s content (leaving the app needs the user\'s opt-in, allow: leave-app in the user-level config)';
  for (const { what, point } of touches) {
    const edge = barAt(point, bars);
    if (edge === undefined) continue;
    const at = `${what} at (${Math.round(point.x)}, ${Math.round(point.y)})`;
    const where =
      edge === 'top' ? `the status bar (above y=${bars.top}: ${bars.how.top}), where a drag opens the notification shade or quick settings`
      : edge === 'bottom' ? `the navigation bar or home indicator (from y=${bars.bottom}: ${bars.how.bottom}), where a touch goes home or to the app switcher`
      : edge === 'left' ? `the navigation bar (left of x=${bars.left}: ${bars.how.left}), where a touch goes home or to the app switcher`
      : `the navigation bar (from x=${bars.right}: ${bars.how.right}), where a touch goes home or to the app switcher`;
    throw new HostRefusal(`${at} is in ${where}; ${optIn}`);
  }
}

/**
 * Android: let the driver's app lock admit this deep link's scheme (http and https always are),
 * so a deep link the policy allowed still opens in the session's app only (`-p`). A scheme that
 * leaves the app (intent:, market:, tel:, ...) cannot be admitted: the device action fails.
 */
function admitScheme(session: HostSession, url: string): void {
  const locked = session.locked;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase();
  if (!locked || !scheme || scheme === 'http' || scheme === 'https' || locked.schemes.has(scheme)) return;
  session.driver.setLockedPackage?.(locked.appId, { allowedSchemes: [...locked.schemes, scheme] });
  locked.schemes.add(scheme);
}

/** The ActionPolicy of a session: the planner's default (flashPolicy) with the user's opt-ins. */
export function hostPolicy(appIds: readonly string[], allow: HostAllow): ActionPolicy {
  return { ...allow, appIds: [...appIds] };
}

/**
 * The host action as the planner's ActionIntent (validated by its schema), and its host targets in
 * targetsOf order. An index target becomes `{ description: 'element [i]', index: i }`, a point
 * `{ description: 'point (x, y)', index: null }`.
 */
export function toIntent(action: HostAction): { intent: ActionIntent; targets: HostTarget[] } {
  const raw: Record<string, unknown> = { ...action };
  for (const key of ['target', 'to'] as const) {
    const t = action[key];
    if (t === undefined || t === null) continue;
    raw[key] = 'index' in t ? { description: `element [${t.index}]`, index: t.index } : { description: `point (${t.x}, ${t.y})`, index: null };
  }
  const parsed = ActionIntent.safeParse(raw);
  // What the per-type rule (hostAction) lets through and the planner's schema still refuses: its checks across a list's entries.
  if (!parsed.success) throw invalidAction(action.type as ActionIntentType, issueText(parsed.error.issues));
  const intent = parsed.data;
  const targets = intent.type === 'drag' ? [action.target!, action.to!] : action.target ? [action.target] : [];
  return { intent, targets };
}

/** One line for a performed device action: its type and fields, points rounded. */
export function describeAction(action: StepAction): string {
  const { type, ...rest } = action;
  const fields = Object.entries(rest).map(([key, value]) => `${key}=${JSON.stringify(roundPoints(value))}`);
  return fields.length ? `${type} ${fields.join(' ')}` : type;
}

function roundPoints(value: unknown): unknown {
  if (typeof value === 'number') return Math.round(value * 100) / 100;
  if (Array.isArray(value)) return value.map(roundPoints);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, roundPoints(v)]));
  return value;
}
