import { CostMeter, usdReached } from '@apollo-run/providers';
import type { TestCase } from '@apollo-run/spec';

/**
 * Budget model for a run and the tests in it: how long a test may run, how much it may spend and
 * how many actions it may take (tapping a field and typing into it is one), plus the run-wide spend limit. Actions have two limits:
 * `maxActionsPerStep` (each step's own cap, Flash `maxActions`) and `maxActionsPerTest` (a running
 * total across the test's steps); runTest gives each step `min(perStep, what the test has left)`.
 *
 * Precedence for each per-test value (`resolveTestBudget`):
 *
 *   1. the test file (`timeout_s`, `max_cost_usd`, `max_actions` for the per-test action total), else
 *   2. the run's defaults (`RunBudgetConfig.defaults`: apollo-run itself sets none; an embedder may), else
 *   3. the built-in `DEFAULT_BUDGETS`;
 *
 * then clamped down to the run's caps (`RunBudgetConfig.caps`, from CLI flags), so a cap can only
 * tighten a value, never loosen it. `maxActionsPerStep` follows the same order (the test file's
 * `max_actions_per_step`); for a test with a single agent step and its own `max_actions`, the
 * built-in is raised to the test's (capped) total, since that one step is the whole test. A test's
 * `teardown_timeout_s` and `teardown_max_cost_usd` are clamped by the caps on its own time and cost. Every
 * value is validated (positive, finite, actions an integer, timeouts within what a timer can hold); invalid
 * input throws BudgetConfigError rather than being clamped, so a typo fails loudly.
 */

export interface Budgets {
  /** Per LLM call. Every call gets an AbortSignal. */
  callTimeoutMs: number;
  testTimeoutS: number;
  runTimeoutS: number;
  maxActionsPerStep: number;
  maxActionsPerTest: number;
  maxCostUsdPerTest: number;
  maxCostUsdPerRun: number;
}

export const DEFAULT_BUDGETS: Budgets = {
  callTimeoutMs: 60_000,
  testTimeoutS: 600,
  runTimeoutS: 3_600,
  maxActionsPerStep: 25,
  maxActionsPerTest: 200,
  maxCostUsdPerTest: 1,
  maxCostUsdPerRun: 20,
};

/** Largest delay `setTimeout` honours; above it Node fires after 1 ms. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** Per-test values a config layer may set. Each is optional; unset falls through to the next layer. */
export interface BudgetValues {
  timeoutS?: number;
  maxCostUsd?: number;
  /** Device actions one step may take (Flash `maxActions`). */
  maxActionsPerStep?: number;
  /** Device actions the whole test may take, a running total across its steps (test file: `max_actions`). */
  maxActionsPerTest?: number;
}

export interface RunBudgetConfig {
  /** Used when a test sets no value. */
  defaults?: BudgetValues;
  /** Upper bounds that clamp test and default values (CLI flags). */
  caps?: BudgetValues;
  /** The run stops starting tests once its spend reaches this. */
  maxCostUsdPerRun?: number;
}

/** The budget fields of a test file. */
export type TestBudgetSpec = Partial<Pick<TestCase, 'timeout_s' | 'max_cost_usd' | 'max_actions' | 'max_actions_per_step' | 'teardown_timeout_s' | 'teardown_max_cost_usd'>> & {
  /** The compiled test's setup and steps, when known: a test with one agent step may use its whole action total in it. */
  setup?: readonly { kind: string }[];
  steps?: readonly { kind: string }[];
};

/** A test's budget after precedence and caps. */
export interface EffectiveBudget {
  timeoutMs: number;
  maxCostUsd: number;
  maxActionsPerStep: number;
  maxActionsPerTest: number;
  /** The test's own teardown time (`teardown_timeout_s`); unset keeps the run's. */
  teardownTimeoutMs?: number;
  /** The test's own teardown cost cap (`teardown_max_cost_usd`); unset keeps the run's. */
  teardownMaxCostUsd?: number;
}

export class BudgetConfigError extends Error {
  readonly issues: readonly string[];
  constructor(issues: readonly string[]) {
    super(`invalid budget config: ${issues.join('; ')}`);
    this.name = 'BudgetConfigError';
    this.issues = issues;
  }
}

type Check = (path: string, v: number | undefined, issues: string[]) => void;
const checkTimeoutS: Check = (path, v, issues) => {
  if (v === undefined) return;
  if (!Number.isFinite(v) || v <= 0) issues.push(`${path} must be a positive number of seconds, got ${v}`);
  else if (v * 1000 > MAX_TIMER_MS) issues.push(`${path} must be at most ${Math.floor(MAX_TIMER_MS / 1000)} s, got ${v}`);
};
const checkUsd: Check = (path, v, issues) => {
  if (v !== undefined && (!Number.isFinite(v) || v <= 0)) issues.push(`${path} must be a positive dollar amount, got ${v}`);
};
const checkActions: Check = (path, v, issues) => {
  if (v !== undefined && (!Number.isInteger(v) || v < 1)) issues.push(`${path} must be a positive integer, got ${v}`);
};

function checkValues(path: string, v: BudgetValues | undefined, issues: string[]): void {
  checkTimeoutS(`${path}.timeoutS`, v?.timeoutS, issues);
  checkUsd(`${path}.maxCostUsd`, v?.maxCostUsd, issues);
  checkActions(`${path}.maxActionsPerStep`, v?.maxActionsPerStep, issues);
  checkActions(`${path}.maxActionsPerTest`, v?.maxActionsPerTest, issues);
}

/** Throws BudgetConfigError listing every invalid value. */
export function validateRunBudgetConfig(config: RunBudgetConfig): void {
  const issues: string[] = [];
  checkValues('defaults', config.defaults, issues);
  checkValues('caps', config.caps, issues);
  checkUsd('maxCostUsdPerRun', config.maxCostUsdPerRun, issues);
  if (issues.length) throw new BudgetConfigError(issues);
}

const clamp = (value: number, cap: number | undefined): number => (cap === undefined ? value : Math.min(value, cap));

/** Apply the precedence documented at the top of this file. Throws BudgetConfigError on invalid input. */
export function resolveTestBudget(test: TestBudgetSpec, config: RunBudgetConfig = {}): EffectiveBudget {
  const issues: string[] = [];
  checkTimeoutS('test.timeout_s', test.timeout_s, issues);
  checkUsd('test.max_cost_usd', test.max_cost_usd, issues);
  checkActions('test.max_actions', test.max_actions, issues);
  checkActions('test.max_actions_per_step', test.max_actions_per_step, issues);
  checkTimeoutS('test.teardown_timeout_s', test.teardown_timeout_s, issues);
  checkUsd('test.teardown_max_cost_usd', test.teardown_max_cost_usd, issues);
  if (issues.length) throw new BudgetConfigError(issues);
  validateRunBudgetConfig(config);
  const { defaults = {}, caps = {} } = config;
  const timeoutS = clamp(test.timeout_s ?? defaults.timeoutS ?? DEFAULT_BUDGETS.testTimeoutS, caps.timeoutS);
  const maxActionsPerTest = clamp(test.max_actions ?? defaults.maxActionsPerTest ?? DEFAULT_BUDGETS.maxActionsPerTest, caps.maxActionsPerTest);
  // A long task written as one goal: its one step may use what the test asked for. With several
  // steps, each keeps the built-in limit, so one stuck step cannot use up the whole test.
  const agentSteps = test.steps === undefined ? undefined : [...(test.setup ?? []), ...test.steps].filter((s) => s.kind === 'action').length;
  const builtInPerStep = test.max_actions !== undefined && agentSteps === 1
    ? Math.max(DEFAULT_BUDGETS.maxActionsPerStep, maxActionsPerTest)
    : DEFAULT_BUDGETS.maxActionsPerStep;
  return {
    timeoutMs: Math.max(1, Math.round(timeoutS * 1000)),
    maxCostUsd: clamp(test.max_cost_usd ?? defaults.maxCostUsd ?? DEFAULT_BUDGETS.maxCostUsdPerTest, caps.maxCostUsd),
    maxActionsPerStep: clamp(test.max_actions_per_step ?? defaults.maxActionsPerStep ?? builtInPerStep, caps.maxActionsPerStep),
    maxActionsPerTest,
    ...(test.teardown_timeout_s !== undefined ? { teardownTimeoutMs: Math.max(1, Math.round(clamp(test.teardown_timeout_s, caps.timeoutS) * 1000)) } : {}),
    ...(test.teardown_max_cost_usd !== undefined ? { teardownMaxCostUsd: clamp(test.teardown_max_cost_usd, caps.maxCostUsd) } : {}),
  };
}

/** Time source and timers, injectable so tests never wait. */
export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /**
   * Set on a clock backed by real time with unref'd timers (like `systemClock`): code that waits
   * on it must hold its own ref'd handle to keep the process alive. Fake clocks leave it unset.
   */
  readonly real?: boolean;
}

/** Real clock. Timers are unref'd so a pending test timeout never keeps the process alive. */
export const systemClock: Clock = {
  real: true,
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const handle = setTimeout(fn, ms);
    handle.unref();
    return handle;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/** Why a test's signal fired. `cancelled` means the run's own signal aborted. */
export type AbortReason = 'timeout' | 'budget' | 'cancelled';

/** Which cost limit a `budget` abort hit: the test's own, or the run's. */
export type BudgetAbortScope = 'test' | 'run';

/** The `reason` of an aborted test signal. */
export class TestAbortedError extends Error {
  readonly reason: AbortReason;
  readonly testId: string;
  /** Set when `reason` is `budget`: `test` if this test overspent, `run` if the run limit stopped it. */
  readonly scope: BudgetAbortScope | undefined;
  constructor(testId: string, reason: AbortReason, message: string, options: { cause?: unknown; scope?: BudgetAbortScope } = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'TestAbortedError';
    this.testId = testId;
    this.reason = reason;
    this.scope = options.scope;
  }
}

/**
 * startTest was given an id the run's meter already has calls for. Spend is tracked per id, so
 * reusing one would count the earlier attempt's spend against the new test. Use a distinct id
 * per retry (e.g. `login#2`).
 */
export class TestIdReusedError extends Error {
  readonly testId: string;
  constructor(testId: string) {
    super(`test id ${testId} already has recorded spend; use a distinct id per attempt`);
    this.name = 'TestIdReusedError';
    this.testId = testId;
  }
}

/** startTest was called after the run limit was reached or the run was cancelled. */
export class RunBudgetExhaustedError extends Error {
  readonly reason: 'budget' | 'cancelled';
  constructor(reason: 'budget' | 'cancelled', message: string) {
    super(message);
    this.name = 'RunBudgetExhaustedError';
    this.reason = reason;
  }
}

export interface TestBudget {
  readonly testId: string;
  readonly limits: EffectiveBudget;
  /** Fires on timeout, on reaching the test or run cost limit, or when the run signal aborts. */
  readonly signal: AbortSignal;
  /** Set once `signal` has fired. */
  readonly reason: AbortReason | undefined;
  /** Set when `reason` is `budget`: whether the test's own limit or the run's limit was reached. */
  readonly budgetScope: BudgetAbortScope | undefined;
  /**
   * The run's cancel signal, if the run has one. Teardown links to it directly, since it runs
   * after the test's own signal may already have fired (or been disposed).
   */
  readonly runSignal: AbortSignal | undefined;
  /** The run's meter. Charge this test's calls with `testId` set; its limit is already registered. */
  readonly meter: CostMeter;
  /** The run's time source and timers (unref'd in the real clock); use it for any timer tied to this test. */
  readonly clock: Clock;
  spentUsd(): number;
  elapsedMs(): number;
  /**
   * Stop the test's timeout clock until the returned function is called (screen recording start
   * and stop, which are not the test's work). The time still counts in `elapsedMs`; cost limits
   * and the run's cancel still fire. Calls nest; the returned function is safe to call twice.
   * Optional: a budget without it keeps its clock running.
   */
  pauseTimeout?(): () => void;
  /** Clear the timer and listeners. Does not abort. Safe to call twice. */
  dispose(): void;
}

class ActiveTest implements TestBudget {
  readonly signal: AbortSignal;
  reason: AbortReason | undefined;
  budgetScope: BudgetAbortScope | undefined;
  private readonly controller = new AbortController();
  private readonly startedAt: number;
  private timer: unknown;
  /** When the timeout fires, on `clock`; with the clock paused, how long it had left. */
  private deadline: number;
  private remainingMs = 0;
  private pauses = 0;
  private onRunAbort: (() => void) | undefined;
  private disposed = false;

  constructor(
    readonly testId: string,
    readonly limits: EffectiveBudget,
    private readonly run: RunBudget,
    readonly clock: Clock,
    readonly runSignal: AbortSignal | undefined,
    private readonly onDispose: () => void,
  ) {
    this.signal = this.controller.signal;
    this.startedAt = clock.now();
    this.deadline = this.startedAt + limits.timeoutMs;
    this.timer = clock.setTimeout(this.onTimeout, limits.timeoutMs);
    if (runSignal) {
      this.onRunAbort = (): void => this.trip('cancelled', `test ${testId} cancelled`, { cause: runSignal.reason });
      runSignal.addEventListener('abort', this.onRunAbort, { once: true });
    }
  }

  get meter(): CostMeter {
    return this.run.meter;
  }

  private readonly onTimeout = (): void => this.trip('timeout', `test ${this.testId} timed out after ${this.limits.timeoutMs} ms`);

  pauseTimeout(): () => void {
    if (this.disposed || this.signal.aborted) return () => {};
    if (this.pauses++ === 0) {
      this.remainingMs = Math.max(0, this.deadline - this.clock.now());
      if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
      this.timer = undefined;
    }
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      if (--this.pauses > 0 || this.disposed || this.signal.aborted) return;
      this.deadline = this.clock.now() + this.remainingMs;
      this.timer = this.clock.setTimeout(this.onTimeout, this.remainingMs);
    };
  }

  spentUsd(): number {
    return this.run.meter.total(this.testId).costUsd;
  }

  elapsedMs(): number {
    return this.clock.now() - this.startedAt;
  }

  /** Trip with `budget` if this test or the run has reached its cost limit. */
  checkCost(): void {
    const spent = this.spentUsd();
    if (usdReached(spent, this.limits.maxCostUsd)) {
      this.trip('budget', `test ${this.testId} reached its cost limit: $${spent.toFixed(4)} of $${this.limits.maxCostUsd.toFixed(4)}`, { scope: 'test' });
    } else if (this.run.runLimitReached()) {
      this.trip('budget', `test ${this.testId} stopped: run reached its cost limit of $${this.run.maxCostUsd.toFixed(4)}`, { scope: 'run' });
    }
  }

  private trip(reason: AbortReason, message: string, options: { cause?: unknown; scope?: BudgetAbortScope } = {}): void {
    if (this.disposed || this.signal.aborted) return;
    this.reason = reason;
    this.budgetScope = options.scope;
    this.release();
    this.controller.abort(new TestAbortedError(this.testId, reason, message, options));
  }

  private release(): void {
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    this.timer = undefined;
    if (this.onRunAbort) this.runSignal?.removeEventListener('abort', this.onRunAbort);
    this.onRunAbort = undefined;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.release();
    this.onDispose();
  }
}

export interface RunBudgetOptions {
  config?: RunBudgetConfig;
  /** Cancels the run; every active test aborts with reason `cancelled`. */
  signal?: AbortSignal;
  clock?: Clock;
}

/**
 * Owns the run's CostMeter and hands out a TestBudget per test.
 *
 * The meter's limits are owned by RunBudget: callers must not change them directly
 * (`meter.setRunLimits`, `setTestLimits`, `setDefaultTestLimits`), because active tests are only
 * re-checked when a call is recorded. Change the run limit with `setMaxCostUsdPerRun`.
 */
export class RunBudget {
  readonly meter: CostMeter;
  private readonly config: RunBudgetConfig;
  private readonly signal: AbortSignal | undefined;
  private readonly clock: Clock;
  private readonly active = new Map<string, ActiveTest>();

  constructor(options: RunBudgetOptions = {}) {
    this.config = options.config ?? {};
    validateRunBudgetConfig(this.config);
    this.signal = options.signal;
    this.clock = options.clock ?? systemClock;
    this.meter = new CostMeter({ run: { usd: this.config.maxCostUsdPerRun ?? DEFAULT_BUDGETS.maxCostUsdPerRun } });
    this.meter.onRecord(() => this.checkActive());
  }

  /** The run's cost limit, read from the meter so the two cannot disagree. */
  get maxCostUsd(): number {
    return this.meter.getRunLimits().usd ?? Infinity;
  }

  /**
   * Change the run's cost limit (on the meter, which also re-admits or fails queued calls), then
   * re-check active tests: lowering it to or below current spend stops them with scope `run`.
   * Raising it does not revive tests that already stopped. Throws BudgetConfigError if invalid.
   */
  setMaxCostUsdPerRun(usd: number): void {
    const issues: string[] = [];
    checkUsd('maxCostUsdPerRun', usd, issues);
    if (issues.length) throw new BudgetConfigError(issues);
    this.meter.setRunLimits({ ...this.meter.getRunLimits(), usd });
    this.checkActive();
  }

  private checkActive(): void {
    // Snapshot: an abort handler may dispose tests while we iterate.
    for (const t of [...this.active.values()]) t.checkCost();
  }

  /** The effective budget a test would get. */
  resolve(test: TestBudgetSpec): EffectiveBudget {
    return resolveTestBudget(test, this.config);
  }

  runLimitReached(): boolean {
    return usdReached(this.meter.total().costUsd, this.maxCostUsd);
  }

  /** False once run spend reaches the run limit, or the run signal has aborted. */
  canStartTest(): boolean {
    return !this.signal?.aborted && !this.runLimitReached();
  }

  /**
   * Start a test's budget. `id` must be new to the run: an active id throws, and an id the meter
   * already has calls for throws TestIdReusedError (use a distinct id per retry).
   * Throws RunBudgetExhaustedError when `canStartTest()` is false, BudgetConfigError on invalid values.
   */
  startTest(test: TestBudgetSpec & { id: string }): TestBudget {
    if (this.signal?.aborted) throw new RunBudgetExhaustedError('cancelled', `run cancelled; not starting test ${test.id}`);
    if (this.runLimitReached()) {
      throw new RunBudgetExhaustedError('budget', `run reached its cost limit of $${this.maxCostUsd.toFixed(4)}; not starting test ${test.id}`);
    }
    if (this.active.has(test.id)) throw new Error(`test ${test.id} already has an active budget`);
    if (this.meter.calls(test.id).length > 0) throw new TestIdReusedError(test.id);
    const limits = this.resolve(test);
    this.meter.setTestLimits(test.id, { usd: limits.maxCostUsd });
    const t = new ActiveTest(test.id, limits, this, this.clock, this.signal, () => {
      if (this.active.get(test.id) === t) this.active.delete(test.id);
    });
    this.active.set(test.id, t);
    return t;
  }
}
