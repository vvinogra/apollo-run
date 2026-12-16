import { BudgetExceeded, LlmAbortedError, type BudgetScope } from './errors.js';
import { addUsage, emptyUsage, type Role, type Usage } from './types.js';

export interface BudgetLimits {
  /** Max dollars. */
  usd?: number;
  /** Max input + output tokens. */
  tokens?: number;
}

/** How a call ended. Absent means `ok`. */
export type CallOutcome = 'ok' | 'timeout' | 'aborted';

/** One LLM call as it appears in a report. */
export interface CallRecord {
  seq: number;
  role: Role;
  modelId: string;
  testId?: string;
  /** Free-form step label from the caller, e.g. `step-3`. */
  step?: string;
  /**
   * 1 for the first try; 2 for the repair retry of a structured call. A request repeated after a
   * timeout or an empty reply keeps the number of the try it repeats.
   */
  attempt: number;
  usage: Usage;
  /** `unknown` when no price is known for the model: cost is 0 and the report should say so. */
  priceSource: 'override' | 'builtin' | 'free' | 'unknown';
  durationMs: number;
  startedAt: string;
  /**
   * `timeout` or `aborted` when the request was cut off before a reply. The provider reports
   * no usage for such a request, so its usage is zero here even though the provider may bill
   * the input it already read; reports should show these calls.
   */
  outcome?: CallOutcome;
}

export interface CostSummary {
  total: Usage;
  byRole: Partial<Record<Role, Usage>>;
  byStep: Record<string, Usage>;
  byModel: Record<string, Usage>;
  calls: number;
  unpricedCalls: number;
}

/** Expected cost of a call that has not finished yet. */
export interface SpendEstimate {
  costUsd: number;
  tokens: number;
}

/**
 * Spend held for an in-flight call. Settle it with `CostMeter.settle` once the call ends, or
 * `release` it if the call made no billable request.
 */
export interface Reservation {
  readonly testId?: string;
  readonly estimate: SpendEstimate;
  release(): void;
}

function summarize(records: readonly CallRecord[]): CostSummary {
  const s: CostSummary = { total: emptyUsage(), byRole: {}, byStep: {}, byModel: {}, calls: records.length, unpricedCalls: 0 };
  for (const r of records) {
    s.total = addUsage(s.total, r.usage);
    s.byRole[r.role] = addUsage(s.byRole[r.role] ?? emptyUsage(), r.usage);
    s.byModel[r.modelId] = addUsage(s.byModel[r.modelId] ?? emptyUsage(), r.usage);
    if (r.step !== undefined) s.byStep[r.step] = addUsage(s.byStep[r.step] ?? emptyUsage(), r.usage);
    if (r.priceSource === 'unknown') s.unpricedCalls++;
  }
  return s;
}

interface Bucket {
  spent: Usage;
  reservedUsd: number;
  reservedTokens: number;
  inFlight: number;
  records: CallRecord[];
}

interface Waiter {
  testId: string | undefined;
  estimate: SpendEstimate;
  resolve(r: Reservation): void;
  reject(e: unknown): void;
}

/**
 * Tolerance for dollar comparisons. Costs are sums of floats (ten $0.10 calls total
 * $0.9999999999999999), so a limit counts as reached when spend is within this of it, and as
 * exceeded only when spend is more than this over it. Use it for any check against a meter limit.
 */
export const USD_EPSILON = 1e-9;

/** Spend has reached `limit` (within USD_EPSILON). */
export const usdReached = (spent: number, limit: number): boolean => spent >= limit - USD_EPSILON;
/** Spend is over `limit` (by more than USD_EPSILON). */
export const usdOver = (spent: number, limit: number): boolean => spent > limit + USD_EPSILON;

/** Receives an error thrown by an `onRecord` listener, with the record it was called for. */
export type ListenerErrorHandler = (error: unknown, record: CallRecord) => void;

const newBucket = (): Bucket => ({ spent: emptyUsage(), reservedUsd: 0, reservedTokens: 0, inFlight: 0, records: [] });

/**
 * Accumulates the cost of every call for a run, and for each test within it.
 *
 * Concurrency: `reserve` holds the estimated cost of each in-flight call, so parallel calls
 * cannot all start against the same remaining budget. A call is admitted when spend plus
 * reservations plus its own estimate fits under the limit; otherwise it waits (FIFO, cancelled
 * by its AbortSignal) until in-flight calls settle. BudgetExceeded is thrown only from actual
 * spend, never from reservations. A call with nothing else in flight is admitted whenever the
 * limit is not yet reached (so a large `maxOutputTokens` cannot wedge a serial run), which
 * bounds overspend to the overshoot of a single call.
 *
 * `charge` records a call and throws `BudgetExceeded` if a limit is now exceeded.
 * `settle` records a call without throwing and reports whether a limit is now exceeded, so a
 * reply that was already paid for is not thrown away; the next `check`/`reserve` then throws.
 */
export class CostMeter {
  private readonly run: Bucket = newBucket();
  private readonly tests = new Map<string, Bucket>();
  private runLimits: BudgetLimits;
  private defaultTestLimits: BudgetLimits;
  private readonly testLimits = new Map<string, BudgetLimits>();
  private seq = 0;
  private readonly waiters: Waiter[] = [];
  private readonly listeners = new Set<(record: CallRecord) => void>();
  private readonly onListenerError: ListenerErrorHandler;

  /**
   * `onListenerError` receives errors thrown by `onRecord` listeners. By default they are
   * rethrown from a microtask (so they surface as an uncaught exception) rather than from
   * `charge`/`settle`, which have already recorded the call.
   */
  constructor(limits: { run?: BudgetLimits; perTest?: BudgetLimits; onListenerError?: ListenerErrorHandler } = {}) {
    this.runLimits = limits.run ?? {};
    this.defaultTestLimits = limits.perTest ?? {};
    this.onListenerError = limits.onListenerError ?? ((error) => {
      queueMicrotask(() => {
        throw error;
      });
    });
  }

  /** The current run limits. */
  getRunLimits(): BudgetLimits {
    return { ...this.runLimits };
  }

  /** Set or change limits (the runner sets these from the test spec and CLI flags). */
  setRunLimits(limits: BudgetLimits): void {
    this.runLimits = limits;
    this.wake();
  }
  setDefaultTestLimits(limits: BudgetLimits): void {
    this.defaultTestLimits = limits;
    this.wake();
  }
  setTestLimits(testId: string, limits: BudgetLimits): void {
    this.testLimits.set(testId, limits);
    this.wake();
  }

  /**
   * Call `listener` after each call is recorded (by `charge` or `settle`), once totals include
   * it. Lets the runner abort a test as soon as its spend reaches a limit. Returns an unsubscribe.
   * A listener that throws does not stop the others or the recording call: its error goes to
   * `onListenerError` (see the constructor).
   */
  onRecord(listener: (record: CallRecord) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private limitsFor(testId: string): BudgetLimits {
    return this.testLimits.get(testId) ?? this.defaultTestLimits;
  }

  private bucket(testId: string): Bucket {
    let b = this.tests.get(testId);
    if (!b) {
      b = newBucket();
      this.tests.set(testId, b);
    }
    return b;
  }

  /** Throws if the run or test has already reached its limit. */
  check(testId?: string): void {
    this.enforce('run', this.run.spent, this.runLimits, true);
    if (testId !== undefined) this.enforce('test', this.total(testId), this.limitsFor(testId), true);
  }

  /**
   * `check`, then hold `estimate` against the run and test until the call is settled or
   * released. If other in-flight calls already hold enough that this one would not fit, waits
   * for them to settle. Rejects with BudgetExceeded once actual spend reaches a limit, and with
   * LlmAbortedError when `signal` aborts while waiting.
   */
  reserve(testId: string | undefined, estimate: SpendEstimate, signal?: AbortSignal): Promise<Reservation> {
    if (signal?.aborted) return Promise.reject(new LlmAbortedError(signal.reason));
    try {
      if (this.waiters.length === 0) {
        const r = this.tryReserve(testId, estimate);
        if (r) return Promise.resolve(r);
      } else {
        this.check(testId);
      }
    } catch (e) {
      return Promise.reject(e);
    }
    return new Promise<Reservation>((resolve, reject) => {
      const waiter: Waiter = {
        testId,
        estimate,
        resolve: (r) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(r);
        },
        reject: (e) => {
          signal?.removeEventListener('abort', onAbort);
          reject(e);
        },
      };
      const onAbort = (): void => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        waiter.reject(new LlmAbortedError(signal?.reason));
        this.wake();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  /**
   * Synchronous `reserve`: the reservation, or undefined when in-flight reservations leave no
   * room right now. Throws BudgetExceeded only when actual spend has reached a limit.
   */
  tryReserve(testId: string | undefined, estimate: SpendEstimate): Reservation | undefined {
    this.check(testId);
    const tb = testId !== undefined ? this.bucket(testId) : undefined;
    if (!this.fits(this.run, this.runLimits, estimate)) return undefined;
    if (tb && testId !== undefined && !this.fits(tb, this.limitsFor(testId), estimate)) return undefined;
    const hold = (b: Bucket, sign: 1 | -1): void => {
      b.reservedUsd += sign * estimate.costUsd;
      b.reservedTokens += sign * estimate.tokens;
      b.inFlight += sign;
    };
    hold(this.run, 1);
    if (tb) hold(tb, 1);
    let open = true;
    return {
      ...(testId !== undefined ? { testId } : {}),
      estimate,
      release: () => {
        if (!open) return;
        open = false;
        hold(this.run, -1);
        if (tb) hold(tb, -1);
        this.wake();
      },
    };
  }

  /** Admit queued calls, in order, that now fit; fail those whose budget is now spent. */
  private wake(): void {
    for (let i = 0; i < this.waiters.length;) {
      const w = this.waiters[i]!;
      let r: Reservation | undefined;
      try {
        r = this.tryReserve(w.testId, w.estimate);
      } catch (e) {
        this.waiters.splice(i, 1);
        w.reject(e);
        continue;
      }
      if (!r) {
        i++;
        continue;
      }
      this.waiters.splice(i, 1);
      w.resolve(r);
    }
  }

  private fits(b: Bucket, limits: BudgetLimits, est: SpendEstimate): boolean {
    if (b.inFlight === 0) return true; // the at-limit check already passed; a lone call may proceed
    if (limits.usd !== undefined && usdOver(b.spent.costUsd + b.reservedUsd + est.costUsd, limits.usd)) return false;
    const tokens = b.spent.inputTokens + b.spent.outputTokens;
    if (limits.tokens !== undefined && tokens + b.reservedTokens + est.tokens > limits.tokens) return false;
    return true;
  }

  /** Record a call, then throw BudgetExceeded if it took the test or run over its limit. */
  charge(record: Omit<CallRecord, 'seq'>): CallRecord {
    const { record: full, exceeded } = this.settle(undefined, record);
    if (exceeded) throw exceeded;
    return full;
  }

  /**
   * Release `reservation` (if any) and record the call. Never throws for budget reasons:
   * returns the BudgetExceeded error when the call took the test or run over its limit.
   */
  settle(reservation: Reservation | undefined, record: Omit<CallRecord, 'seq'>): { record: CallRecord; exceeded?: BudgetExceeded } {
    const full: CallRecord = { ...record, seq: ++this.seq };
    this.add(this.run, full);
    if (full.testId !== undefined) this.add(this.bucket(full.testId), full);
    // Release after recording the spend, so queued calls see it.
    if (reservation) reservation.release();
    else this.wake();
    const exceeded = this.over('run', this.run.spent, this.runLimits)
      ?? (full.testId !== undefined ? this.over('test', this.total(full.testId), this.limitsFor(full.testId)) : undefined);
    for (const l of [...this.listeners]) {
      try {
        l(full);
      } catch (e) {
        this.onListenerError(e, full);
      }
    }
    return exceeded ? { record: full, exceeded } : { record: full };
  }

  private add(b: Bucket, r: CallRecord): void {
    b.records.push(r);
    b.spent = addUsage(b.spent, r.usage);
  }

  private over(scope: BudgetScope, spent: Usage, limits: BudgetLimits): BudgetExceeded | undefined {
    try {
      this.enforce(scope, spent, limits, false);
      return undefined;
    } catch (e) {
      if (e instanceof BudgetExceeded) return e;
      throw e;
    }
  }

  private enforce(scope: BudgetScope, spent: Usage, limits: BudgetLimits, atLimit: boolean): void {
    const usd = atLimit ? usdReached : usdOver;
    if (limits.usd !== undefined && usd(spent.costUsd, limits.usd)) {
      throw new BudgetExceeded(scope, spent.costUsd, { usd: limits.usd });
    }
    const tokens = spent.inputTokens + spent.outputTokens;
    // Token counts are integers, so they compare exactly.
    if (limits.tokens !== undefined && (atLimit ? tokens >= limits.tokens : tokens > limits.tokens)) {
      throw new BudgetExceeded(scope, spent.costUsd, { tokens: limits.tokens, spentTokens: tokens });
    }
  }

  /** Total for the run, or for one test. O(1): totals are kept as calls are recorded. */
  total(testId?: string): Usage {
    if (testId === undefined) return { ...this.run.spent };
    const b = this.tests.get(testId);
    return b ? { ...b.spent } : emptyUsage();
  }

  calls(testId?: string): readonly CallRecord[] {
    if (testId === undefined) return [...this.run.records];
    return [...(this.tests.get(testId)?.records ?? [])];
  }

  /** Totals per role, per step and per model, for reports. */
  summary(testId?: string): CostSummary {
    return summarize(this.calls(testId));
  }
}
