// Licensed under Apache-2.0. Modified by apollo-run.
// The observe, plan, act loop (one history line per action) and intent to device action.
// Changes: the action cap is required (no default); every planner turn
// yields an action or a verdict, and a turn that yields neither is an error that ends the step
// instead of looping forever; swipes are computed from a direction inside the screen instead of
// a grounded scroll; one AbortSignal reaches every observe, model call, device action and wait; an action
// policy built from the test's app ids is enforced on every planner turn, and outside the app only launch_app of a
// test app may follow; resolved secrets are redacted from device-side text.
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { LlmError, type Usage } from '@apollo-run/providers';
import { DriverNotReadyError, frontApp, type Driver, type DriverAction, type Observation, type PermissionState, type Platform, type Point, type UiNode } from '@apollo-run/devices';
import type { Profile, ResolvedAction, Selector, StepResult, StepAction } from './index.js';
import { targetsOf, type ActionIntent, type TargetRef } from './intents.js';
import { formatObservation, screenSize, type ObservationLimits, type Scrub } from './observation.js';
import { checkMaxBatch, decisionActions, keepsNotes, keepsNothing, plan, MAX_OBSERVE_WAITS, PolicyViolationError, type ActionPolicy, type ActionScreens, type EarlierSteps, type PlannerDecision, type PlanResult, type StructuredLlm } from './planner.js';
import { ground, toGrounding, type Grounding } from './grounder.js';
import { GroundingError, type ScreenSize } from './grounding-converter.js';
import { keyboardTop } from './keyboard.js';
import { validateTarget } from './validator.js';
import { verify, type VerifierAction } from './verifier.js';
import { checkContextOptions, fitGrounderPrompt, fitPlannerPrompt, fitVerifierPrompt, type ContextOptions, type ContextReduction, type HistoryTurn } from './context.js';
import { actionCost, actionsCost, changesOnlyPixels, deviceActionCount, elementFingerprint, NoProgressGuard, screenFingerprint, type ProgressOptions, type Stuck } from './progress.js';
import { MIN_SCRUBBABLE_SECRET_LENGTH } from '@apollo-run/spec';
import { scrubEvents, secretsForStep, type ScrubEventsOptions, type StepSecretsSource } from './secrets.js';

export { actionCost, actionsCost, deviceActionCount };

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
 * The least height above the keyboard of a region a swipe up or down still scrolls by (a shorter one
 * moves too little, or taps), and of one a swipe left or right runs through.
 */
export const minSwipeHeight = (screen: ScreenSize, direction: 'up' | 'down' | 'left' | 'right'): number =>
  direction === 'up' || direction === 'down' ? screen.height / 8 : screen.height / 40;

/**
 * The part of `region` above the keyboard's top edge `kb`, when the keyboard covers its lower part.
 * A swipe that starts or ends on a keyboard types (glide typing) or moves the cursor instead of
 * scrolling, so with a keyboard up a form is scrolled in the space above it. When the region reaches
 * under the keyboard and too little of it is above (minSwipeHeight), a GroundingError asks to hide
 * the keyboard first: nothing reaches the device.
 */
export function aboveKeyboard(
  region: UiNode['bounds'], kb: number | undefined, screen: ScreenSize, direction: 'up' | 'down' | 'left' | 'right' = 'up',
): UiNode['bounds'] {
  if (kb === undefined || region.y + region.height <= kb) return region;
  const left = kb - region.y;
  if (left < minSwipeHeight(screen, direction)) {
    throw new GroundingError('off-screen', `only ${Math.max(0, Math.round(left))} px of the swipe's target is above the keyboard: hide the keyboard first`);
  }
  return { ...region, height: left };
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

/**
 * A region for a swipe through a visually grounded point (no bounds known): half the screen in each
 * dimension, centred on `p` and shifted to lie inside the screen, so the swipe never starts at an edge.
 */
export function regionAround(p: Point, screen: ScreenSize): UiNode['bounds'] {
  const width = screen.width / 2;
  const height = screen.height / 2;
  const fit = (centre: number, size: number, total: number) => Math.min(total - size, Math.max(0, centre - size / 2));
  return { x: fit(p.x, width, screen.width), y: fit(p.y, height, screen.height), width, height };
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
      const kb = keyboardTop(observation.hierarchy, screen, observation.foregroundApp);
      if (!intent.target) {
        // Above a keyboard, the screen below the status bar's reach (a swipe down from near the
        // top edge would open the notification shade).
        const whole = kb === undefined
          ? undefined
          : { x: 0, y: Math.round(screen.height * SWIPE_MARGIN / 2), width: screen.width, height: kb - Math.round(screen.height * SWIPE_MARGIN / 2) };
        return [{ type: 'swipe', ...swipePoints(intent.direction, screen, whole) }];
      }
      // A named container that was not found is a failure, not a swipe of the whole screen.
      const at = point(0);
      const bounds = nodeOf(grounding[0])?.bounds;
      const region = bounds && bounds.width > 0 && bounds.height > 0 ? bounds : regionAround(at, screen);
      return [{ type: 'swipe', ...swipePoints(intent.direction, screen, aboveKeyboard(region, kb, screen, intent.direction)) }];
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
    case 'launch_app': case 'kill_app': case 'set_location': case 'set_appearance': case 'set_locale': case 'biometric': case 'set_network':
      return [intent];
  }
}

/**
 * Selector that lets replay find the grounded element again. An id, text, label, hint or role that
 * `scrub` changes holds a secret: it is left out (a scrubbed value would not match the screen on
 * replay anyway). The hint (a field's placeholder) is stored whenever the node has one, beside an id
 * or a text too, and only narrows replay's matches: like a resource id it is static per field
 * template (list rows and code boxes share it), so it never names an element: with no text or label,
 * replay needs the recorded point (`refind`). Some hints include the field's helper or error text, so they may
 * change with its state (an error shown after a failed submit): a changed hint usually makes replay
 * miss and run the step live, unless a twin field that kept the old hint lies under the recorded point.
 */
export function selectorOf(node: UiNode, scrub: Scrub = (t) => t): Selector {
  const keep = (t: string | undefined) => (t && scrub(t) === t ? t : undefined);
  const id = keep(node.id);
  const text = keep(node.text);
  const label = keep(node.label);
  const hint = keep(node.hint);
  const role = keep(node.role);
  return {
    ...(id ? { id } : {}),
    ...(text ? { text } : {}),
    ...(label ? { label } : {}),
    ...(hint ? { hint } : {}),
    ...(role ? { role } : {}),
    index: node.index,
  };
}

export const screenshotHash = (obs: Observation): string => createHash('sha256').update(obs.screenshot).digest('hex');

/**
 * Progress events. `observe` carries the raw observation (screenshot and hierarchy, not scrubbed):
 * a consumer that stores or shows it must scrub it itself. Likewise the nodes in `ground` and
 * `validate` groundings are raw hierarchy nodes; only the reasons in `validate` events (its
 * `reason` and `grounding.reason`) go through the step's scrub. In pro, the fresh observation
 * that validation took gets its own `observe` event when the action is computed on it. Actions
 * in `act` events still hold `${secrets.*}` placeholders, never the resolved values. Wrap a log or
 * report sink with scrubEvents (or pass FlashStepInput.secrets) to get every event deep-scrubbed.
 */
/**
 * Where an action's time went (the `timing` FlashEvent): `plan`, `ground` and `verify` are model
 * calls (`ground` only when the grounder was called), `validate` is pro's fresh observation and
 * check before acting, `perform` the device actions, `settle` the wait for a still screen and the
 * observation after it.
 */
export type TimingPhase = 'plan' | 'ground' | 'validate' | 'perform' | 'settle' | 'verify';

/** `settle` detail: how long the screen took to stop changing, and the observation after it. */
export interface SettleTiming { waitedMs: number; observeMs?: number; polls: number; stable: boolean }

/** Why an action failed (see the `action-failed` FlashEvent). */
export type ActionFailureCause = 'grounding' | 'validation' | 'policy' | 'foreground' | 'driver';

export type FlashEvent =
  | { type: 'observe'; observation: Observation; hash: string }
  | { type: 'plan'; decision: PlannerDecision; modelId: string }
  | { type: 'ground'; target: TargetRef; grounding: TargetGrounding }
  /** Pro only: the pre-action check of a grounded element against a fresh observation. */
  | { type: 'validate'; target: TargetRef; outcome: ValidateOutcome; reason?: string; grounding: TargetGrounding }
  | { type: 'act'; action: StepAction }
  /**
   * An action of the step's plan that did not go through. `cause` says how far it got:
   * `grounding` (no target could be resolved) and `validation` (the pre-action check could not
   * take a fresh observation) and `policy` (its text could not be resolved, e.g. an undeclared
   * secret) never reached the device; `foreground` means something else came in
   * front before it was performed (not performed, but the screen left the app under test);
   * `driver` means the driver refused, failed or timed out on it, so part of it may have run.
   */
  | { type: 'action-failed'; intent: ActionIntent; error: string; cause: ActionFailureCause }
  | { type: 'policy-violation'; decision: PlannerDecision; violation: string }
  | { type: 'stuck'; reason: string; noChange: number; repeats: number }
  /** Pro only: the independent verifier's verdict after the planner said done; reason and evidence scrubbed. */
  | { type: 'verify'; verdict: 'pass' | 'fail'; reason: string; evidence: string; modelId: string }
  /**
   * With `secrets`: an action typed text holding the value (or an encoded form) of a vault secret
   * the test does not declare, which `resolve` allowed (see secretsForStep). Names the secret, never the value.
   */
  | { type: 'secret-literal'; secret: string }
  /**
   * Once per value: `resolve` put a value shorter than MIN_SCRUBBABLE_SECRET_LENGTH into an
   * action, and it is not redacted from anything the step keeps or shows (see SecretRedactor).
   * Names the secret when the value came from a single `${secrets.x}` token, else only its length.
   */
  | ({ type: 'secret-too-short' } & ShortSecretInfo)
  /** A prompt was made smaller to fit the context budget (see FlashStepInput.context) before it was sent. */
  | ({ type: 'context'; role: 'planner' | 'grounder' | 'verifier' } & ContextReduction)
  /** How long a phase took, in wall-clock ms (see TimingPhase); after the phase, also when it failed. */
  | { type: 'timing'; phase: TimingPhase; ms: number; settle?: SettleTiming }
  /**
   * Batching (FlashStepInput.maxBatch): the planner gave `size` actions in one turn (sent once per such
   * turn, after its `plan` event), or the rest of a batch was dropped before `dropped` actions ran.
   */
  | { type: 'batch'; size: number }
  | { type: 'batch-dropped'; dropped: number; reason: string };

export interface FlashStepInput {
  goal: string;
  /** The outcome the test expects after the step, when it states one apart from the goal. Pro: shown to the verifier. */
  expected?: string;
  /**
   * True when what the test does right after this step, with no agent to act (an `assert:`, a
   * `remember:`, the check-only step), would not hold on this screen. Asked only when another app
   * comes in front through this step's own action: the planner is then told to answer a permission
   * prompt before `done`, without being told what the test checks.
   */
  needsApp?: (observation: Observation) => boolean;
  /** What the earlier steps of the test were told to do and kept: shown to the planner, and in pro to the verifier. */
  earlier?: EarlierSteps;
  driver: Driver;
  llm: StructuredLlm;
  signal: AbortSignal;
  /**
   * Most actions in this step. Required: there is no unlimited default. Every action sent to the
   * device counts (each tap of a `repeat`, a wait) except typing right after a single tap, which
   * counts with that tap (actionCost: tapping a field and typing into it is one action), and so does
   * a planned action whose target could not be located.
   */
  maxActions: number;
  /**
   * Actions a replay already performed for this step before it stopped (they are not in the step's
   * result, and `maxActions` is what is left after them, which may be none: the planner then only judges
   * the screen, as after its own last action). They open the planner's history and the
   * verifier's action list, so the planner goes on from there instead of doing them again.
   */
  performed?: readonly ResolvedAction[];
  /** What the driver said of the last of `performed`, shown to the planner with it. */
  performedNote?: string;
  /**
   * The step only looks: the planner may `wait` for the screen (at most MAX_OBSERVE_WAITS times,
   * counted against nothing) and judge. Any other action it sends is not performed and fails the
   * step, so a check can never bring about what it was to check.
   */
  observeOnly?: boolean;
  /**
   * With observeOnly: the screens around the last device action of the step that ran before, so a
   * short-lived message that action produced (a toast, a snackbar) can still be judged once it is
   * gone. The planner, and in pro the verifier, are shown them when the action changed the screen
   * and the screen now differs from the one it produced.
   */
  ended?: ActionScreens;
  /** Called after each turn of device actions, with the screens around it; by an observe-only step only when `ended` was given. */
  onActionScreens?: (screens: ActionScreens) => void;
  /**
   * Without observeOnly: the screens around the actions already performed in this step (by a replay),
   * which a wait made now adds to.
   */
  acted?: ActionScreens;
  /**
   * The app ids of the test (the app under test first). They are the only apps `launch_app`,
   * `kill_app` and `set_permissions` may name, and, when not empty (and unless `allow.leaveApp`),
   * while the foreground app is not one of them the only action allowed is `launch_app` of one of
   * them and the step cannot pass.
   */
  appIds?: readonly string[];
  /** Opt-ins beyond the app under test; everything here defaults to denied. See ActionPolicy. */
  allow?: Omit<ActionPolicy, 'appIds'>;
  scrub?: Scrub;
  /**
   * Resolves placeholders such as `${secrets.password}` in the text of `input_text` and the url of
   * `deep_link`. Applied only to the action handed to `driver.perform`: events, history and
   * `ResolvedAction`s keep the placeholder, and the resolved values are redacted from driver errors.
   */
  resolve?: (text: string) => string;
  /**
   * The env vault and the test's declared secrets (`CompiledTest.secrets`), so the caller does not
   * wire `resolve` and `scrub` by hand (see secretsForStep): `resolve` types only the declared
   * secrets, `scrub` masks every vault value. A `scrub` given here too runs after the vault's; a
   * `resolve` given here too is a RangeError (the vault must decide what is typed). With
   * `secrets`, `onEvent` also receives every event deep-scrubbed with the step's scrub (see
   * scrubEvents; screenshots pass through unless `secrets.dropScreenshots`). A declared secret that
   * is unknown or has no value rejects `runFlashStep` before the step starts. Without `secrets`
   * nothing changes: events stay raw as described on FlashEvent.
   */
  secrets?: StepSecretsSource & ScrubEventsOptions;
  platform?: Platform;
  limits?: ObservationLimits;
  testId?: string;
  step?: string;
  onEvent?: (event: FlashEvent) => void;
  /** Passed to `driver.waitForStable`. */
  stable?: { pollMs?: number; capMs?: number };
  /**
   * No-progress guard (see NoProgressGuard): it trips after `maxNoChange` device actions (default
   * 4, each tap of a repeat counted, waits excluded; unlike `maxActions`, typing after a tap counts too) with no screen change, or `maxRepeats` identical
   * actions (default 4, waits excluded, at most `maxNoChange`) with no change in between. The
   * screen is compared by `screenFingerprint` (the status-bar clock and progress indicators left
   * out; the screenshot included when the hierarchy is opaque), and after `set_appearance` by the
   * screenshot too. Once it trips the planner gets one verdict-only turn, as after `maxActions`;
   * if it still wants to act the step fails with `cause: 'stuck'`. `false` turns it off.
   * The options are validated before the step starts: an invalid value (not a positive integer, or
   * `maxRepeats` above `maxNoChange` when both are given) rejects `runFlashStep` with a RangeError,
   * before the device is observed or a model is called, rather than returning an `error` result.
   */
  progress?: ProgressOptions | false;
  /**
   * `flash` (default) or `pro`. In pro, before a device action on a grounded element (tap, long
   * press, the tap that focuses a field, a swipe in a container, a drag, a pinch on a target), the
   * element is checked against a fresh observation and re-grounded once when it is gone or
   * ambiguous (see validateTargets); flash makes no extra driver or model call. When the fresh
   * observation is outside the app under test (a permission dialog in front), nothing is performed:
   * it counts as a failed action and the outside-app rule applies from there. When the fresh
   * observe fails (not an abort), the original grounding is acted on and the `validate` events say
   * `unverified`, unless the failure is a timeout or more than UNVERIFIED_MAX_AGE_MS passed since
   * the action was grounded: then nothing is performed and it counts as a failed action. A
   * DriverNotReadyError with reason `aborted` (driver disposed, lease lost) ends the step.
   *
   * In pro the planner's `done` is only a claim: the step's verdict comes from an independent
   * verifier call (see runFlashStep). Flash makes no verifier call.
   */
  profile?: Profile;
  /**
   * Context budget for every planner, grounder and verifier prompt (spec: Bounded context). Before
   * each call the whole prompt (system prompt and JSON instruction, goal, history, element list,
   * screenshots) is estimated (estimatePrompt: 3.5 characters per token for the system prompt, 2.5
   * for the user message with its element lists, a fixed cost per screenshot) and fitted to
   * `maxPromptTokens` (default DEFAULT_MAX_PROMPT_TOKENS) less REPAIR_RESERVE, so the providers'
   * repair retry fits too. Over it the planner prompt is reduced in order: older turns collapsed
   * into one deterministic summary line, keeping the latest `keepRecent` (default
   * DEFAULT_KEEP_RECENT) and then fewer, down to MIN_KEEP_RECENT; the element list trimmed; the
   * previous screenshot left out; long text in the kept history lines cut (never the goal or the
   * loop's hints). The grounder's element list is trimmed. The verifier's element lists are
   * trimmed, then its finished screenshot left out. Each reduction emits a `context` event. A prompt
   * that still does not fit is never sent: the step ends as `error`. Invalid values reject with a
   * RangeError before the step starts.
   */
  context?: ContextOptions;
  /**
   * Most actions one planner turn may give (1 to MAX_BATCH; default 1, one action per turn). Above 1 the
   * planner may add actions in `then` (PlannerBatchDecision). Each is performed only after the one
   * before it went through, changed the screen (a tap that changed nothing is allowed: an option already selected) and left the app under test in front, and only while
   * each of its targets, named by the index the planner gave, is still on the screen as the planning
   * turn's Elements showed it (validateTarget: in place, or moved when unique) and above the keyboard;
   * otherwise the rest of the batch is dropped (a `batch-dropped` event and a history line, no action
   * counted) and the planner gets a turn. Every action counts against `maxActions` as usual.
   */
  maxBatch?: number;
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

/**
 * Pro: how old (ms since grounding) a grounding may be and still be acted on unverified when the
 * fresh observe fails. Past it, the action counts as failed instead of being performed blind.
 */
export const UNVERIFIED_MAX_AGE_MS = 10_000;

/** gRPC status DEADLINE_EXCEEDED. */
const GRPC_DEADLINE_EXCEEDED = 4;

/** Whether `err` is a timeout: a gRPC deadline, a TimeoutError, ETIMEDOUT, or a readiness timeout. */
function isTimeout(err: unknown): boolean {
  if (err instanceof DriverNotReadyError) return err.reason === 'timeout';
  if (!(err instanceof Error)) return false;
  const code = (err as { code?: unknown }).code;
  return err.name === 'TimeoutError' || code === GRPC_DEADLINE_EXCEEDED || code === 'ETIMEDOUT' || code === 'timeout';
}


/** A `${variables.x}`, `${secrets.x}` or `${params.x}` token, captured so `split` keeps it. */
const PLACEHOLDER_TOKEN = /(\$\{(?:variables|secrets|params)\.[A-Za-z0-9_-]+\})/;

/** The text of `input_text` or the url of `deep_link`, the fields `resolve` applies to. */
function textOf(action: StepAction): string | undefined {
  if (action.type === 'input_text') return action.text;
  if (action.type === 'deep_link') return action.url;
  return undefined;
}

/** The action with its `textOf` field replaced. */
function withText(action: StepAction, text: string): StepAction {
  if (action.type === 'input_text') return { ...action, text };
  if (action.type === 'deep_link') return { ...action, url: text };
  return action;
}

/**
 * The action as StepResult keeps it, for replay. Only `vaultScrub` maps values back to
 * placeholders (replay resolves them to the same values). When the step's other scrubs would still
 * change that text (the caller's scrub, or the redactor for a value resolved outside the vault),
 * the action is not replayable as stored: `replayable: false`, and its text is `***` when the
 * redactor finds a resolved value in it, else the text through the caller's scrub.
 */
function keptAction(a: ResolvedAction, vaultScrub: Scrub, callerScrub: Scrub, redactor: SecretRedactor): ResolvedAction {
  const text = textOf(a.action);
  if (text === undefined) return a;
  const kept = vaultScrub(text);
  if (redactor.redact(kept) !== kept) return { ...a, action: withText(a.action, '***'), replayable: false };
  const scrubbed = callerScrub(kept);
  if (scrubbed !== kept) return { ...a, action: withText(a.action, scrubbed), replayable: false };
  return { ...a, action: withText(a.action, kept) };
}

/** The action as the driver must receive it: placeholders resolved. */
export function resolvedForDevice(action: DriverAction, resolve?: (text: string) => string): DriverAction {
  if (!resolve) return action;
  if (action.type === 'input_text') return { ...action, text: resolve(action.text) };
  if (action.type === 'deep_link') return { ...action, url: resolve(action.url) };
  return action;
}

/** What SecretRedactor reports about a resolved value too short to redact: the secret's name or the value's length, never the value. */
export interface ShortSecretInfo { secret?: string; length: number }

/** A placeholder token alone, capturing the secret's name. */
const SINGLE_SECRET_TOKEN = /^\$\{secrets\.([A-Za-z0-9_-]+)\}$/;

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Remembers the values `resolve` put into what the driver received, and redacts them from
 * device-side text: a driver error may echo what it was sent, the screen may show what was typed,
 * and the caller's scrub may not know these values (or match them only as whole strings or words).
 *
 * Each value is stored with its replacement: the template it was resolved from when that template
 * is a single `${secrets.x}` token (so a vault-resolved PIN reads `${secrets.pin}`, saying which
 * secret it was), otherwise `***`. Text is redacted in one pass over one regex alternation (values
 * escaped, longest first), so a value never corrupts a token another value was replaced with, and
 * placeholder tokens already in the text are kept whole. Values shorter than
 * MIN_SCRUBBABLE_SECRET_LENGTH are not redacted: they collide with ordinary text (the vault
 * refuses to scrub them for the same reason); `onTooShort` hears of each such value once.
 */
export class SecretRedactor {
  /** Value to replacement. */
  private readonly values = new Map<string, string>();
  /** Short values already reported (kept only to report once; never redacted or shown). */
  private readonly short = new Set<string>();
  /** The alternation of `values`, longest first, after a placeholder token; rebuilt on the next redact after a note. */
  private pattern: RegExp | undefined;

  constructor(private readonly options: { onTooShort?: (info: ShortSecretInfo) => void } = {}) {}

  /**
   * Record what resolving `sent` changed compared to `template`. When the part that differs is a
   * single placeholder token in the template, that token's value is all there is to hide and is
   * recorded alone; otherwise both the whole value and the substituted middle are, as `***`.
   */
  note(template: string, sent: string): void {
    if (template === sent) return;
    let start = 0;
    while (start < template.length && start < sent.length && template[start] === sent[start]) start++;
    let end = 0;
    while (end < template.length - start && end < sent.length - start && template[template.length - 1 - end] === sent[sent.length - 1 - end]) end++;
    const middle = template.slice(start, template.length - end);
    const value = sent.slice(start, sent.length - end);
    if (SINGLE_SECRET_TOKEN.test(middle)) {
      this.add(middle, value);
      return;
    }
    // A shorter middle of a short value is short too: one report is enough.
    if (this.add(template, sent)) this.add(middle, value);
  }

  /** Store `value` with its replacement; false when it is too short to redact. */
  private add(template: string, value: string): boolean {
    const name = SINGLE_SECRET_TOKEN.exec(template)?.[1];
    if (value.length < MIN_SCRUBBABLE_SECRET_LENGTH) {
      if (value.length > 0 && !this.short.has(value)) {
        this.short.add(value);
        this.options.onTooShort?.(name ? { secret: name, length: value.length } : { length: value.length });
      }
      return false;
    }
    const replacement = name ? template : '***';
    const had = this.values.get(value);
    // Two templates for one value: say neither.
    const next = had === undefined || had === replacement ? replacement : '***';
    if (had !== next) {
      this.values.set(value, next);
      this.pattern = undefined;
    }
    return true;
  }

  /** Record the resolved fields of a driver action against the action with placeholders. */
  noteAction(original: DriverAction, sent: DriverAction): void {
    if (original.type === 'input_text' && sent.type === 'input_text') this.note(original.text, sent.text);
    if (original.type === 'deep_link' && sent.type === 'deep_link') this.note(original.url, sent.url);
  }

  /** Redact the noted values outside placeholder tokens: a value such as `pin` never corrupts `${secrets.pin}`. */
  redact(text: string): string {
    if (this.values.size === 0) return text;
    this.pattern ??= new RegExp(
      [PLACEHOLDER_TOKEN.source, ...[...this.values.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp)].join('|'),
      'g',
    );
    // The token alternative is the capture group: a match there is kept as it is.
    return text.replace(this.pattern, (match, token: string | undefined) => (token !== undefined ? match : this.values.get(match) ?? '***'));
  }
}

/**
 * `promise`, or a rejection with the signal's reason as soon as it aborts: a driver that ignores
 * the signal must not hold the step after an abort.
 */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {}); // settles later, unobserved
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/** Whether two screens differ, by screenshot or by fingerprint: when they do not, one is enough to show. */
const differs = (a: Observation, b: Observation): boolean =>
  a === b ? false : screenshotHash(a) !== screenshotHash(b) || screenFingerprint(a) !== screenFingerprint(b);

/** Screens kept from the waits after an action, the newest ones: two for each wait a check may make. */
const MAX_WAIT_SCREENS = 2 * MAX_OBSERVE_WAITS;

/**
 * Screens kept from those waits that list no new element but differ in pixels (a toast that is not in
 * the element tree), the newest ones. Each is sent as a screenshot, and animations make many.
 */
const MAX_DRAWN_SCREENS = 2;

const samePixels = (a: Observation, b: Observation): boolean => a === b || screenshotHash(a) === screenshotHash(b);

/**
 * The screens to look back on after one more turn. A device action starts over. A wait adds what was
 * seen before and after it to the screens of the action before it: in `waits` where the elements are
 * new, in `drawn` where only the pixels are. With no action before it, the first wait stands for one,
 * when `starts` says so or it changed the pixels.
 */
export function screensAfter(
  previous: ActionScreens | undefined,
  turn: { wait: boolean; before: Observation; after: Observation; changed: boolean },
  starts = turn.changed,
): ActionScreens | undefined {
  const { wait, before, after, changed } = turn;
  if (!wait) return { before, after, changed };
  const last = previous ?? (starts || !samePixels(before, after) ? { before, after, changed, waited: true } : undefined);
  if (!last) return undefined;
  let waits = last.waits ?? [];
  let drawn = last.drawn ?? [];
  let again = last.again ?? [];
  // A first wait that stands for an action is walked from its start; an action's screens end on `after`.
  let latest = previous ? previous.latest ?? previous.after : before;
  let added = 0;
  for (const seen of [before, after]) {
    // By the elements alone: on an opaque screen the fingerprint holds the pixels too.
    const print = elementFingerprint(seen);
    // In the order they are listed.
    const listed = [last.before, last.after, ...waits];
    const known = listed.find((o) => elementFingerprint(o) === print);
    if (!known) {
      waits = [...waits, seen].slice(-MAX_WAIT_SCREENS);
      added++;
      latest = seen;
      continue;
    }
    if (elementFingerprint(latest) !== print && listed.indexOf(latest) > listed.indexOf(known)) {
      // The check's own first wait may list the screen again at a later place: that listing is marked too.
      const own = last.first && elementFingerprint(last.first) === print ? [last.first] : [];
      for (const listing of [known, ...own]) if (!again.includes(listing)) again = [...again, listing];
    }
    latest = known;
    if ([...listed, ...drawn].every((o) => !samePixels(o, seen))) drawn = [...drawn, seen].slice(-MAX_DRAWN_SCREENS);
  }
  // Not of a screen no longer listed, which `waits` let go of.
  again = again.filter((o) => o === last.before || o === last.after || o === last.first || waits.includes(o));
  return { ...last, waits, drawn, latest, ...(again.length ? { again } : {}), ...(last.first ? { sinceFirst: (last.sinceFirst ?? 0) + added } : {}) };
}

/** Usage a model error reports for calls that were charged before it failed. */
const usageOfError = (err: unknown): Usage | undefined =>
  err instanceof LlmError || err instanceof GroundingError ? err.usage : undefined;

/**
 * One verifier history entry: the action type, the grounded node's role and the outcome.
 * Nothing the planner wrote (target descriptions, typed text) and none of the loop's hints to it.
 */
function verifierAction(intent: ActionIntent, groundings: readonly TargetGrounding[], outcome: VerifierAction['outcome']): VerifierAction {
  const node = nodeOf(groundings[0]);
  return { type: intent.type, ...(node ? { target: { role: node.role } } : {}), outcome };
}

/** One compact history line for the planner: what was done and how it went. */
function historyLine(intent: ActionIntent, result: string): string {
  const target = targetsOf(intent).map((t) => t.description).join(' -> ');
  const detail = intent.type === 'swipe' ? ` ${intent.direction}` : intent.type === 'input_text' ? ` ${JSON.stringify(intent.text)}` : '';
  return `${intent.type}${detail}${target ? ` on ${target}` : ''} -> ${result}`;
}

/** The history line of an action a replay performed: the element as the screen named it, not a planner's description. */
function replayedLine({ action: a, selector: s }: ResolvedAction, result: string): string {
  const name = s?.text ?? s?.label ?? s?.hint ?? s?.id;
  const detail = 'text' in a ? ` ${JSON.stringify(a.text)}` : 'url' in a ? ` ${JSON.stringify(a.url)}` : 'appId' in a ? ` ${a.appId}` : 'key' in a ? ` ${JSON.stringify(a.key)}` : '';
  const target = s ? ` on ${s.role ?? 'element'}${name === undefined ? '' : ` ${JSON.stringify(name)}`}` : '';
  return `${a.type}${detail}${target} -> ${result} (this step already did it, replayed from an earlier run)`;
}

/** The elements the planner was shown on `observation`, by index (the list groundTargets resolves a planner index in). */
function plannerListedOf(observation: Observation, input: FlashStepInput, scrub: Scrub, limits: ObservationLimits | undefined): ReadonlyMap<number, UiNode> {
  return formatObservation(observation, {
    mode: 'planner',
    scrub,
    ...(limits ? { limits } : {}),
    ...(input.platform ? { platform: input.platform } : {}),
  }).listed;
}

/**
 * Batching: takes the next queued action off `queue` and locates its targets on `current` with no model
 * call. Every target must name an index the planning turn listed, and that element must still be on
 * `current` as the planning screen showed it (validateTarget: in place, or moved when it was unique), with
 * its point above the keyboard. Otherwise `ok: false` with the reason, and nothing is taken.
 */
export function nextQueued(
  queue: { intents: ActionIntent[]; planned: Observation; listed: ReadonlyMap<number, UiNode> },
  current: Observation,
  input: Pick<FlashStepInput, 'platform'>,
  scrub: Scrub,
): { ok: true; intent: ActionIntent; groundings: TargetGrounding[] } | { ok: false; reason: string } {
  const intent = queue.intents[0];
  if (!intent) return { ok: false, reason: 'nothing queued' };
  const screen = screenSize(current);
  const kb = screen ? keyboardTop(current.hierarchy, screen, current.foregroundApp) : undefined;
  const groundings: TargetGrounding[] = [];
  for (const target of targetsOf(intent)) {
    const was = target.index != null ? queue.listed.get(target.index) : undefined;
    if (!was) return { ok: false, reason: `${intent.type} names no element of the planning turn's Elements by index` };
    const v = validateTarget(was, queue.planned, current);
    if (v.status === 'missing') return { ok: false, reason: `the target of ${intent.type} [${target.index}] is no longer on the screen as planned (${v.reason})` };
    const listed = new Map([[v.node.index, v.node]]);
    let g: Grounding;
    try {
      g = toGrounding({ reason: 'batched index', result: { status: 'index', index: v.node.index } }, current, listed);
    } catch (err) {
      return { ok: false, reason: `the target of ${intent.type} [${target.index}] cannot be acted on: ${scrub(message(err))}` };
    }
    if (g.kind !== 'element') return { ok: false, reason: `the target of ${intent.type} [${target.index}] could not be resolved` };
    if (kb !== undefined && g.point.y >= kb) return { ok: false, reason: `the target of ${intent.type} [${target.index}] is behind the keyboard` };
    groundings.push({ kind: 'planner-index', point: g.point, index: g.index, node: g.node });
  }
  queue.intents.shift();
  return { ok: true, intent, groundings };
}

/**
 * Locate every target of an intent. The grounder is skipped when the intent has no target, or
 * when the planner named an index that was in the element list shown to it (that node is used
 * directly; the planner already matched it against the same observation).
 */
async function groundTargets(intent: ActionIntent, observation: Observation, input: FlashStepInput, scrub: Scrub, usage: StepResult['usage'], limits: ObservationLimits | undefined): Promise<TargetGrounding[]> {
  const targets = targetsOf(intent);
  if (targets.length === 0) return [];
  const plannerListed = formatObservation(observation, {
    mode: 'planner',
    scrub,
    // The limits of the list the planner was shown, which the context budget may have trimmed.
    ...(limits ? { limits } : {}),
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
      g = await groundWithModel(target, intent, observation, input, scrub, usage);
    }
    input.onEvent?.({ type: 'ground', target, grounding: g });
    out.push(g);
  }
  return out;
}

/**
 * One grounder call for one target, charged to `usage`. The prompt is fitted to the context budget
 * first (fitGrounderPrompt: the element list trimmed); one that cannot fit is never sent and throws,
 * which ends the step as `error`. Pro re-grounding goes through here too.
 */
async function groundWithModel(target: TargetRef, intent: ActionIntent, observation: Observation, input: FlashStepInput, scrub: Scrub, usage: StepResult['usage']): Promise<Grounding> {
  const prompt = {
    intent: { ...target, action: intent.type },
    observation,
    ...(input.platform ? { platform: input.platform } : {}),
    scrub,
    ...(input.limits ? { limits: input.limits } : {}),
  };
  const fit = fitGrounderPrompt(prompt, input.context);
  if (!fit.ok) throw new Error(fit.reason);
  if (fit.reduced) input.onEvent?.({ type: 'context', role: 'grounder', ...fit.reduced });
  const started = Date.now();
  let res: Awaited<ReturnType<typeof ground>>;
  try {
    res = await ground({
      llm: input.llm,
      signal: input.signal,
      ...prompt,
      ...fit.value,
      ...(input.testId !== undefined ? { testId: input.testId } : {}),
      ...(input.step !== undefined ? { step: input.step } : {}),
    });
  } finally {
    input.onEvent?.({ type: 'timing', phase: 'ground', ms: Date.now() - started });
  }
  add(usage, res.usage);
  return res;
}

/**
 * The validated outcome for one target: what the validator decided and the grounding acted on.
 * `unverified`: the fresh observation failed, so the original grounding is acted on unchecked.
 */
export type ValidateOutcome = 'ok' | 'moved' | 'missing-regrounded' | 'missing-not-found' | 'unverified';

/** A grounding whose model-written reason went through `scrub`, for events. */
const scrubbedGrounding = (g: TargetGrounding, scrub: Scrub): TargetGrounding => ('reason' in g ? { ...g, reason: scrub(g.reason) } : g);

/** The grounding for a node found on `fresh` by the validator: toGrounding's clipping to the visible part. */
const groundingOn = (node: UiNode, fresh: Observation, reason: string): TargetGrounding =>
  toGrounding({ reason, result: { status: 'index', index: node.index } }, fresh, new Map([[node.index, node]]));

/**
 * Pro pre-action validation (spec: Pre-action validation). Every grounding that carries a node is
 * looked up (validateTarget, against the `original` observation it was grounded on) in the `fresh`
 * observation the caller took: `ok` and `moved` act on the node found there (toGrounding's
 * clipping to the visible part, so an element partly scrolled off is tapped on screen), and
 * `missing` (ambiguous, or not unique with changed surroundings) re-grounds that target once with
 * the grounder on the fresh observation, charged to `usage`. A re-ground that finds nothing yields
 * a `not_found` grounding, which intentToAction turns into the usual not-found GroundingError; a
 * re-ground that throws (an off-screen answer) throws its GroundingError with its usage.
 *
 * Visual groundings (a point, no node) and not-found groundings are not validated: there is no
 * element to look up, and re-checking a point would need another model call. The caller observes
 * only when some grounding has a node (see needsValidation).
 */
async function validateTargets(
  intent: ActionIntent,
  groundings: TargetGrounding[],
  original: Observation,
  fresh: Observation,
  input: FlashStepInput,
  scrub: Scrub,
  usage: StepResult['usage'],
): Promise<TargetGrounding[]> {
  const targets = targetsOf(intent);
  const out: TargetGrounding[] = [];
  for (const [i, g] of groundings.entries()) {
    const old = nodeOf(g);
    const target = targets[i];
    if (!old || !target) {
      out.push(g);
      continue;
    }
    const v = validateTarget(old, original, fresh);
    let next: TargetGrounding;
    let outcome: ValidateOutcome;
    if (v.status === 'ok') {
      next = groundingOn(v.node, fresh, 'validator: in place');
      outcome = 'ok';
    } else if (v.status === 'moved') {
      next = groundingOn(v.node, fresh, `validator: moved from (${old.bounds.x},${old.bounds.y}) to (${v.node.bounds.x},${v.node.bounds.y})`);
      outcome = 'moved';
    } else {
      next = await groundWithModel(target, intent, fresh, input, scrub, usage);
      outcome = next.kind === 'not_found' ? 'missing-not-found' : 'missing-regrounded';
      if (next.kind === 'not_found') next = { ...next, reason: `${v.reason}; re-ground: ${next.reason}` };
    }
    input.onEvent?.({ type: 'validate', target, outcome, ...(v.status === 'missing' ? { reason: scrub(v.reason) } : {}), grounding: scrubbedGrounding(next, scrub) });
    out.push(next);
  }
  return out;
}

/** Whether pro validation has anything to check: some grounding carries a node. */
const needsValidation = (groundings: readonly TargetGrounding[]): boolean => groundings.some((g) => nodeOf(g));

/**
 * The Flash profile: observe, plan, ground if needed, act, until the planner gives a verdict or
 * `maxActions` actions were used (actionCost). After the last allowed action the planner still gets
 * one turn to judge the final screen, or to type into the field its last tap focused; if it wants to
 * act otherwise, or its action needs more actions than are left (a repeated tap), the step fails
 * with `max actions`.
 *
 * A planner or model error ends the step with status `error` (never retried here: plan() already
 * ran the providers repair retry); the usage the error reports is kept. A target that cannot be
 * located or a device action that fails is recorded in the history and counts against the cap,
 * so the planner can try something else.
 *
 * When the test has app ids (and `allow.leaveApp` is not set), the foreground app is checked on
 * the first observation and after every action. Outside the app (another app, or an unknown/empty
 * foreground app, which is what iOS reports for SpringBoard) is not a failure by itself, because a
 * step may start on the home screen or follow kill_app with launch_app. But while outside, the
 * only action allowed is `launch_app` of one of the app ids: any other action fails the step
 * before it is performed, and so does a `done` verdict (a step cannot pass outside the app).
 * With `allow.allowLeaveApp` neither rule applies; when another app comes in front, the history says so
 * and the rest of a batch is dropped, so the planner looks at that screen before it acts on it.
 *
 * The no-progress guard (`progress`, on by default) watches whether actions change the screen.
 * Every unchanged turn says so in the history with how close the guard is (`screen unchanged (3
 * of 4 actions before stuck)`). When it trips (a `stuck` event), the planner gets one more turn to
 * judge the screen, like the turn after the last allowed action: a `done` or `failed` verdict is
 * used, and an action ends the step as `failed` with `cause: 'stuck'`. Invalid `progress`
 * options, like an invalid `maxActions`, reject with a RangeError before the step starts.
 *
 * In pro, a planner `done` (that the outside-app rule did not already fail) is not the verdict:
 * the final screen is observed after stabilisation, checked against the outside-app rule, and
 * judged by `verify` (role `verifier`) from the goal, `expected`, a structured action history
 * (action type, grounded element's role and index, outcome: never descriptions, typed text or the
 * loop's hints to the planner), the screen the planner saw when it said done and the final screen,
 * never the planner's reasoning. Its pass makes the step `passed`, its fail makes it `failed` with
 * `cause: 'verifier'`; either way its usage is charged and a `verify` event (scrubbed reason and
 * evidence) is emitted. A verifier error other than an abort ends the step as `error`, with the
 * usage it reported. A planner `failed` is kept and not verified. Flash never calls the verifier.
 *
 * Values that `resolve` substituted are redacted from driver errors and from every text the step
 * keeps or shows the models, before and after `scrub` (see SecretRedactor for the values it skips).
 */
export async function runFlashStep(input: FlashStepInput): Promise<StepResult> {
  const identity: Scrub = (t) => t;
  /** The caller's own scrub, without the vault's. */
  const callerScrub: Scrub = input.scrub ?? identity;
  let vaultScrub: Scrub = identity;
  /** With secrets: the undeclared secrets whose values an action's text holds (see StepSecrets.literals). */
  let literals: ((text: string) => string[]) | undefined;
  if (input.secrets) {
    if (input.resolve) throw new RangeError('give either secrets or resolve, not both: with secrets the vault resolves placeholders');
    const fromVault = secretsForStep(input.secrets.vault, input.secrets.testSecrets, input.secrets.scoped);
    vaultScrub = fromVault.scrub;
    literals = fromVault.literals;
    // The caller's scrub runs after the vault's, on text where the vault values are already placeholders.
    input = { ...input, resolve: fromVault.resolve, scrub: input.scrub ? (t) => callerScrub(fromVault.scrub(t)) : fromVault.scrub };
  }
  const { goal, driver, llm, signal, maxActions } = input;
  // None left after what a replay performed: the planner still gets its turn, to judge the screen.
  if (!Number.isInteger(maxActions) || maxActions < (input.performed?.length ? 0 : 1)) throw new RangeError(`maxActions must be a positive integer, got ${maxActions}`);
  const policy = flashPolicy(input);
  const allowedApps = policy.appIds ?? [];
  const unsupported = driver.unsupportedActions?.length ? { unsupported: driver.unsupportedActions } : {};
  const pro = (input.profile ?? 'flash') === 'pro';
  const usage = zeroUsage();
  const actions: ResolvedAction[] = [];
  /**
   * The planner's notes (PlannerDecision.notes: blank or "nothing new" text keeps them, see keepsNotes;
   * other text replaces them), kept as written. They stay within the step: later steps get only `kept`.
   */
  let notes: string | undefined;
  /** What the step keeps for later steps (PlannerDecision.keep), in the order it was written. */
  const kept: string[] = [];
  /** The planner's history, one entry per action or loop note; compacted per call to fit the budget. */
  const history: HistoryTurn[] = [];
  /** Pro: the verifier's own history, structured (see verifierAction), so no planner text reaches it. */
  const verified: VerifierAction[] = [];
  /**
   * The step's result. The reason goes through the step's scrub: a planner verdict may echo text
   * it read off a screenshot. The typed text and urls of its actions go through the vault's scrub
   * only, so replay can resolve them again; see keptAction for text another scrub would change.
   */
  /** What the planner's `done` said the goal asks to check (StepResult.checks). */
  let checks: StepResult['checks'];
  const result = (status: StepResult['status'], reason: string, cause?: StepResult['cause']): StepResult =>
    ({ status, reason: scrub(reason), ...(cause ? { cause } : {}), ...(checks && status === 'passed' ? { checks } : {}), actions: actions.map((a) => keptAction(a, vaultScrub, callerScrub, secrets)), actionsUsed: used, ...(kept.length ? { keep: scrub(kept.join('\n')) } : {}), usage });
  const userScrub = input.scrub ?? identity;
  /** The values `resolve` put into what the driver received (see SecretRedactor). */
  const secrets = new SecretRedactor({ onTooShort: (info) => input.onEvent?.({ type: 'secret-too-short', ...info }) });
  /**
   * The resolved values this step sent redacted (outside placeholder tokens) both before the
   * caller's scrub, so a caller scrub that rewrites part of a value (digits to `#`) cannot hide it
   * from the redactor, and after it, for a value the caller's scrub put back together.
   */
  const scrub: Scrub = (t) => secrets.redact(userScrub(secrets.redact(t)));
  if (input.secrets && input.onEvent) {
    input = { ...input, onEvent: scrubEvents(input.onEvent, scrub, { dropScreenshots: input.secrets.dropScreenshots ?? false }) };
  }
  /** Why the observation is outside the app under test, or undefined when it is fine or not judged. */
  const outsideApp = (obs: Observation, when: string): string | undefined => {
    if (policy.allowLeaveApp || allowedApps.length === 0) return undefined;
    // iOS reports "" for any app it was not told about (SpringBoard included), Android when it cannot tell.
    if (!obs.foregroundApp) return `foreground app unknown ${when} (allowed: ${allowedApps.join(', ')})`;
    const front = frontApp(obs);
    if (allowedApps.includes(front)) return undefined;
    return `outside the app under test: ${JSON.stringify(front)} is in the foreground ${when} (allowed: ${allowedApps.join(', ')})`;
  };
  /** With `allowLeaveApp`: says that another app is in front, or undefined when one of the test's is (or it has none). */
  const otherApp = (obs: Observation): string | undefined => {
    const front = frontApp(obs);
    if (!policy.allowLeaveApp || allowedApps.length === 0 || allowedApps.includes(front)) return undefined;
    // iOS: the app is still there, under the alert; naming SpringBoard would read as if it had closed.
    if (front !== obs.foregroundApp && allowedApps.includes(obs.foregroundApp)) return 'a system alert is in front of the app under test';
    return `${front ? `${JSON.stringify(front)} is` : 'an unknown app is'} in the foreground, not the app under test (${allowedApps.join(', ')})`;
  };
  /** Added to that note when this step's action brought the other app up and the test goes on without an agent. */
  const answerFirst = (obs: Observation): string => (
    input.needsApp?.(obs) ? '; if it is a permission prompt, answer it before `done`: the test goes on in the app, with nobody to answer it' : '');
  const relaunches = (intent: ActionIntent): boolean => intent.type === 'launch_app' && allowedApps.includes(intent.appId);
  // Every driver call checks the signal first: after an abort no new call reaches the device, even
  // when the abort fired during a model call whose reply the loop is still acting on.
  /** Runs `phase` and emits its `timing` event, also when it throws. */
  const timed = async <T>(phase: TimingPhase, run: () => Promise<T>): Promise<T> => {
    const started = Date.now();
    try {
      return await run();
    } finally {
      input.onEvent?.({ type: 'timing', phase, ms: Date.now() - started });
    }
  };
  const stable = async (): Promise<Observation> => {
    signal.throwIfAborted();
    const started = Date.now();
    const obs = await untilAborted(driver.waitForStable({ ...input.stable, signal }), signal);
    input.onEvent?.({
      type: 'timing', phase: 'settle', ms: Date.now() - started,
      settle: { waitedMs: obs.waitedMs, polls: obs.polls, stable: obs.stable, ...(obs.observeMs !== undefined ? { observeMs: obs.observeMs } : {}) },
    });
    return obs;
  };
  const guard = input.progress === false ? undefined : new NoProgressGuard(input.progress);
  checkContextOptions(input.context);
  const maxBatch = checkMaxBatch(input.maxBatch);
  /**
   * Batching: the actions of the planner's last turn not performed yet, with the observation it planned
   * on and the elements it was shown there (a later action's index is looked up in them).
   */
  let queue: { intents: ActionIntent[]; planned: Observation; listed: ReadonlyMap<number, UiNode> } | undefined;
  let used = 0;
  /** The waits an observe-only step took. */
  let observeWaits = 0;
  /** The step's last device action, for actionCost: typing right after a tap counts with the tap. */
  let lastAction: StepAction | undefined;
  /** Set once the no-progress guard tripped: the planner's next turn may only give a verdict. */
  let stuck: Stuck | undefined;
  let previous: Observation | undefined;
  /**
   * The planner's memory, shown back to it on its next turns of this step: the plan of its last turn, and
   * its `notes` above. Kept as written: fitPlannerPrompt scrubs them on every turn with what the scrub
   * knows then, and only then cuts them.
   */
  let lastPlan: string | undefined;
  /**
   * Pro: the step's last device action, with the screen it was computed on and the screen it left
   * (both stable or fresh observations), and whether it changed the screen. Unset until one runs.
   */
  let lastAct: ActionScreens | undefined = input.observeOnly ? input.ended : input.acted;
  /** A check after a step that only waited has no device action before it either: its first wait is still to come. */
  let ownWait = input.observeOnly === true && input.ended?.waited === true;
  // An earlier look's own first wait is not this one's: `ended` may carry it.
  if (lastAct?.first) {
    const { first: _earlier, sinceFirst: _since, ...screens } = lastAct;
    lastAct = screens;
  }
  /**
   * `lastAct` as a look at `now` needs it: of the screens seen while waiting, those that say what neither
   * end nor `now` does. A step that only checks looks back only when that or the action's screen says more.
   */
  const lookBack = (now: Observation): ActionScreens | undefined => {
    if (!lastAct) return undefined;
    const { before, after, changed, waited } = lastAct;
    // Shown on its own, unless `before`, `after` or `now` already says it.
    const own = lastAct.first;
    const first = own && [before, after, now].every((o) => differs(own, o)) ? own : undefined;
    const shown = [before, after, now, ...(first ? [first] : [])];
    const waits: Observation[] = [];
    for (const seen of lastAct.waits ?? []) if ([...shown, ...waits].every((o) => differs(seen, o))) waits.push(seen);
    const later = lastAct.sinceFirst ? (lastAct.waits ?? []).slice(-lastAct.sinceFirst) : [];
    const sinceFirst = waits.filter((seen) => later.includes(seen)).length;
    // `first` stays among the drawn ones, so the screen from before is still sent to compare it with.
    const drawn = (lastAct.drawn ?? [])
      .map((seen) => (first && samePixels(seen, first) ? first : seen))
      .filter((seen) => [before, after, now, ...waits].every((o) => !samePixels(seen, o)));
    // With no element changed, a toast outside the list may be on this screen and no other, and only the
    // screen from before tells whether it is new. By the elements alone, as a canvas changes every time.
    for (const kept of [first, after]) {
      if (kept && !drawn.includes(kept) && elementFingerprint(before) === elementFingerprint(kept) && !samePixels(before, kept) && !samePixels(kept, now)) drawn.unshift(kept);
    }
    if (input.observeOnly && !first && !waits.length && !drawn.length && !(changed && differs(after, now))) return undefined;
    // The current screen is given last, so it says itself that the app came back to it.
    const again = (lastAct.again ?? []).filter((seen) => elementFingerprint(seen) !== elementFingerprint(now));
    return { before, after, changed, waits, drawn, ...(again.length ? { again } : {}), ...(first ? { first, sinceFirst } : {}), ...(waited ? { waited } : {}) };
  };
  try {
    signal.throwIfAborted();
    let current: Observation = await stable();
    let fingerprint = screenFingerprint(current);
    /** Add a planner history entry; the screen and app it records are those the planner sees next. */
    const note = (line: string, outcome: HistoryTurn['outcome'], hint?: string): void => {
      history.push({ line, outcome, ...(hint ? { hint } : {}), screen: fingerprint, app: current.foregroundApp });
    };
    /** Batching: drops the rest of the planner's last turn (an action of it did not go through). */
    const dropQueue = (why: string): string | undefined => {
      if (!queue) return undefined;
      const dropped = queue.intents.length;
      queue = undefined;
      input.onEvent?.({ type: 'batch-dropped', dropped, reason: why });
      return `the ${dropped} remaining action(s) of your last turn were not performed: ${why}`;
    };
    for (const [i, p] of (input.performed ?? []).entries()) {
      const changed = p.before !== p.after;
      note(replayedLine(p, changed ? 'done' : 'done, screen unchanged'), changed ? 'ok' : 'unchanged', i === input.performed!.length - 1 ? input.performedNote : undefined);
      verified.push({ type: p.action.type as ActionIntent['type'], ...(p.selector?.role ? { target: { role: p.selector.role } } : {}), outcome: changed ? 'ok' : 'screen unchanged' });
    }
    /** Set while the foreground app is outside the app ids: only launch_app of one of them may follow. */
    let outside = outsideApp(current, 'at the start of the step');
    if (outside) note(outside, 'note', `the next action must be launch_app of ${allowedApps.join(' or ')}`);
    /** With `allowLeaveApp`: set while another app is in front, so that only the change is reported. */
    let other = otherApp(current);
    // After a partial replay the replayed actions are this step's own.
    if (other) note(`${other}${input.performed?.length ? answerFirst(current) : ''}`, 'note');
    for (;;) {
      let before = screenshotHash(current);
      input.onEvent?.({ type: 'observe', observation: current, hash: before });
      let intent: ActionIntent | undefined;
      /** The groundings of a queued action, found on `current` without a model call. */
      let queued: TargetGrounding[] | undefined;
      /** The element limits the planner is shown this turn: a planner index is resolved against the same list. */
      let shownLimits: ObservationLimits | undefined;
      if (queue) {
        const next = nextQueued(queue, current, input, scrub);
        if (next.ok) {
          intent = next.intent;
          queued = next.groundings;
          for (const [i, g] of queued.entries()) {
            const target = targetsOf(intent)[i];
            if (target) input.onEvent?.({ type: 'ground', target, grounding: g });
          }
          queue = queue.intents.length ? queue : undefined;
        } else {
          note(`(${dropQueue(next.reason)})`, 'note');
        }
      }
      if (!intent) {
        // Fit the prompt to the context budget before it is built for the call; an over-budget prompt is never sent.
        const fit = fitPlannerPrompt({
          goal, observation: current, policy, scrub,
          ...(input.observeOnly ? { observeOnly: true } : {}),
          ...(input.observeOnly && lookBack(current) ? { ended: lookBack(current)! } : {}),
          ...unsupported,
          ...(previous ? { previousObservation: previous } : {}),
          ...(lastPlan ? { lastPlan } : {}),
          ...(notes ? { notes } : {}),
          ...(input.earlier ? { earlier: input.earlier } : {}),
          ...(input.platform ? { platform: input.platform } : {}),
          ...(input.limits ? { limits: input.limits } : {}),
          ...(maxBatch > 1 ? { maxBatch } : {}),
        }, history, input.context);
        if (!fit.ok) return result('error', fit.reason);
        if (fit.reduced) input.onEvent?.({ type: 'context', role: 'planner', ...fit.reduced });
        shownLimits = fit.value.limits;
        let planned: PlanResult;
        try {
          planned = await timed('plan', () => plan({
            llm, goal, observation: current, signal, policy,
            ...unsupported,
            ...fit.value,
            ...(input.observeOnly ? { observeOnly: true } : {}),
            ...(maxBatch > 1 ? { maxBatch } : {}),
            ...(input.platform ? { platform: input.platform } : {}),
            scrub,
            ...(input.testId !== undefined ? { testId: input.testId } : {}),
            ...(input.step !== undefined ? { step: input.step } : {}),
          }));
        } catch (err) {
          if (!(err instanceof PolicyViolationError)) throw err;
          // The call was made and charged to the client's meter; the step reports its usage too.
          add(usage, err.result.usage);
          input.onEvent?.({ type: 'policy-violation', decision: err.decision, violation: err.violation });
          return result('error', err.message);
        }
        add(usage, planned.usage);
        input.onEvent?.({ type: 'plan', decision: planned.decision, modelId: planned.modelId });
        lastPlan = planned.decision.plan.trim() ? planned.decision.plan : undefined;
        if (!keepsNotes(planned.decision.notes)) notes = planned.decision.notes;
        // `keep` adds up over the turns; "nothing to keep" placeholders add nothing. A value written again
        // becomes the latest: later steps are told that where two disagree, the later one holds.
        const keeping = planned.decision.keep.trim();
        if (!keepsNothing(keeping)) {
          const at = kept.indexOf(keeping);
          if (at >= 0) kept.splice(at, 1);
          kept.push(keeping);
        }
        const d = planned.decision.decision;
        if (d.status === 'done') {
          if (outside) return result('failed', `cannot pass while ${outside} (planner said: ${d.reason})`);
          if (d.checks !== 'none') checks = d.checks;
          if (!pro) return result('passed', d.reason);
          // Pro: the planner's done is a claim. The final screen is observed again after stabilisation
          // and judged by a verifier call that did not choose any action and never sees the planner's
          // reasoning or verdict. The outside-app rule applies to that screen too.
          // The verifier gets the screen now and, when the step's last device action changed the screen,
          // the screen that action produced (a success toast may have gone since) and, as text, the screen
          // before it, so a message already on screen before the action (the start screen, a toast left
          // from an earlier action) is not taken as its result. With no action in the step, only the
          // screen now: whatever the planner saw then is the start screen, no evidence of this step.
          const final = await stable();
          input.onEvent?.({ type: 'observe', observation: final, hash: screenshotHash(final) });
          const away = outsideApp(final, 'when verifying');
          if (away) return result('failed', `cannot pass while ${away} (planner said: ${d.reason})`);
          // An observe-only step's own turns are waits: the action to look back on is the step before's.
          const act = lookBack(final);
          const verifierInput = {
            goal, history: verified, observation: final, scrub,
            ...(act ? { before: act.before } : {}),
            ...(act?.changed && differs(act.after, final) ? { finished: act.after } : {}),
            ...(act?.waits?.length ? { waits: act.waits } : {}),
            ...(act?.again ? { again: act.again } : {}),
            ...(act?.drawn?.length ? { drawn: act.drawn } : {}),
            ...(act?.drawn?.includes(act.after) ? { drawnEnd: act.after } : {}),
            ...(act?.first ? { first: act.first, sinceFirst: act.sinceFirst ?? 0 } : {}),
            ...(input.expected !== undefined ? { expected: input.expected } : {}),
            ...(input.earlier ? { earlier: input.earlier } : {}),
            ...(input.platform ? { platform: input.platform } : {}),
            ...(input.limits ? { limits: input.limits } : {}),
          };
          const fitted = fitVerifierPrompt(verifierInput, input.context);
          if (!fitted.ok) return result('error', fitted.reason);
          if (fitted.reduced) input.onEvent?.({ type: 'context', role: 'verifier', ...fitted.reduced });
          let verdict: Awaited<ReturnType<typeof verify>>;
          try {
            verdict = await timed('verify', () => verify({
              llm, signal, ...verifierInput, ...fitted.value,
              ...(input.testId !== undefined ? { testId: input.testId } : {}),
              ...(input.step !== undefined ? { step: input.step } : {}),
            }));
          } catch (err) {
            if (signal.aborted) throw err;
            // A verifier that cannot answer is no verdict: the step ends as error, with what was charged.
            const charged = usageOfError(err);
            if (charged) add(usage, charged);
            return result('error', `verifier failed: ${scrub(message(err))}`);
          }
          add(usage, verdict.usage);
          // verify() already scrubbed reason and evidence with this step's scrub.
          const { reason, evidence } = verdict;
          input.onEvent?.({ type: 'verify', verdict: verdict.verdict, reason, evidence, modelId: verdict.modelId });
          return verdict.verdict === 'pass' ? result('passed', reason) : result('failed', `verifier: ${reason}`, 'verifier');
        }
        // A planner `failed` stays failed and is not verified, in both profiles. The verifier guards
        // against false passes; it judges only the final screen, so it cannot see a failure the planner
        // saw along the way (an error toast that went away, an action that could not be done), and
        // overruling a failed verdict from one screenshot would turn real bugs into passes.
        if (d.status === 'failed') return result('failed', d.reason);
        if (stuck) return result('failed', stuck.reason, 'stuck');
        const [first, ...rest] = decisionActions(d);
        intent = first!;
        // More than maxBatch actions (a model that ignored the limit): the extra ones are never performed.
        const more = rest.slice(0, maxBatch - 1);
        if (more.length) {
          input.onEvent?.({ type: 'batch', size: more.length + 1 });
          queue = { intents: more, planned: current, listed: plannerListedOf(current, input, scrub, shownLimits) };
        }
      }
      // Typing right after a tap counts with the tap (actionCost), so it may follow a tap that used the last action.
      const free = intent.type === 'input_text' && !intent.target && actionCost({ type: 'input_text', text: intent.text }, lastAction) === 0;
      if (input.observeOnly) {
        if (intent.type !== 'wait') return result('failed', `the check may only look, and the model tried to act (${intent.type}): the screen does not show what is expected as it is`);
        if (++observeWaits > MAX_OBSERVE_WAITS) return result('failed', `the check was still waiting after ${MAX_OBSERVE_WAITS} waits`);
      } else if (used >= maxActions && !free) return result('failed', `max actions (${maxActions}) reached without completing the goal`, 'max-actions');
      signal.throwIfAborted();

      if (outside && !relaunches(intent)) {
        return result('failed', `${outside}; only launch_app of ${allowedApps.join(' or ')} may follow, the planner chose ${intent.type}`);
      }
      let steps: StepAction[];
      let groundings: TargetGrounding[] = [];
      /** The observation the action is computed on: `current`, or the fresh one pro validation took. */
      let actOn = current;
      /** The fresh observation pro validation took, once taken: the screen the planner sees next. */
      let fresh: Observation | undefined;
      try {
        groundings = queued ?? await groundTargets(intent, current, input, scrub, usage, shownLimits);
        const groundedAt = Date.now();
        const validateStarted = Date.now();
        if (pro && needsValidation(groundings)) try {
          // One full observe (the Driver has no hierarchy-only call), no stability polling, shared by every target.
          try {
            signal.throwIfAborted();
            fresh = await untilAborted(driver.observe(signal), signal);
          } catch (err) {
            if (signal.aborted) throw err;
            // The driver is gone (disposed, lease lost): nothing more can run on it.
            if (err instanceof DriverNotReadyError && err.reason === 'aborted') throw err;
            const why = scrub(message(err));
            if (isTimeout(err) || Date.now() - groundedAt > UNVERIFIED_MAX_AGE_MS) {
              // A hung driver or a grounding this old: acting blind could hit anything. Count it as failed.
              const error = `could not verify target ${targetsOf(intent).map((t) => t.description).join(', ')}: fresh observation failed (${why}); not performed`;
              used++;
              note(historyLine(intent, `FAILED: ${error}`), 'failed', dropQueue(`${intent.type} was not performed`));
              verified.push(verifierAction(intent, groundings, 'FAILED'));
              input.onEvent?.({ type: 'action-failed', intent, error, cause: 'validation' });
              continue;
            }
            // Not worth ending the step over: act on what was grounded, unchecked, and say so.
            const reason = `fresh observation failed (${why}); acting on the original grounding`;
            for (const [i, g] of groundings.entries()) {
              const target = targetsOf(intent)[i];
              if (nodeOf(g) && target) input.onEvent?.({ type: 'validate', target, outcome: 'unverified', reason, grounding: scrubbedGrounding(g, scrub) });
            }
          }
          if (fresh) {
            const away = outsideApp(fresh, `before ${intent.type}`);
            if (away) {
              // Something (a permission dialog, another app) came in front between observe and act:
              // nothing is performed, and the planner sees that screen under the outside-app rule.
              outside = away;
              used++;
              previous = current;
              current = fresh;
              fingerprint = screenFingerprint(current);
              dropQueue('the app under test is not in front');
              note(historyLine(intent, `FAILED: not performed, ${away}`), 'failed', `the next action must be launch_app of ${allowedApps.join(' or ')}`);
              verified.push(verifierAction(intent, groundings, 'FAILED'));
              input.onEvent?.({ type: 'action-failed', intent, error: away, cause: 'foreground' });
              continue;
            }
            input.onEvent?.({ type: 'observe', observation: fresh, hash: screenshotHash(fresh) });
            groundings = await validateTargets(intent, groundings, current, fresh, input, scrub, usage);
            actOn = fresh;
          }
        } finally {
          input.onEvent?.({ type: 'timing', phase: 'validate', ms: Date.now() - validateStarted });
        }
        steps = intentToAction(intent, groundings, actOn);
        if (actOn !== current) {
          // The action is computed on the fresh screen: that is the screen it is recorded and judged against.
          before = screenshotHash(actOn);
          fingerprint = screenFingerprint(actOn);
        }
      } catch (err) {
        if (!(err instanceof GroundingError)) throw err;
        if (err.usage) add(usage, err.usage);
        used++; // nothing reached the device, but the attempt is bounded like an action
        if (fresh && fresh !== current) {
          // Validation took a fresh observation: the planner plans on it, as after an outside-app check.
          previous = current;
          current = fresh;
          fingerprint = screenFingerprint(current);
        }
        // After the swap: the entry records the screen the planner sees next.
        note(historyLine(intent, `FAILED: ${err.message}`), 'failed', dropQueue(`${intent.type} could not be located`));
        verified.push(verifierAction(intent, groundings, 'FAILED'));
        input.onEvent?.({ type: 'action-failed', intent, error: err.message, cause: 'grounding' });
        continue; // plan again, on the latest screen
      }
      const needed = actionsCost(steps, lastAction);
      if (used + needed > maxActions && !input.observeOnly) {
        return result('failed', `max actions (${maxActions}) reached: ${intent.type} needs ${needed} action(s) and ${maxActions - used} are left`, 'max-actions');
      }
      const node = nodeOf(groundings[0]);
      const done: StepAction[] = [];
      let failure: string | undefined;
      /** The action the driver refused: attempted on the device, so it counts for the guard as for `maxActions`. */
      let failed: StepAction | undefined;
      /** What the driver said about effects that do not show on the screen yet. */
      const driverNotes: string[] = [];
      const performStarted = Date.now();
      for (const action of steps) {
        input.onEvent?.({ type: 'act', action });
        if (!input.observeOnly) used += actionCost(action, lastAction);
        lastAction = action;
        /** Set once the action is handed to the driver: from then on part of it may have run. */
        let sent = false;
        try {
          if (action.type === 'wait') await sleep(action.ms, undefined, { signal });
          else {
            const resolved = resolvedForDevice(action, input.resolve);
            secrets.noteAction(action, resolved);
            const text = literals && textOf(action);
            if (text) for (const secret of literals!(text)) input.onEvent?.({ type: 'secret-literal', secret });
            signal.throwIfAborted();
            sent = true;
            const performed = await untilAborted(driver.perform(resolved, signal), signal);
            if (performed?.note) driverNotes.push(performed.note);
          }
          done.push(action);
        } catch (err) {
          if (signal.aborted) throw err;
          // A driver error may echo what it was sent, resolved secrets included: redacted, then scrubbed.
          failure = scrub(message(err));
          failed = action;
          // Resolving its text (an undeclared secret, say) failed before the driver saw it: `policy`.
          input.onEvent?.({ type: 'action-failed', intent, error: failure, cause: sent ? 'driver' : 'policy' });
          break;
        }
      }
      input.onEvent?.({ type: 'timing', phase: 'perform', ms: Date.now() - performStarted });
      previous = actOn;
      current = await stable();
      const after = screenshotHash(current);
      const turn: ResolvedAction[] = done.map((action) => {
        // The grounded node is the target of the first action (the tap that focuses a field, the drag source...).
        const selector = node && action === done[0] && action.type !== 'input_text' ? selectorOf(node, scrub) : undefined;
        return { action, ...(selector ? { selector } : {}), before, after };
      });
      actions.push(...turn);
      const fingerprintBefore = fingerprint;
      fingerprint = screenFingerprint(current);
      const attempted = failed ? [...turn, { action: failed, ...(node && failed === steps[0] && failed.type !== 'input_text' ? { selector: selectorOf(node, scrub) } : {}) }] : turn;
      // After a purely visual action (dark mode) the hierarchy may not move while the pixels do.
      const changed = fingerprintBefore !== fingerprint || (attempted.some((a) => changesOnlyPixels(a.action)) && before !== after);
      // A check's first wait stands for an action when none came before it, changed or not.
      const wait = attempted.every((a) => a.action.type === 'wait');
      lastAct = screensAfter(lastAct, { wait, before: actOn, after: current, changed }, input.observeOnly || changed);
      if (ownWait && wait && lastAct) {
        ownWait = false;
        if (differs(actOn, current)) lastAct = { ...lastAct, first: current };
      }
      // An observe-only step's turns are waits: it has screens to pass on only when it was given an
      // action's (the look at a replayed step, which the check comes after), with its own added.
      if (lastAct && (!input.observeOnly || input.ended)) input.onActionScreens?.(lastAct);
      stuck = guard?.record(attempted, changed);
      if (stuck) input.onEvent?.({ type: 'stuck', ...stuck });
      // A hostile screen, a wrong tap or kill_app can leave the app under test: from there only
      // launch_app of a test app may follow (checked on the next planner turn).
      outside = outsideApp(current, `after ${intent.type}`);
      const others = otherApp(current);
      const left = other ? undefined : others;
      other = others;
      const progress = guard?.status();
      const screen = changed ? '' : progress ? `, screen unchanged (${progress})` : ', screen unchanged';
      const outcome = failure ? `FAILED: ${failure}${screen}` : `done${screen}`;
      // The loop's rules for the next turn: a hint, kept whole when long history lines are cut.
      const hints: string[] = [...driverNotes];
      if (stuck) hints.push(`${stuck.reason}; no more actions are allowed: answer done or failed`);
      // Once stuck no action may follow, so outside the app the planner is told that done cannot pass instead.
      if (outside) {
        hints.push(stuck
          ? `${outside}; a done verdict cannot pass outside the app under test`
          : `${outside}; the next action must be launch_app of ${allowedApps.join(' or ')}`);
      }
      if (left) hints.push(`${left}${answerFirst(current)}`);
      // The rest of a batch runs only after an action that went through and changed the screen, and did not leave the app.
      // A tap that changed nothing (a chip or option already selected) keeps the batch: each later
      // action is still checked against the screen before it runs.
      if (failure || (!changed && intent.type !== 'tap') || stuck || outside || left) {
        const dropped = dropQueue(failure ? `${intent.type} failed` : stuck ? 'no progress' : outside || left ? 'the app under test is not in front' : `${intent.type} did not change the screen`);
        if (dropped) hints.push(dropped);
      }
      note(historyLine(intent, outcome), failure ? 'failed' : changed ? 'ok' : 'unchanged', hints.join('; ') || undefined);
      verified.push(verifierAction(intent, groundings, failure ? 'FAILED' : changed ? 'ok' : 'screen unchanged'));
    }
  } catch (err) {
    const charged = usageOfError(err);
    if (charged) add(usage, charged);
    if (signal.aborted) return result('error', 'aborted');
    return result('error', scrub(message(err)));
  }
}
