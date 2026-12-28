import type { Driver, DriverAction } from '@apollo-run/devices';

/** flash: one reactive loop, fast. pro: planner, validator and verifier, thorough. */
export type Profile = 'flash' | 'pro';

export interface StepResult {
  /**
   * `error`: the step could not run to a verdict (aborted, model or device error); not a product failure.
   */
  status: 'passed' | 'failed' | 'inconclusive' | 'error';
  /**
   * Why a `failed` step failed, when it was not the planner's verdict. `stuck`: the no-progress
   * guard stopped the step (actions stopped changing the screen) and the planner still wanted to act.
   * `verifier`: in pro, the planner said done and the independent verifier judged the final screen a fail.
   * `max-actions`: the step used its `maxActions` and the planner still wanted to act (or the next
   * action needed more than were left); the runner uses it to tell a step's own cap from the test's.
   */
  cause?: 'stuck' | 'verifier' | 'max-actions';
  /**
   * For a passed step: its goal asks to check something, not only to act, so its actions alone do
   * not prove it again. `now`: the final screen shows it; `earlier`: only a screen between actions did.
   */
  checks?: 'now' | 'earlier';
  actions: ResolvedAction[];
  /**
   * Actions the step used, counted as for `maxActions` (actionCost: each tap of a repeat, waits,
   * typing only when it does not directly follow a single tap, and attempts whose target could not
   * be located). Optional so other Agent implementations need not set it.
   */
  actionsUsed?: number;
  /** What the planner kept for later steps (PlannerDecision.keep), scrubbed, when it kept anything. */
  keep?: string;
  reason: string;
  usage: { inputTokens: number; outputTokens: number; costUsd: number };
}

/** `wait` is not a device action: the loop sleeps (abortably) instead of calling the driver. */
export type WaitAction = { type: 'wait'; ms: number };
/** What a step performs: a device action or a wait. */
export type StepAction = DriverAction | WaitAction;

/** `hint`: the placeholder a field shows (`UiNode.hint`), stored with or without an id; it only narrows replay's matches, never names an element (`selectorOf`). */
export interface Selector { id?: string; text?: string; label?: string; hint?: string; role?: string; index?: number }

/** An action plus the selector that found its target, so replay can re-find it. */
export interface ResolvedAction {
  action: StepAction;
  selector?: Selector;
  before: string; // screenshot hash
  after: string;
  /**
   * `false` when the stored action is not what replay should send: its typed text or url went
   * through a scrub other than the vault's (the caller's scrub, or `***` for a value resolved
   * outside the vault), so resolving it again would not give what was typed. Absent means replayable.
   */
  replayable?: boolean;
}

export interface Agent {
  runStep(goal: string, driver: Driver, opts: { profile: Profile; signal: AbortSignal; maxActions: number }): Promise<StepResult>;
}

export { ActionIntent, ACTION_VARIANTS, TargetRef, actionCatalog, orNull, targetsOf, type ActionIntentType } from './intents.js';
export {
  actionable,
  formatObservation,
  formatNode,
  DEFAULT_PLANNER_EDITABLE_CHARS,
  keepNode,
  insideClickable,
  listPriority,
  onScreen,
  screenSize,
  visibleCentre,
  type FormattedObservation,
  type ObservationLimits,
  type ObservationMode,
  type Scrub,
} from './observation.js';
export {
  checkMaxBatch,
  decisionActions,
  keepsNotes,
  earlierSections,
  trimEarlier,
  EARLIER_KEPT_MAX_CHARS,
  EARLIER_STEPS_MAX_CHARS,
  type EarlierSteps,
  plan,
  plannerSchema,
  plannerMessage,
  plannerSystemPrompt,
  policyViolation,
  DEVICE_SETTINGS_ACTIONS,
  LEAVE_APP_KEYS,
  NOTES_MAX_CHARS,
  PLAN_MAX_CHARS,
  MAX_BATCH,
  PlannerBatchDecision,
  PlannerDecision,
  PolicyViolationError,
  type ActionPolicy,
  type ActionScreens,
  type PlanInput,
  type PlanResult,
  type StructuredLlm,
} from './planner.js';
export { ground, grounderMessage, grounderReplyFor, grounderSystemPrompt, toGrounding, GrounderReply, type GroundInput, type GroundResult, type Grounding, type GroundingIntent } from './grounder.js';
export { centerOf, normalizedToPoint, resolveIndex, GroundingError, NORMALIZED_MAX, type ScreenSize } from './grounding-converter.js';
export {
  actionCost,
  actionsCost,
  deviceActionCount,
  flashPolicy,
  intentToAction,
  permissionsAction,
  runFlashStep,
  screensAfter,
  screenshotHash,
  selectorOf,
  swipePoints,
  aboveKeyboard,
  untilAborted,
  EDGE_INSET,
  SWIPE_MARGIN,
  type ActionFailureCause,
  type FlashEvent,
  type FlashStepInput,
  type SettleTiming,
  type ShortSecretInfo,
  type TargetGrounding,
  type TimingPhase,
  type ValidateOutcome,
} from './flash.js';
export { IME_PACKAGE, isKeyboardNode, keyboardTop } from './keyboard.js';
export { scrubEvents, secretsForStep, MIN_REFUSED_LITERAL_LENGTH, type ScrubEventsOptions, type StepSecrets, type StepSecretsSource } from './secrets.js';
export { verify, verifierActionLine, verifierMessage, verifierSystemPrompt, VerifierVerdict, VERIFIER_HISTORY_LINES, type VerifierAction, type VerifyInput, type VerifyResult } from './verifier.js';
export { sameBounds, sameElement, contextSignature, roleOnly, validateTarget, BOUNDS_TOLERANCE, type Validation } from './validator.js';
export { screenFingerprint, changesOnlyPixels, isOpaqueHierarchy, NoProgressGuard, DEFAULT_MAX_NO_CHANGE, DEFAULT_MAX_REPEATS, type ProgressOptions, type Stuck } from './progress.js';
export {
  checkContextOptions,
  compactHistory,
  estimatePrompt,
  fitGrounderPrompt,
  fitPlannerPrompt,
  fitVerifierPrompt,
  shortenTurn,
  DEFAULT_KEEP_RECENT,
  DEFAULT_MAX_PROMPT_TOKENS,
  HISTORY_TEXT_MAX_CHARS,
  NOTES_CUTS,
  MESSAGE_CHARS_PER_TOKEN,
  MIN_ELEMENTS,
  MIN_KEEP_RECENT,
  REPAIR_RESERVE,
  type CompactedHistory,
  type ContextOptions,
  type ContextReduction,
  type Fit,
  type HistoryTurn,
} from './context.js';
