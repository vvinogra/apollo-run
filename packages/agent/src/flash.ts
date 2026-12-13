// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by appolo-run.
// Source: packages/goal-executor/src/TestExecutor.ts (observe, plan, act loop; one history line per action)
// and src/ActionExecutor.ts (intent to device action).
// Changes: the action cap is required (no default; artemis flash ran unlimited by default); every planner turn
// yields an action or a verdict, and a turn that yields neither is an error that ends the step (artemis
// #217/#226 looped forever on no-tool turns); swipes are computed from a direction inside the screen instead of
// a grounded scroll; one AbortSignal reaches every observe, model call, device action and wait; an action
// policy built from the test's app ids is enforced on every planner turn, and leaving the app fails the step.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Usage } from '@appolo/providers';
import type { Driver, DriverAction, Observation, PermissionState, Platform, Point, UiNode } from '@appolo/devices';
import type { ResolvedAction, Selector, StepResult, StepAction } from './index.js';
import { targetsOf, type ActionIntent, type TargetRef } from './intents.js';
import { formatObservation, screenSize, type ObservationLimits, type Scrub } from './observation.js';
import { plan, PolicyViolationError, type ActionPolicy, type PlannerDecision, type PlanResult, type StructuredLlm } from './planner.js';
import { ground, toGrounding, type Grounding } from './grounder.js';
import { GroundingError, type ScreenSize } from './grounding-converter.js';

/** Fraction of the scrolled region kept clear at each end of a swipe, so it never starts on a system edge. */
export const SWIPE_MARGIN = 0.2;
/** Pixels kept clear of the screen edge by every computed point. */
export const EDGE_INSET = 8;

/** Where a target was found: the grounder's answer, or the planner's own index resolved without a model call. */
export type TargetGrounding = Grounding | { kind: 'planner-index'; point: Point; index: number; node: UiNode };

const located = (g: TargetGrounding): Point => {
  if (g.kind === 'not_found') throw new GroundingError('not-found', `target not found: ${g.reason}`);
  return g.point;
};

const nodeOf = (g: TargetGrounding | undefined): UiNode | undefined =>
  g && (g.kind === 'element' || g.kind === 'planner-index') ? g.node : undefined;

function requireScreen(observation: Observation): ScreenSize {
  const screen = screenSize(observation);
  if (!screen) throw new GroundingError('no-screen-size', 'this action needs the screen size and the observation has none');
  return screen;
}

const clamp = (v: number, lo: number, hi: number): number => Math.round(Math.min(hi, Math.max(lo, v)));

function clampToScreen(p: Point, screen: ScreenSize): Point {
  return { x: clamp(p.x, EDGE_INSET, screen.width - 1 - EDGE_INSET), y: clamp(p.y, EDGE_INSET, screen.height - 1 - EDGE_INSET) };
}

/**
 * Swipe points for a direction of finger movement inside `region` (a scroll container, or the
 * whole screen): from 80% to 20% along the axis, centered across it, clamped inside the screen.
 */
export function swipePoints(direction: 'up' | 'down' | 'left' | 'right', screen: ScreenSize, region?: UiNode['bounds']): { from: Point; to: Point } {
  const r = region && region.width > 0 && region.height > 0 ? region : { x: 0, y: 0, width: screen.width, height: screen.height };
  const near = (start: number, size: number) => start + size * SWIPE_MARGIN;
  const far = (start: number, size: number) => start + size * (1 - SWIPE_MARGIN);
  const cx = r.x + r.width / 2;
  const cy = r.y + r.height / 2;
  const pair = (() => {
    switch (direction) {
      case 'up': return { from: { x: cx, y: far(r.y, r.height) }, to: { x: cx, y: near(r.y, r.height) } };
      case 'down': return { from: { x: cx, y: near(r.y, r.height) }, to: { x: cx, y: far(r.y, r.height) } };
      case 'left': return { from: { x: far(r.x, r.width), y: cy }, to: { x: near(r.x, r.width), y: cy } };
      case 'right': return { from: { x: near(r.x, r.width), y: cy }, to: { x: far(r.x, r.width), y: cy } };
    }
  })();
  return { from: clampToScreen(pair.from, screen), to: clampToScreen(pair.to, screen) };
}

type PermissionsIntent = Extract<ActionIntent, { type: 'set_permissions' }>;
type PermissionsAction = Extract<DriverAction, { type: 'set_permissions' }>;

// Compile-time guard: the intent and the driver action agree on everything but the permissions shape,
// and the intent's states are exactly the driver's PermissionState. Either side drifting fails the build.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type AssertTrue<T extends true> = T;
export type _PermissionsFieldsMatch = AssertTrue<Equal<Omit<PermissionsIntent, 'permissions'>, Omit<PermissionsAction, 'permissions'>>>;
export type _PermissionStatesMatch = AssertTrue<Equal<PermissionsIntent['permissions'][number]['state'], PermissionState>>;

/**
 * The planner's `set_permissions` list (an array, so the JSON schema stays closed) as the driver's
 * object keyed by permission. The schema already refuses duplicate names.
 */
export function permissionsAction(intent: PermissionsIntent): PermissionsAction {
  const permissions: Record<string, PermissionState> = {};
  for (const { permission, state } of intent.permissions) permissions[permission.trim()] = state;
  return { type: 'set_permissions', appId: intent.appId, permissions };
}

/**
 * Turn a planner intent plus the groundings of its targets (in `targetsOf(intent)` order) into
 * the actions to perform, in order. Usually one; `input_text` with a target taps the field first.
 * Throws GroundingError when a needed target was not found or the screen size is unknown.
 */
export function intentToAction(intent: ActionIntent, grounding: readonly TargetGrounding[], observation: Observation): StepAction[] {
  const point = (i: number): Point => {
    const g = grounding[i];
    if (!g) throw new GroundingError('not-found', `no grounding for target ${i + 1} of ${intent.type}`);
    return located(g);
  };
  switch (intent.type) {
    case 'tap': return [{ type: 'tap', target: point(0), ...(intent.repeat !== undefined ? { repeat: intent.repeat } : {}) }];
    case 'long_press': return [{ type: 'long_press', target: point(0), ...(intent.durationMs !== undefined ? { durationMs: intent.durationMs } : {}) }];
    case 'input_text': {
      const type: DriverAction = { type: 'input_text', text: intent.text, ...(intent.clear !== undefined ? { clear: intent.clear } : {}) };
      return intent.target ? [{ type: 'tap', target: point(0) }, type] : [type];
    }
    case 'erase_text': return [{ type: 'erase_text', ...(intent.count !== undefined ? { count: intent.count } : {}) }];
    case 'swipe': {
      const screen = requireScreen(observation);
      const region = nodeOf(grounding[0])?.bounds;
      return [{ type: 'swipe', ...swipePoints(intent.direction, screen, region) }];
    }
    case 'drag': return [{ type: 'drag', from: point(0), to: point(1) }];
    case 'pinch': {
      const screen = requireScreen(observation);
      const center = intent.target ? point(0) : { x: screen.width / 2, y: screen.height / 2 };
      return [{ type: 'pinch', center: clampToScreen(center, screen), scale: intent.scale }];
    }
    case 'wait': return [{ type: 'wait', ms: Math.round(intent.seconds * 1000) }];
    case 'set_permissions': return [permissionsAction(intent)];
    // Pass-through: the intent already is the driver action (checked by the return type).
    case 'back': case 'home': case 'hide_keyboard': case 'press_key': case 'rotate': case 'deep_link':
    case 'launch_app': case 'kill_app': case 'set_location': case 'set_appearance': case 'set_locale':
      return [intent];
  }
}

/** Selector that lets replay find the grounded element again. */
export function selectorOf(node: UiNode): Selector {
  return {
    ...(node.id ? { id: node.id } : {}),
    ...(node.text ? { text: node.text } : {}),
    ...(node.label ? { label: node.label } : {}),
    role: node.role,
    index: node.index,
  };
}

export const screenshotHash = (obs: Observation): string => createHash('sha256').update(obs.screenshot).digest('hex');

export type FlashEvent =
  | { type: 'observe'; observation: Observation; hash: string }
  | { type: 'plan'; decision: PlannerDecision; modelId: string }
  | { type: 'ground'; target: TargetRef; grounding: TargetGrounding }
  | { type: 'act'; action: StepAction }
  | { type: 'action-failed'; intent: ActionIntent; error: string }
  | { type: 'policy-violation'; decision: PlannerDecision; violation: string };

export interface FlashStepInput {
  goal: string;
  driver: Driver;
  llm: StructuredLlm;
  signal: AbortSignal;
  /** Most device actions in this step. Required: there is no unlimited default. */
  maxActions: number;
  /**
   * The app ids of the test (the app under test first). They are the only apps `launch_app`,
   * `kill_app` and `set_permissions` may name, and, when not empty, the foreground app must be one
   * of them after every action (unless `allow.leaveApp`).
   */
  appIds?: readonly string[];
  /** Opt-ins beyond the app under test; everything here defaults to denied. See ActionPolicy. */
  allow?: Omit<ActionPolicy, 'appIds'>;
  scrub?: Scrub;
  platform?: Platform;
  limits?: ObservationLimits;
  testId?: string;
  step?: string;
  onEvent?: (event: FlashEvent) => void;
  /** Passed to `driver.waitForStable`. */
  stable?: { pollMs?: number; capMs?: number };
}

/**
 * The ActionPolicy the Flash loop passes to every plan() call: only the test's app ids, and deep
 * links, set_permissions, clearState, leaving the app and device settings denied unless opted in.
 */
export function flashPolicy(input: Pick<FlashStepInput, 'appIds' | 'allow'>): ActionPolicy {
  return { ...input.allow, appIds: [...(input.appIds ?? [])] };
}

const zeroUsage = (): StepResult['usage'] => ({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
const add = (total: StepResult['usage'], u: Usage): void => {
  total.inputTokens += u.inputTokens;
  total.outputTokens += u.outputTokens;
  total.costUsd += u.costUsd;
};

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** One compact history line for the planner: what was done and how it went. */
function historyLine(intent: ActionIntent, result: string): string {
  const target = targetsOf(intent).map((t) => t.description).join(' -> ');
  const detail = intent.type === 'swipe' ? ` ${intent.direction}` : intent.type === 'input_text' ? ` ${JSON.stringify(intent.text)}` : '';
  return `${intent.type}${detail}${target ? ` on ${target}` : ''} -> ${result}`;
}

/**
 * Locate every target of an intent. The grounder is skipped when the intent has no target, or
 * when the planner named an index that was in the element list shown to it (that node is used
 * directly; the planner already matched it against the same observation).
 */
async function groundTargets(intent: ActionIntent, observation: Observation, input: FlashStepInput, usage: StepResult['usage']): Promise<TargetGrounding[]> {
  const targets = targetsOf(intent);
  if (targets.length === 0) return [];
  const plannerListed = formatObservation(observation, {
    mode: 'planner',
    ...(input.scrub ? { scrub: input.scrub } : {}),
    ...(input.limits ? { limits: input.limits } : {}),
    ...(input.platform ? { platform: input.platform } : {}),
  }).listed;
  const out: TargetGrounding[] = [];
  for (const target of targets) {
    const listed = target.index != null && Number.isInteger(target.index) ? plannerListed.get(target.index) : undefined;
    let g: TargetGrounding;
    if (listed && listed.bounds.width > 0 && listed.bounds.height > 0) {
      // Same point rules as a grounder index answer: centre of the visible part, off-screen is a GroundingError.
      const el = toGrounding({ reason: 'planner index', result: { status: 'index', index: listed.index } }, observation, plannerListed);
      if (el.kind !== 'element') throw new GroundingError('not-found', `element [${listed.index}] could not be resolved`);
      g = { kind: 'planner-index', point: el.point, index: el.index, node: el.node };
    } else {
      const res = await ground({
        llm: input.llm,
        intent: { ...target, action: intent.type },
        observation,
        signal: input.signal,
        ...(input.platform ? { platform: input.platform } : {}),
        ...(input.scrub ? { scrub: input.scrub } : {}),
        ...(input.limits ? { limits: input.limits } : {}),
        ...(input.testId !== undefined ? { testId: input.testId } : {}),
        ...(input.step !== undefined ? { step: input.step } : {}),
      });
      add(usage, res.usage);
      g = res;
    }
    input.onEvent?.({ type: 'ground', target, grounding: g });
    out.push(g);
  }
  return out;
}

/**
 * The Flash profile: observe, plan, ground if needed, act, until the planner gives a verdict or
 * `maxActions` actions were performed. After the last allowed action the planner still gets one
 * turn to judge the final screen; if it wants to act again the step fails with `max actions`.
 *
 * A planner or model error ends the step with status `error` (never retried here: plan() already
 * ran the providers repair retry). A target that cannot be located or a device action that fails
 * is recorded in the history and counts as an action, so the planner can try something else.
 */
export async function runFlashStep(input: FlashStepInput): Promise<StepResult> {
  const { goal, driver, llm, signal, maxActions } = input;
  if (!Number.isInteger(maxActions) || maxActions < 1) throw new RangeError(`maxActions must be a positive integer, got ${maxActions}`);
  const policy = flashPolicy(input);
  const allowedApps = policy.appIds ?? [];
  const usage = zeroUsage();
  const actions: ResolvedAction[] = [];
  const history: string[] = [];
  const result = (status: StepResult['status'], reason: string): StepResult => ({ status, reason, actions, usage });
  // TODO(add-agent-loop 1.6): no-progress guard (same hash or identical action N times -> stuck).
  // TODO(add-agent-loop 1.5): compress history once prompts approach the token budget.
  let attempted = 0;
  let previous: Observation | undefined;
  try {
    signal.throwIfAborted();
    let current: Observation = await driver.waitForStable({ ...input.stable, signal });
    for (;;) {
      const before = screenshotHash(current);
      input.onEvent?.({ type: 'observe', observation: current, hash: before });
      let planned: PlanResult;
      try {
        planned = await plan({
          llm, goal, history, observation: current, signal, policy,
          ...(previous ? { previousObservation: previous } : {}),
          ...(input.platform ? { platform: input.platform } : {}),
          ...(input.scrub ? { scrub: input.scrub } : {}),
          ...(input.limits ? { limits: input.limits } : {}),
          ...(input.testId !== undefined ? { testId: input.testId } : {}),
          ...(input.step !== undefined ? { step: input.step } : {}),
        });
      } catch (err) {
        if (!(err instanceof PolicyViolationError)) throw err;
        // The call was made and charged to the client's meter; the step reports its usage too.
        add(usage, err.result.usage);
        input.onEvent?.({ type: 'policy-violation', decision: err.decision, violation: err.violation });
        return result('error', err.message);
      }
      add(usage, planned.usage);
      input.onEvent?.({ type: 'plan', decision: planned.decision, modelId: planned.modelId });
      const d = planned.decision.decision;
      // TODO(add-agent-loop 1.4): in pro, the verdict comes from the verifier, not the planner.
      if (d.status === 'done') return result('passed', d.reason);
      if (d.status === 'failed') return result('failed', d.reason);
      if (attempted >= maxActions) return result('failed', `max actions (${maxActions}) reached without completing the goal`);
      attempted++;
      signal.throwIfAborted();

      const intent = d.action;
      let steps: StepAction[];
      let groundings: TargetGrounding[];
      try {
        // TODO(add-agent-loop 1.3): in pro, validate the target still exists before acting.
        groundings = await groundTargets(intent, current, input, usage);
        steps = intentToAction(intent, groundings, current);
      } catch (err) {
        if (!(err instanceof GroundingError)) throw err;
        history.push(historyLine(intent, `FAILED: ${err.message}`));
        input.onEvent?.({ type: 'action-failed', intent, error: err.message });
        continue; // same screen: plan again
      }
      const node = nodeOf(groundings[0]);
      const done: StepAction[] = [];
      let failure: string | undefined;
      for (const action of steps) {
        input.onEvent?.({ type: 'act', action });
        try {
          if (action.type === 'wait') await sleep(action.ms, undefined, { signal });
          else await driver.perform(action, signal);
          done.push(action);
        } catch (err) {
          if (signal.aborted) throw err;
          failure = message(err);
          input.onEvent?.({ type: 'action-failed', intent, error: failure });
          break;
        }
      }
      previous = current;
      current = await driver.waitForStable({ ...input.stable, signal });
      const after = screenshotHash(current);
      for (const action of done) {
        // The grounded node is the target of the first action (the tap that focuses a field, the drag source...).
        const selector = node && action === done[0] && action.type !== 'input_text' ? selectorOf(node) : undefined;
        actions.push({ action, ...(selector ? { selector } : {}), before, after });
      }
      history.push(historyLine(intent, failure ? `FAILED: ${failure}` : before === after ? 'done, screen unchanged' : 'done'));
      // A hostile screen or a wrong tap can leave the app under test; the step must not go on elsewhere.
      if (!policy.allowLeaveApp && allowedApps.length > 0 && current.foregroundApp && !allowedApps.includes(current.foregroundApp)) {
        return result('failed', `left the app under test: ${JSON.stringify(current.foregroundApp)} is in the foreground after ${intent.type} (allowed: ${allowedApps.join(', ')})`);
      }
    }
  } catch (err) {
    if (signal.aborted) return result('error', 'aborted');
    return result('error', message(err));
  }
}
