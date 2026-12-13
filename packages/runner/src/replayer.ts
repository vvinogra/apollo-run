import { setTimeout as sleep } from 'node:timers/promises';
import {
  deviceActionCount,
  flashPolicy,
  policyViolation,
  screenshotHash,
  selectorOf,
  untilAborted,
  type ActionIntent,
  type FlashEvent,
  type ResolvedAction,
  type StepAction,
} from '@appolo/agent';
import type { Driver, DriverAction, Observation, Point, UiNode } from '@appolo/devices';
import { centreOf, refind, sameScreen, scalePoint, type CachedAction, type CachedStep } from '@appolo/replay';
import { containsSecretPlaceholder } from '@appolo/spec';

/**
 * The replayer (openspec/changes/add-replay-cache, task 1.3): performs a cached step's actions on
 * the device with no model call. Before each action the screen is observed (stable, like the live
 * loop) and the action is rebuilt for it:
 *
 *   - an action with a selector (tap, long press, the tap that focuses a field, drag source, pinch
 *     centre, swipe container) re-finds its target in the live hierarchy (`refind`: id, text and
 *     label must all match; index, then the recorded point, break a tie) and acts on the live
 *     node's centre; a swipe in a container keeps its scaled points and must start inside it;
 *   - a selector-less tap, long press, drag or pinch replays at its raw coordinates only when the
 *     entry's stored screen equals the live one (both known);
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
  stable?: { pollMs?: number; capMs?: number };
}

export type ReplayStepOutcome =
  | { kind: 'hit'; actions: ResolvedAction[]; used: number }
  | { kind: 'miss'; reason: string; actions: ResolvedAction[]; used: number; detoured: boolean }
  /** The signal fired: `actions` are those performed before it. */
  | { kind: 'aborted'; actions: ResolvedAction[]; used: number };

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
      // A cached action is a device action; the policy judges it by type and app id like a planner intent.
      const violation = cached.action.type === 'wait' ? undefined : policyViolation(cached.action as unknown as ActionIntent, policy);
      if (violation) throw new Miss(`${what} refused by policy: ${violation}`);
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

/** The cached action rebuilt for the live screen, with the re-found node when it has a selector. */
function rebuild(cached: CachedAction, entry: CachedStep, obs: Observation, what: string): { action: StepAction; node?: UiNode } {
  const a = cached.action;
  const live = obs.screen;
  const same = sameScreen(entry.screen, live);
  const scaled = (p: Point): Point => {
    if (!entry.screen || !live) throw new Miss(`${what}: the recorded or live screen size is unknown`);
    return scalePoint(p, entry.screen, live);
  };
  const find = (point?: Point): UiNode => {
    const found = refind(cached.selector!, obs.hierarchy, { ...(point ? { point } : {}), sameScreen: same });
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
