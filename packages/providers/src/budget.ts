import { BudgetExceeded, type BudgetScope } from './errors.js';
import { addUsage, emptyUsage, type Role, type Usage } from './types.js';

export interface BudgetLimits {
  /** Max dollars. */
  usd?: number;
  /** Max input + output tokens. */
  tokens?: number;
}

/** One LLM call as it appears in a report. */
export interface CallRecord {
  seq: number;
  role: Role;
  modelId: string;
  testId?: string;
  /** Free-form step label from the caller, e.g. `step-3`. */
  step?: string;
  /** 1 for the first try; 2 for the repair retry of a structured call. */
  attempt: number;
  usage: Usage;
  /** `unknown` when no price is known for the model: cost is 0 and the report should say so. */
  priceSource: 'override' | 'builtin' | 'free' | 'unknown';
  durationMs: number;
  startedAt: string;
}

export interface CostSummary {
  total: Usage;
  byRole: Partial<Record<Role, Usage>>;
  byStep: Record<string, Usage>;
  byModel: Record<string, Usage>;
  calls: number;
  unpricedCalls: number;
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

/**
 * Accumulates the cost of every call for a run, and for each test within it.
 * `charge` records the call first (money already spent shows in the report), then throws
 * `BudgetExceeded` if the test or run limit is now exceeded. `check` throws before a call
 * when a limit is already reached, so no new spend starts.
 */
export class CostMeter {
  private readonly records: CallRecord[] = [];
  private runLimits: BudgetLimits;
  private defaultTestLimits: BudgetLimits;
  private readonly testLimits = new Map<string, BudgetLimits>();
  private seq = 0;

  constructor(limits: { run?: BudgetLimits; perTest?: BudgetLimits } = {}) {
    this.runLimits = limits.run ?? {};
    this.defaultTestLimits = limits.perTest ?? {};
  }

  /** Set or change limits (the runner sets these from the test spec and CLI flags). */
  setRunLimits(limits: BudgetLimits): void {
    this.runLimits = limits;
  }
  setDefaultTestLimits(limits: BudgetLimits): void {
    this.defaultTestLimits = limits;
  }
  setTestLimits(testId: string, limits: BudgetLimits): void {
    this.testLimits.set(testId, limits);
  }

  private limitsFor(testId: string): BudgetLimits {
    return this.testLimits.get(testId) ?? this.defaultTestLimits;
  }

  /** Throws if the run or test has already reached its limit. */
  check(testId?: string): void {
    this.enforce('run', this.total(), this.runLimits, true);
    if (testId !== undefined) this.enforce('test', this.total(testId), this.limitsFor(testId), true);
  }

  /** Record a call, then throw BudgetExceeded if it took the test or run over its limit. */
  charge(record: Omit<CallRecord, 'seq'>): CallRecord {
    const full: CallRecord = { ...record, seq: ++this.seq };
    this.records.push(full);
    this.enforce('run', this.total(), this.runLimits, false);
    if (record.testId !== undefined) this.enforce('test', this.total(record.testId), this.limitsFor(record.testId), false);
    return full;
  }

  private enforce(scope: BudgetScope, spent: Usage, limits: BudgetLimits, atLimit: boolean): void {
    const over = (value: number, limit: number): boolean => (atLimit ? value >= limit : value > limit);
    if (limits.usd !== undefined && over(spent.costUsd, limits.usd)) {
      throw new BudgetExceeded(scope, spent.costUsd, { usd: limits.usd });
    }
    const tokens = spent.inputTokens + spent.outputTokens;
    if (limits.tokens !== undefined && over(tokens, limits.tokens)) {
      throw new BudgetExceeded(scope, spent.costUsd, { tokens: limits.tokens, spentTokens: tokens });
    }
  }

  /** Total for the run, or for one test. */
  total(testId?: string): Usage {
    return summarize(testId === undefined ? this.records : this.records.filter((r) => r.testId === testId)).total;
  }

  calls(testId?: string): readonly CallRecord[] {
    return testId === undefined ? [...this.records] : this.records.filter((r) => r.testId === testId);
  }

  /** Totals per role, per step and per model, for reports. */
  summary(testId?: string): CostSummary {
    return summarize(this.calls(testId));
  }
}
