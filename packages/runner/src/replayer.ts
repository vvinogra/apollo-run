import { setTimeout as sleep } from 'node:timers/promises';
import {
  deviceActionCount,
  flashPolicy,
  policyViolation,
  screenSize,
  screenshotHash,
  selectorOf,
  untilAborted,
  type ActionIntent,
  type ActionPolicy,
  type FlashEvent,
  type ResolvedAction,
  type StepAction,
} from '@appolo/agent';
import type { Driver, DriverAction, Observation, Point, StableObservation, UiNode } from '@appolo/devices';
import { centreOf, refind, sameScreen, scalePoint, type CachedAction, type CachedStep, type Screen } from '@appolo/replay';
import { containsSecretPlaceholder } from '@appolo/spec';

/**
 * The replayer (openspec/changes/add-replay-cache, task 1.3): performs a cached step's actions on
 * the device with no model call. Before each action the screen is observed (stable, like the live
 * loop) and the action is rebuilt for it:
 *
 *   - every cached action must be one the live planner could have produced (`cachedActionProblem`:
 *     its type, the intents' value ranges, no `launch_app` permissions or args, nothing the live
 *     policy refuses such as `clearState`), or it is a miss before anything is sent;
 *   - an observation the driver did not see settle (`stable: false`) before an action that targets
 *     a point is a miss: the screen may still be moving under the recorded target;
 *   - an action with a selector (tap, long press, the tap that focuses a field, drag source, pinch
 *     centre, swipe container) re-finds its target among the live nodes the live agent could act on
 *     (`refind`: visible, non-zero size, centre on screen; id, text and label must all match; index,
 *     then the recorded point, break a tie; an id-only selector must contain the recorded point) and
 *     acts on the live node's centre; a swipe in a container keeps its scaled points and must start
 *     inside it;
 *   - a selector-less tap, long press, drag or pinch replays at its raw coordinates only when the
 *     entry's stored screen equals the live one (both known); every point sent lies on the live screen;
 *   - a swipe is scaled from the stored screen to the live one (both must be known);
 *   - `input_text` and `deep_link` keep their `${secrets.x}` placeholders in events and in the
 *     replayed record; `resolve` (the vault, scoped to the test's declared secrets) fills them in
 *     only for the action handed to `driver.perform`;
 *   - the live agent's action policy applies (`flashPolicy` of the test's app ids, `policyViolation`)
 *     and its outside-app rule: while the foreground app is not a test app, only `launch_app` of
 *     one may follow, and the step cannot end outside the app.
 *
 * Any of these failing is a miss: the replay stops there (nothing more is sent) and the caller runs
 * the step live from the current screen. A driver failure is a miss too, marked `detoured`, since
 * part of the action may have run. Every observation and action is emitted through `onEvent`
 * (the caller scrubs and tags them as replayed). Never calls a model.
 */

export interface ReplayStepInput {
  entry: CachedStep;
  driver: Driver;
  signal: AbortSignal;
  /** Device actions the step may use; an entry needing more is a miss before anything is sent. */
  maxActions: number;
  /** The test's app ids (policy and outside-app rule). */
  appIds?: readonly string[];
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
  /** Passed to every `driver.waitForStable` (the step's own settings, as the live loop gets them). */
  stable?: { pollMs?: number; capMs?: number };
}

export type ReplayStepOutcome =
  | { kind: 'hit'; actions: ResolvedAction[]; used: number }
  | { kind: 'miss'; reason: string; actions: ResolvedAction[]; used: number; detoured: boolean }
  /** The signal fired: `actions` are those performed before it. */
  | { kind: 'aborted'; actions: ResolvedAction[]; used: number };

/** The live planner's limits (see ACTION_VARIANTS in @appolo/agent intents.ts). */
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
      return action.ms > 0 && action.ms <= MAX_WAIT_MS ? undefined : `wait of ${action.ms} ms is outside (0, ${MAX_WAIT_MS}]`;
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

/** Actions aimed at a point on the screen (they need a settled screen and an on-screen point). */
const POINTED = new Set<StepAction['type']>(['tap', 'long_press', 'swipe', 'drag', 'pinch']);

const textOf = (a: StepAction): string | undefined => (a.type === 'input_text' ? a.text : a.type === 'deep_link' ? a.url : undefined);

class Miss extends Error {
  constructor(message: string, readonly detoured = false) {
    super(message);
  }
}

/** Replay `input.entry` on the device. Resolves to a hit, a miss (with what was performed) or an abort; never rejects. */
export async function replayStep(input: ReplayStepInput): Promise<ReplayStepOutcome> {
  const { entry, driver, signal } = input;
  const policy = flashPolicy({ ...(input.appIds ? { appIds: input.appIds } : {}) });
  const allowed = policy.appIds ?? [];
  const actions: ResolvedAction[] = [];
  let used = 0;
  const stable = async (): Promise<Observation> => {
    signal.throwIfAborted();
    return untilAborted(driver.waitForStable({ ...input.stable, signal }), signal);
  };
  const outside = (obs: Observation): boolean => allowed.length > 0 && !allowed.includes(obs.foregroundApp);
  try {
    const needed = entry.actions.reduce((n, a) => n + deviceActionCount(a.action), 0);
    if (needed > input.maxActions) throw new Miss(`the cached step needs ${needed} device action(s) and ${input.maxActions} are left`);
    let obs = input.first ?? await stable();
    input.onEvent({ type: 'observe', observation: obs, hash: screenshotHash(obs) });
    for (const [i, cached] of entry.actions.entries()) {
      signal.throwIfAborted();
      const what = `action ${i + 1} (${cached.action.type})`;
      if (outside(obs) && !(cached.action.type === 'launch_app' && allowed.includes(cached.action.appId))) {
        throw new Miss(`${what}: the foreground app ${JSON.stringify(obs.foregroundApp)} is not a test app`);
      }
      const problem = cachedActionProblem(cached.action, policy);
      if (problem) throw new Miss(`${what}: ${problem}`);
      if (POINTED.has(cached.action.type) && (obs as Partial<StableObservation>).stable === false) {
        throw new Miss(`${what}: the screen did not settle before the action`);
      }
      const { action, node } = rebuild(cached, entry, obs, what);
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
      used += deviceActionCount(action);
      try {
        signal.throwIfAborted();
        if (action.type === 'wait') await sleep(action.ms, undefined, { signal });
        else await untilAborted(driver.perform(sent ?? action, signal), signal);
      } catch (err) {
        if (signal.aborted) throw err;
        // Part of the action may have reached the device: the step's path is in doubt.
        throw new Miss(`${what}: the driver failed (${err instanceof Error ? err.message : String(err)})`, true);
      }
      const before = screenshotHash(obs);
      obs = await stable();
      input.onEvent({ type: 'observe', observation: obs, hash: screenshotHash(obs) });
      const selector = node ? selectorOf(node, input.scrub) : undefined;
      actions.push({ action, ...(selector ? { selector } : {}), before, after: screenshotHash(obs) });
    }
    if (outside(obs)) throw new Miss(`the step ended outside the app under test (${JSON.stringify(obs.foregroundApp)} in the foreground)`);
    return { kind: 'hit', actions, used };
  } catch (err) {
    if (signal.aborted) return { kind: 'aborted', actions, used };
    if (err instanceof Miss) return { kind: 'miss', reason: err.message, actions, used, detoured: err.detoured };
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
  const find = (point?: Point): UiNode => {
    const found = refind(cached.selector!, obs.hierarchy, { screen: size, ...(point ? { point } : {}), sameScreen: same });
    if (!found.ok) throw new Miss(`${what}: ${found.reason}`);
    return found.node;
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
      const node = find(entry.screen && live ? scalePoint(a.target, entry.screen, live) : undefined);
      return { action: { ...a, target: centreOf(node) }, node };
    }
    case 'drag': {
      if (!cached.selector) {
        rawOnly();
        return { action: a };
      }
      const node = find(scaled(a.from));
      return { action: { ...a, from: centreOf(node), to: scaled(a.to) }, node };
    }
    case 'pinch': {
      if (!cached.selector) {
        rawOnly();
        return { action: a };
      }
      const node = find(scaled(a.center));
      return { action: { ...a, center: centreOf(node) }, node };
    }
    case 'swipe': {
      const action = { ...a, from: scaled(a.from), to: scaled(a.to) };
      if (!cached.selector) return { action };
      const node = find(action.from);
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
