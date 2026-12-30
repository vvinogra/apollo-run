import { setTimeout as sleep } from 'node:timers/promises';
import {
  actionCost,
  actionsCost,
  changesOnlyPixels,
  screensAfter,
  flashPolicy,
  policyViolation,
  screenFingerprint,
  screenSize,
  screenshotHash,
  selectorOf,
  untilAborted,
  type ActionIntent,
  type ActionPolicy,
  type ActionScreens,
  type FlashEvent,
  type ResolvedAction,
  type StepAction,
} from '@apollo-run/agent';
import { frontApp, type Driver, type DriverAction, type Observation, type PerformResult, type Point, type StableObservation, type UiNode } from '@apollo-run/devices';
import { refind, sameScreen, scalePoint, type CachedAction, type CachedStep, type Screen } from '@apollo-run/replay';
import { containsSecretPlaceholder } from '@apollo-run/spec';
import { systemClock, type Clock } from './budget.js';

/**
 * The replayer (openspec/specs/replay-cache, "Replay without LLM"; task 1.3 of the archived change
 * openspec/changes/archive/2026-12-13-add-replay-cache): performs a cached step's actions on the
 * device with no model call. Before each action the screen is observed (stable, like the live
 * loop) and the action is rebuilt for it:
 *
 *   - every cached action must be one the live planner could have produced (`cachedActionProblem`:
 *     its type, the intents' value ranges, no `launch_app` permissions or args, nothing the live
 *     policy refuses such as `clearState`), or it is a miss before anything is sent;
 *   - an observation the driver did not see settle (`stable: false`) before an action that targets
 *     a point is not a miss by itself (a spinner or an animation elsewhere never settles): the screen
 *     is observed once more and the action is rebuilt on both observations. One with a selector
 *     needs the re-found node's bounds unchanged between the two (moved or gone: a miss); one with
 *     no selector has nothing to check, so the second observation must have settled;
 *   - an action with a selector (tap, long press, the tap that focuses a field, drag source, pinch
 *     centre, swipe container) re-finds its target among the live nodes the live agent could act on
 *     (`refind`: visible, at least 4x4 of it on the screen as the live grounder requires; id, text,
 *     label and hint must all match; index, then the recorded point, break a tie; a selector with no
 *     text or label (an id, a hint or both: shared by list rows and the fields of one template) must
 *     contain the recorded point, and among several matches a hint with no text or label needs the
 *     one at the stored index that holds the point). A tap, long press, drag source or pinch acts on the centre of the node's bounds clipped
 *     to the screen (`visibleCentre`, as the live grounder taps); a swipe in a container (which may
 *     run past the screen edge) keeps its scaled points and must start inside it;
 *   - a selector-less tap, long press, drag or pinch replays at its raw coordinates only when the
 *     entry's stored screen equals the live one (both known); every point sent lies on the live screen;
 *   - a swipe is scaled from the stored screen to the live one (both must be known);
 *   - `input_text` and `deep_link` keep their `${secrets.x}` placeholders in events and in the
 *     replayed record; `resolve` (the vault, scoped to the test's declared secrets) fills them in
 *     only for the action handed to `driver.perform`;
 *   - the live agent's action policy applies (`flashPolicy` of the test's app ids, `policyViolation`)
 *     with only `leaveApp` opted in. While the foreground app is not a test app, only `launch_app`
 *     of one may follow; with `leaveApp` other actions may too, but one aimed at a point needs a
 *     selector. Either way a replay that ends outside the app is a miss: the cached path cannot
 *     tell a step that belongs there from a crash to the home screen, so the live agent judges it.
 *
 * Any of these failing is a miss: the replay stops there (nothing more is sent) and the caller runs
 * the step live from the current screen. A driver failure is a miss too, marked `detoured`, since
 * part of the action may have run. So is typing or a key that the driver says nothing was seen to
 * take (`PerformResult.unseen`): it was sent, and only a look at the screen tells whether it had an
 * effect. Every observation and action is emitted through `onEvent` (the caller scrubs and tags them
 * as replayed). Never calls a model.
 */

export interface ReplayStepInput {
  entry: CachedStep;
  driver: Driver;
  signal: AbortSignal;
  /** Device actions the step may use; an entry needing more is a miss before anything is sent. */
  maxActions: number;
  /** The test's app ids (policy and outside-app rule). */
  appIds?: readonly string[];
  /** The test may leave its app (it does not set `stay_in_app`). Default false. */
  leaveApp?: boolean;
  /**
   * Fills `${secrets.x}` placeholders for the device; throws for a secret the test may not use.
   * Undefined (no vault): an action holding a placeholder is a miss.
   */
  resolve?: (text: string) => string;
  /** Masks secret values in selectors kept for the record (see `selectorOf`). */
  scrub?: (text: string) => string;
  /** The step's first observation, when the caller already took it (it is emitted, not taken again). */
  first?: Observation;
  onEvent: (event: FlashEvent) => void;
  /** Called after each replayed action with the screens around it (FlashStepInput.onActionScreens). */
  onActionScreens?: (screens: ActionScreens) => void;
  /** Passed to every `driver.waitForStable` (the step's own settings, as the live loop gets them). */
  stable?: { pollMs?: number; capMs?: number };
  /** Times the looks for a target that is not on the screen. Default the real clock. */
  clock?: Clock;
}

export type ReplayStepOutcome =
  | { kind: 'hit'; actions: ResolvedAction[]; used: number }
  /**
   * `unseen`: the last action performed is typing or a key that nothing was seen to take, and `note` is
   * what the driver said of it, for whoever takes the step over.
   */
  | { kind: 'miss'; reason: string; actions: ResolvedAction[]; used: number; detoured: boolean; unseen?: boolean; note?: string }
  /** The signal fired: `actions` are those performed before it. */
  | { kind: 'aborted'; actions: ResolvedAction[]; used: number };

/** The live planner's limits (see ACTION_VARIANTS in @apollo-run/agent intents.ts). */
const MAX_TAP_REPEAT = 10;
const MAX_LONG_PRESS_MS = 10_000;
const MAX_ERASE_COUNT = 500;
const MAX_WAIT_MS = 30_000;

const intIn = (v: number | undefined, min: number, max: number): boolean => v === undefined || (Number.isInteger(v) && v >= min && v <= max);
const filled = (v: string): boolean => v.trim().length > 0;

/**
 * Why the live planner could not have produced `action` (its intent schema and `intentToAction`),
 * or undefined. Cache files are untrusted input that drives a real device with no model in the
 * loop, so anything outside what the live agent emits is a miss: an unknown type, a value out of
 * the intents' ranges, fields no intent sets (`launch_app` permissions or args, a swipe or drag
 * duration), or an action the live policy refuses (`policyViolation`: other apps, `clearState`,
 * deep links, set_permissions, leaving the app, device settings unless allowed).
 */
export function cachedActionProblem(action: StepAction, policy: ActionPolicy): string | undefined {
  const a = action as StepAction & Record<string, unknown>;
  switch (action.type) {
    case 'tap':
      if (!intIn(action.repeat, 1, MAX_TAP_REPEAT)) return `repeat ${action.repeat} is outside 1-${MAX_TAP_REPEAT}`;
      break;
    case 'long_press':
      if (action.durationMs !== undefined && !(action.durationMs > 0 && action.durationMs <= MAX_LONG_PRESS_MS)) return `durationMs ${action.durationMs} is outside (0, ${MAX_LONG_PRESS_MS}]`;
      break;
    case 'erase_text':
      if (!intIn(action.count, 1, MAX_ERASE_COUNT)) return `count ${action.count} is outside 1-${MAX_ERASE_COUNT}`;
      break;
    case 'swipe':
    case 'drag':
      if (a.durationMs !== undefined) return `the live agent never sets a ${action.type} duration`;
      break;
    case 'pinch':
      if (!(Number.isFinite(action.scale) && action.scale > 0)) return `scale ${action.scale} is not positive`;
      break;
    case 'press_key':
      if (!filled(action.key)) return 'an empty key';
      break;
    case 'deep_link':
      if (!filled(action.url)) return 'an empty url';
      break;
    case 'launch_app':
      if (a.permissions !== undefined) return 'launch_app with permissions (the live agent never sets them)';
      if (a.args !== undefined) return 'launch_app with args (the live agent never sets them)';
      if (!filled(action.appId)) return 'an empty app id';
      break;
    case 'kill_app':
      if (!filled(action.appId)) return 'an empty app id';
      break;
    case 'set_location':
      if (!(action.lat >= -90 && action.lat <= 90 && action.lon >= -180 && action.lon <= 180)) return 'a location outside lat -90..90, lon -180..180';
      break;
    case 'set_locale':
      if (!filled(action.locale)) return 'an empty locale';
      break;
    case 'set_permissions':
      if (!filled(action.appId) || Object.keys(action.permissions).length === 0) return 'set_permissions with no app id or no permissions';
      break;
    case 'wait':
      return action.ms >= 0 && action.ms <= MAX_WAIT_MS ? undefined : `wait of ${action.ms} ms is outside 0-${MAX_WAIT_MS}`;
    case 'input_text':
    case 'back':
    case 'home':
    case 'hide_keyboard':
    case 'rotate':
    case 'set_appearance':
      break;
    default:
      return `the live agent cannot emit ${JSON.stringify((action as { type?: unknown }).type)}`;
  }
  // A cached action is a device action; the policy judges it by type and app id like a planner intent.
  const violation = policyViolation(action as unknown as ActionIntent, policy);
  return violation ? `refused by policy: ${violation}` : undefined;
}

/** Actions aimed at a point on the screen: on an unsettled screen their target must hold still between two observations. */
const POINTED = new Set<StepAction['type']>(['tap', 'long_press', 'swipe', 'drag', 'pinch']);

const unsettled = (obs: Observation): boolean => (obs as Partial<StableObservation>).stable === false;
const sameRect = (a: UiNode['bounds'], b: UiNode['bounds']): boolean => a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/** How long a cached target that is on no element is looked for again: a dialog can draw just after the screen settled. */
const ABSENT_TARGET_MS = 2_500;
const ABSENT_POLL_MS = 500;

const textOf = (a: StepAction): string | undefined => (a.type === 'input_text' ? a.text : a.type === 'deep_link' ? a.url : undefined);

class Miss extends Error {
  constructor(message: string, readonly detoured = false, readonly unseen = false, readonly note?: string) {
    super(message);
  }
}

/** The miss a later look may not repeat: nothing on the screen matched the selector. */
class AbsentTarget extends Miss {}

/** `ms` on `clock`, ended by the signal with its reason. */
function pause(clock: Clock, ms: number, signal: AbortSignal): Promise<void> {
  // A real clock's timers are unref'd: without this the process could exit mid-wait.
  const keepAlive = clock.real ? setInterval(() => {}, 2 ** 31 - 1) : undefined;
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const onAbort = (): void => { clock.clearTimeout(timer); reject(signal.reason); };
    const timer = clock.setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  }).finally(() => clearInterval(keepAlive));
}

/** Replay `input.entry` on the device. Resolves to a hit, a miss (with what was performed) or an abort; never rejects. */
export async function replayStep(input: ReplayStepInput): Promise<ReplayStepOutcome> {
  const { entry, driver, signal, clock = systemClock } = input;
  const policy = flashPolicy({ ...(input.appIds ? { appIds: input.appIds } : {}), ...(input.leaveApp ? { allow: { allowLeaveApp: true } } : {}) });
  const allowed = policy.appIds ?? [];
  const actions: ResolvedAction[] = [];
  /** What a later look looks back on (ReplayStepInput.onActionScreens). */
  let screens: ActionScreens | undefined;
  let used = 0;
  const stable = async (): Promise<Observation> => {
    signal.throwIfAborted();
    const started = Date.now();
    const obs = await untilAborted(driver.waitForStable({ ...input.stable, signal }), signal);
    input.onEvent({
      type: 'timing', phase: 'settle', ms: Date.now() - started,
      settle: { waitedMs: obs.waitedMs, polls: obs.polls, stable: obs.stable, ...(obs.observeMs !== undefined ? { observeMs: obs.observeMs } : {}) },
    });
    return obs;
  };
  const outside = (obs: Observation): boolean => allowed.length > 0 && !allowed.includes(frontApp(obs));
  try {
    const needed = actionsCost(entry.actions.map((a) => a.action));
    if (needed > input.maxActions) throw new Miss(`the cached step needs ${needed} action(s) and ${input.maxActions} are left`);
    let prev: StepAction | undefined;
    let obs = input.first ?? await stable();
    input.onEvent({ type: 'observe', observation: obs, hash: screenshotHash(obs) });
    for (const [i, cached] of entry.actions.entries()) {
      signal.throwIfAborted();
      const what = `action ${i + 1} (${cached.action.type})`;
      /** The action as `seen` takes it: a miss when the screen is not one it may be sent on. */
      const aim = (seen: Observation): ReturnType<typeof rebuild> => {
        if (outside(seen) && !(cached.action.type === 'launch_app' && allowed.includes(cached.action.appId))) {
          const app = `the foreground app ${JSON.stringify(frontApp(seen))} is not a test app`;
          if (!input.leaveApp) throw new Miss(`${what}: ${app}`);
          if (POINTED.has(cached.action.type) && !cached.selector) throw new Miss(`${what}: ${app} and the action has no selector`);
        }
        const problem = cachedActionProblem(cached.action, policy);
        if (problem) throw new Miss(`${what}: ${problem}`);
        return rebuild(cached, entry, seen, what);
      };
      let rebuilt: ReturnType<typeof rebuild>;
      try {
        rebuilt = aim(obs);
      } catch (err) {
        if (!(err instanceof AbsentTarget)) throw err;
        // Looked for again for a short while; the miss of the last look if it never shows.
        let miss = err;
        let found: ReturnType<typeof rebuild> | undefined;
        const until = clock.now() + ABSENT_TARGET_MS;
        while (!found && clock.now() < until) {
          await pause(clock, ABSENT_POLL_MS, signal);
          const seen = await stable();
          try {
            found = aim(seen);
            obs = seen;
          } catch (again) {
            if (!(again instanceof AbsentTarget)) throw again;
            miss = again;
          }
        }
        if (!found) throw miss;
        input.onEvent({ type: 'observe', observation: obs, hash: screenshotHash(obs) });
        rebuilt = found;
      }
      if (POINTED.has(cached.action.type) && unsettled(obs)) {
        // Not settled: look again; the target must hold still between the two observations.
        const again = await stable();
        input.onEvent({ type: 'observe', observation: again, hash: screenshotHash(again) });
        let second: ReturnType<typeof rebuild>;
        try {
          second = rebuild(cached, entry, again, what);
        } catch (err) {
          if (err instanceof Miss) throw new Miss(`${err.message} (on a second look at a screen that did not settle)`);
          throw err;
        }
        if (rebuilt.node) {
          if (!second.node || !sameRect(rebuilt.node.bounds, second.node.bounds)) {
            throw new Miss(`${what}: the screen did not settle and the target moved between two observations`);
          }
        } else if (unsettled(again)) {
          throw new Miss(`${what}: the screen did not settle before the action and the action has no selector to check it against`);
        }
        obs = again;
        rebuilt = second;
      }
      const { action, node } = rebuilt;
      let sent: DriverAction | undefined;
      const text = textOf(action);
      if (text !== undefined && action.type !== 'wait') {
        if (!input.resolve) {
          if (containsSecretPlaceholder(text)) throw new Miss(`${what}: a secret placeholder and no vault to resolve it`);
        } else {
          try {
            sent = withText(action, input.resolve(text));
          } catch (err) {
            throw new Miss(`${what}: its text could not be resolved (${err instanceof Error ? err.message : String(err)})`);
          }
        }
      }
      input.onEvent({ type: 'act', action });
      used += actionCost(action, prev);
      prev = action;
      const performStarted = Date.now();
      let done: PerformResult | void = undefined;
      try {
        signal.throwIfAborted();
        if (action.type === 'wait') await sleep(action.ms, undefined, { signal });
        else done = await untilAborted(driver.perform(sent ?? action, signal), signal);
        input.onEvent({ type: 'timing', phase: 'perform', ms: Date.now() - performStarted });
      } catch (err) {
        if (signal.aborted) throw err;
        // Part of the action may have reached the device: the step's path is in doubt.
        throw new Miss(`${what}: the driver failed (${err instanceof Error ? err.message : String(err)})`, true);
      }
      const actedOn = obs;
      const before = screenshotHash(actedOn);
      obs = await stable();
      input.onEvent({ type: 'observe', observation: obs, hash: screenshotHash(obs) });
      const changed = screenFingerprint(actedOn) !== screenFingerprint(obs) || (changesOnlyPixels(action) && before !== screenshotHash(obs));
      // As in the live loop: a wait adds to the screens of the action before it.
      screens = screensAfter(screens, { wait: action.type === 'wait', before: actedOn, after: obs, changed });
      if (screens) input.onActionScreens?.(screens);
      const selector = node ? selectorOf(node, input.scrub) : undefined;
      actions.push({ action, ...(selector ? { selector } : {}), before, after: screenshotHash(obs) });
      // The screen may have stopped taking keys since the recording, or the input may be one the app hides.
      if (done?.unseen) throw new Miss(`${what}: ${done.note}`, true, true, done.note);
    }
    if (outside(obs)) throw new Miss(`the step ended outside the app under test (${JSON.stringify(frontApp(obs))} in the foreground)`);
    return { kind: 'hit', actions, used };
  } catch (err) {
    if (signal.aborted) return { kind: 'aborted', actions, used };
    if (err instanceof Miss) return { kind: 'miss', reason: err.message, actions, used, detoured: err.detoured, ...(err.unseen ? { unseen: true } : {}), ...(err.note ? { note: err.note } : {}) };
    // An observation that failed (not an abort): the live loop takes over from here.
    return { kind: 'miss', reason: `replay failed: ${err instanceof Error ? err.message : String(err)}`, actions, used, detoured: false };
  }
}

function withText(action: DriverAction, text: string): DriverAction {
  if (action.type === 'input_text') return { ...action, text };
  if (action.type === 'deep_link') return { ...action, url: text };
  return action;
}

/**
 * The cached action rebuilt for the live screen, with the re-found node when it has a selector.
 * Every point it sends lies on the live screen (the live agent never taps outside it).
 */
function rebuild(cached: CachedAction, entry: CachedStep, obs: Observation, what: string): { action: StepAction; node?: UiNode } {
  const rebuilt = rebuildPoints(cached, entry, obs, what);
  const points = pointsOf(rebuilt.action);
  if (points.length) {
    const size = screenSize(obs);
    if (!size) throw new Miss(`${what}: the live screen size is unknown`);
    if (points.some((p) => !onScreen(p, size))) throw new Miss(`${what}: a point lies outside the ${size.width}x${size.height} screen`);
  }
  return rebuilt;
}

const onScreen = (p: Point, s: Screen): boolean => p.x >= 0 && p.y >= 0 && p.x < s.width && p.y < s.height;

function pointsOf(a: StepAction): Point[] {
  switch (a.type) {
    case 'tap': case 'long_press': return [a.target];
    case 'swipe': case 'drag': return [a.from, a.to];
    case 'pinch': return [a.center];
    default: return [];
  }
}

function rebuildPoints(cached: CachedAction, entry: CachedStep, obs: Observation, what: string): { action: StepAction; node?: UiNode } {
  const a = cached.action;
  const live = obs.screen;
  const same = sameScreen(entry.screen, live);
  const size = screenSize(obs);
  const scaled = (p: Point): Point => {
    if (!entry.screen || !live) throw new Miss(`${what}: the recorded or live screen size is unknown`);
    return scalePoint(p, entry.screen, live);
  };
  /** The re-found node and where an action aimed at it lands (its bounds' centre clipped to the screen). */
  const find = (point?: Point): { node: UiNode; at: Point } => {
    const found = refind(cached.selector!, obs.hierarchy, { screen: size, ...(point ? { point } : {}), sameScreen: same });
    if (!found.ok) throw new (found.absent ? AbsentTarget : Miss)(`${what}: ${found.reason}`);
    return { node: found.node, at: found.point };
  };
  const rawOnly = (): void => {
    if (!same) throw new Miss(`${what} has no selector and the screen differs from the recorded one (or is unknown)`);
  };
  switch (a.type) {
    case 'tap':
    case 'long_press': {
      if (!cached.selector) {
        rawOnly();
        return { action: a };
      }
      // No known screens: no recorded point, so an id-only selector misses (it needs that context).
      const { node, at } = find(entry.screen && live ? scalePoint(a.target, entry.screen, live) : undefined);
      return { action: { ...a, target: at }, node };
    }
    case 'drag': {
      if (!cached.selector) {
        rawOnly();
        return { action: a };
      }
      const { node, at } = find(scaled(a.from));
      return { action: { ...a, from: at, to: scaled(a.to) }, node };
    }
    case 'pinch': {
      if (!cached.selector) {
        rawOnly();
        return { action: a };
      }
      const { node, at } = find(scaled(a.center));
      return { action: { ...a, center: at }, node };
    }
    case 'swipe': {
      const action = { ...a, from: scaled(a.from), to: scaled(a.to) };
      if (!cached.selector) return { action };
      const { node } = find(action.from);
      const b = node.bounds;
      const p = action.from;
      if (!(p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height)) {
        throw new Miss(`${what}: the scaled swipe does not start inside the re-found container`);
      }
      return { action, node };
    }
    default:
      return { action: a };
  }
}
