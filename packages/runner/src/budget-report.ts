import { ROLES, usdReached, type Role } from '@apollo-run/providers';
import type { AbortReason, BudgetAbortScope, EffectiveBudget } from './budget.js';
import type { StepRecord, TestBudgetScope, TestResult, TestResultReason } from './run-test.js';

/**
 * Spend against budget: the data the JUnit/summary and web report writers render, and a plain-text
 * summary. A report holds numbers, statuses, test ids and fixed reason codes only. It never copies a
 * step's text or a result's message, so it cannot carry a secret the runner did not already put in
 * a test id.
 *
 * `exceeded` means the limit was reached (used >= limit), which is when the budget stops a test.
 * `fraction` is used / limit, 0 when there is no limit (Infinity) or the limit is 0 (then
 * `exceeded` is true).
 */

export interface BudgetUsage {
  used: number;
  limit: number;
  fraction: number;
  exceeded: boolean;
}

export interface StepBudgetEntry {
  index: number;
  kind: StepRecord['kind'];
  status: StepRecord['status'];
  /** What the meter charged while the step ran. */
  costUsd: number;
  actionsUsed: number;
  durationMs: number;
}

export interface TeardownBudgetEntry {
  status: 'passed' | 'failed' | 'error';
  /** Teardown did not run (run cancelled, or a step was still running on the device). */
  skipped: boolean;
  /** Why teardown's own budget stopped it (or, for `cancelled`, skipped it), when it did. */
  stop?: { reason: AbortReason; scope?: BudgetAbortScope };
  costUsd: number;
  actionsUsed: number;
  durationMs: number;
  steps: StepBudgetEntry[];
}

export interface TestBudgetReport {
  testId: string;
  status: TestResult['status'];
  /**
   * The test's own time in ms (teardown excluded) against its timeout. For a retried test, the
   * last attempt's (each attempt has its own limits); the others' are in `retriedDurationMs`.
   */
  time: BudgetUsage;
  /** The test's metered spend (teardown excluded) against `maxCostUsd`. For a retried test, the last attempt's. */
  cost: BudgetUsage;
  /** The test's actions (teardown excluded; tapping a field and typing into it is one) against `maxActionsPerTest`. For a retried test, the last attempt's. */
  actions: BudgetUsage;
  /** Why the test ended without a verdict, when it did. */
  stop?: { reason: TestResultReason; scope?: TestBudgetScope };
  /** `cost.used` per model role. Roles with no calls are omitted. */
  costByRole: Partial<Record<Role, number>>;
  steps: StepBudgetEntry[];
  /** Listed separately: never part of `time`, `cost` or `actions`. */
  teardown?: TeardownBudgetEntry;
  /** When the test was retried: the other attempts' spend (teardown included). Not part of `cost`; counted in the run's top spenders. */
  retriedCostUsd?: number;
  /** When the test was retried: the other attempts' device actions (teardown included). Not part of `actions`; counted in the run's `actionsUsed`. */
  retriedActions?: number;
  /** When the test was retried: the other attempts' time (teardown included). Not part of `time`. */
  retriedDurationMs?: number;
  /** The test's last retry was stopped by the run's cost limit (its failed result before that stands). Counted in `stoppedByRunLimit`. */
  retryStoppedByRunLimit?: boolean;
  /** When the replay cache was read: action steps replayed from it (`hits`), run live (`misses`) and, of those, self-healed (`healed`: heals the write after the test stored). For a retried test, summed over every attempt. */
  cache?: { hits: number; misses: number; healed: number };
}

/**
 * A test the run did not start: its cost limit was reached (`budget`), it was cancelled, or the
 * runner stopped on an earlier programmer error before reaching it (`aborted`).
 */
export interface NotStartedTest {
  testId: string;
  notStarted: 'budget' | 'cancelled' | 'aborted';
}

export interface Spender {
  testId: string;
  /** The test's spend plus its teardown's, over every attempt. */
  costUsd: number;
}

export interface RunBudgetReport {
  /** Run spend (teardown included) against the run's cost limit. */
  cost: BudgetUsage;
  /** Device actions of all tests, teardown and every attempt of a retried test included. */
  actionsUsed: number;
  tests: TestBudgetReport[];
  notStarted: NotStartedTest[];
  /** Tests not started because the run reached its cost limit. */
  notStartedByRunLimit: number;
  /** Tests skipped for the run's platform (runSuite's `skipped`): never started, nothing spent. Absent when none. */
  platformSkipped?: number;
  /**
   * Tests stopped mid-way by the run's cost limit (status `error`, `budget`, scope `run`), or whose
   * last retry was (`retryStoppedByRunLimit`). A `failed` verdict on its own is not counted.
   */
  stoppedByRunLimit: number;
  /** Highest spend first, ties by test id. */
  topSpenders: Spender[];
  /** Sum of the tests' `cache` counts, when any test read the replay cache. */
  cache?: { hits: number; misses: number; healed: number };
}

function usage(used: number, limit: number, reached: (used: number, limit: number) => boolean): BudgetUsage {
  const bounded = Number.isFinite(limit) && limit > 0;
  return { used, limit, fraction: bounded ? used / limit : 0, exceeded: reached(used, limit) };
}
const atLeast = (used: number, limit: number): boolean => used >= limit;

const stepEntry = (s: StepRecord): StepBudgetEntry => ({
  index: s.index, kind: s.kind, status: s.status, costUsd: s.meteredCostUsd, actionsUsed: s.actionsUsed, durationMs: s.durationMs,
});

/** One test's spend against its effective budget. */
export function testBudgetReport(result: TestResult, limits: EffectiveBudget): TestBudgetReport {
  const td = result.teardown;
  const teardownMs = td?.durationMs ?? 0;
  const costByRole: Partial<Record<Role, number>> = {};
  for (const role of ROLES) {
    const c = result.costByRole[role];
    if (c !== undefined) costByRole[role] = c;
  }
  const report: TestBudgetReport = {
    testId: result.testId,
    status: result.status,
    time: usage(Math.max(0, result.durationMs - teardownMs), limits.timeoutMs, atLeast),
    cost: usage(result.meteredCostUsd, limits.maxCostUsd, usdReached),
    actions: usage(result.actionsUsed, limits.maxActionsPerTest, atLeast),
    costByRole,
    steps: result.steps.map(stepEntry),
  };
  if (result.retriedCostUsd) report.retriedCostUsd = result.retriedCostUsd;
  if (result.retriedActions) report.retriedActions = result.retriedActions;
  if (result.retriedDurationMs) report.retriedDurationMs = result.retriedDurationMs;
  if (result.retryStoppedByRunLimit) report.retryStoppedByRunLimit = true;
  if (result.cache) report.cache = { hits: result.cache.hits, misses: result.cache.misses, healed: result.cache.healed ?? 0 };
  if (result.reason) report.stop = { reason: result.reason, ...(result.budgetScope ? { scope: result.budgetScope } : {}) };
  if (td) {
    report.teardown = {
      status: td.status,
      skipped: td.skipped,
      ...(td.reason ? { stop: { reason: td.reason, ...(td.budgetScope ? { scope: td.budgetScope } : {}) } } : {}),
      costUsd: td.costUsd,
      actionsUsed: td.steps.reduce((n, s) => n + s.actionsUsed, 0),
      durationMs: td.durationMs,
      steps: td.steps.map(stepEntry),
    };
  }
  return report;
}

const isNotStarted = (t: TestBudgetReport | NotStartedTest): t is NotStartedTest => 'notStarted' in t;
/** Every attempt's spend, teardown included. */
const spend = (t: TestBudgetReport): number => t.cost.used + (t.teardown?.costUsd ?? 0) + (t.retriedCostUsd ?? 0);

/**
 * Totals for a run. `run.meter`, when given (a RunBudget passes itself), is the authoritative run
 * spend; without it the tests' spend and teardown spend are summed.
 */
export function runBudgetReport(
  entries: readonly (TestBudgetReport | NotStartedTest)[],
  run: { readonly maxCostUsd: number; readonly meter?: { total(): { costUsd: number } } },
  /** `top`: how many top spenders to list (default 3; negative or fractional values are clamped down). */
  options: { top?: number } = {},
): RunBudgetReport {
  const tests = entries.filter((t): t is TestBudgetReport => !isNotStarted(t));
  const notStarted = entries.filter(isNotStarted).map((t) => ({ testId: t.testId, notStarted: t.notStarted }));
  const spent = run.meter ? run.meter.total().costUsd : tests.reduce((n, t) => n + spend(t), 0);
  const topSpenders = tests
    .map((t) => ({ testId: t.testId, costUsd: spend(t) }))
    .filter((s) => s.costUsd > 0)
    .sort((a, b) => b.costUsd - a.costUsd || (a.testId < b.testId ? -1 : a.testId > b.testId ? 1 : 0))
    .slice(0, Math.max(0, Math.floor(options.top ?? 3)));
  const cached = tests.filter((t) => t.cache);
  return {
    ...(cached.length
      ? {
        cache: {
          hits: cached.reduce((n, t) => n + t.cache!.hits, 0),
          misses: cached.reduce((n, t) => n + t.cache!.misses, 0),
          healed: cached.reduce((n, t) => n + t.cache!.healed, 0),
        },
      }
      : {}),
    cost: usage(spent, run.maxCostUsd, usdReached),
    actionsUsed: tests.reduce((n, t) => n + t.actions.used + (t.teardown?.actionsUsed ?? 0) + (t.retriedActions ?? 0), 0),
    tests,
    notStarted,
    notStartedByRunLimit: notStarted.filter((t) => t.notStarted === 'budget').length,
    stoppedByRunLimit: tests.filter((t) => (t.status === 'error' && t.stop?.reason === 'budget' && t.stop.scope === 'run') || t.retryStoppedByRunLimit).length,
    topSpenders,
  };
}

// ---- Plain-text summary ----

const usdDecimals = (usd: number): number => (usd === 0 || Math.abs(usd) >= 0.01 ? 2 : 4);

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd)) return 'no limit';
  return `$${usd.toFixed(usdDecimals(usd))}`;
}

/**
 * `used / limit` for a cost usage. One rule: both amounts get the same number of decimals, the
 * fewest (starting from formatUsd's) at which the shown amounts compare the way the budget check
 * did: shown used >= shown limit exactly when `exceeded`. So $0.996 of $1 not reached shows as
 * `$0.996 / $1.000`, never `$1.00 / $1.00`, and the percent (rounded down, at most 99 when not
 * reached) never contradicts the amounts.
 */
export function formatUsdAgainst(u: BudgetUsage): string {
  if (!Number.isFinite(u.limit)) return `${formatUsd(u.used)} / ${formatUsd(u.limit)}`;
  const first = Math.max(usdDecimals(u.used), usdDecimals(u.limit));
  let d = first;
  for (; d < 12; d++) {
    const used = Number(u.used.toFixed(d));
    const limit = Number(u.limit.toFixed(d));
    if (u.exceeded ? used >= limit : used < limit) break;
  }
  return `$${u.used.toFixed(d)} / $${u.limit.toFixed(d)}`;
}

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms)) return 'no limit';
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const total = Math.round(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h ? `${h}h` : '', m ? `${m}m` : '', s ? `${s}s` : ''].join('') || '0s';
}

/** Whole percent, rounded down so a limit not yet reached never shows 100%. */
function percent(u: BudgetUsage): string {
  if (!Number.isFinite(u.limit) || u.limit <= 0) return '';
  const p = Math.floor(u.fraction * 100 + 1e-9);
  return ` (${u.exceeded ? Math.max(100, p) : Math.min(99, p)}%)`;
}

/**
 * Test ids are the only caller-supplied text: keep each on one line and in reading order. Control
 * characters (C0 and C1), format characters (bidi overrides, zero-width) and the Unicode line and
 * paragraph separators become a space.
 */
const oneLine = (s: string): string => s.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ');
/** Width in code points, so an astral character counts once. */
const width = (s: string): number => Array.from(s).length;
const pad = (s: string, w: number): string => s + ' '.repeat(Math.max(0, w - width(s)));

/**
 * `PASSED`/`FAILED`/`ERROR` with no stop; `ERROR: setup` or `ERROR: infra`; `STOPPED: <reason> (<scope>)` when the
 * budget ended it without a verdict; `FAILED (<reason>: <scope>)` when a failed verdict stands and
 * the budget also tripped.
 */
function verdict(status: TestBudgetReport['status'], stop: TestBudgetReport['stop']): string {
  if (!stop) return status.toUpperCase();
  if (stop.reason === 'setup' || stop.reason === 'infra') return `ERROR: ${stop.reason}`;
  if (status === 'failed') return `FAILED (${stop.reason}${stop.scope ? `: ${stop.scope}` : ''})`;
  return `STOPPED: ${stop.reason}${stop.scope ? ` (${stop.scope})` : ''}`;
}

function testLines(t: TestBudgetReport, idWidth: number): string[] {
  const lines = [[
    pad(oneLine(t.testId), idWidth),
    `${formatUsdAgainst(t.cost)}${percent(t.cost)}`,
    `${t.actions.used}/${Number.isFinite(t.actions.limit) ? t.actions.limit : '-'} actions`,
    `${formatDuration(t.time.used)} / ${formatDuration(t.time.limit)}`,
    verdict(t.status, t.stop),
  ].join('  ')];
  const roles = ROLES.filter((r) => t.costByRole[r] !== undefined).map((r) => `${r} ${formatUsd(t.costByRole[r]!)}`);
  if (roles.length) lines.push(`  roles  ${roles.join('  ')}`);
  const td = t.teardown;
  if (td) {
    lines.push(td.skipped
      ? `  teardown  skipped${td.stop ? ` (${td.stop.reason})` : ''}`
      : `  teardown  ${formatUsd(td.costUsd)}  ${td.actionsUsed} actions  ${formatDuration(td.durationMs)}  ${verdict(td.status, td.stop)}`);
  }
  if (t.retriedCostUsd || t.retriedActions || t.retriedDurationMs) {
    lines.push(`  other attempts  ${formatUsd(t.retriedCostUsd ?? 0)}  ${t.retriedActions ?? 0} actions  ${formatDuration(t.retriedDurationMs ?? 0)}`);
  }
  if (t.retryStoppedByRunLimit) lines.push('  last retry  STOPPED: budget (run)');
  if (t.cache) lines.push(`  cache  ${t.cache.hits} replayed  ${t.cache.misses} live  ${t.cache.healed} healed`);
  return lines;
}

/**
 * Plain-text lines (joined with `\n`, no trailing newline), deterministic for a given report: one
 * line per test with cost, actions and time against its limits and its stop reason, then its
 * per-role cost, teardown and replay-cache counts on indented lines; for a run, the run total,
 * not-started and platform-skipped counts, replay-cache totals and top spenders last.
 */
export function formatBudgetSummary(report: TestBudgetReport | RunBudgetReport): string {
  if (!('tests' in report)) return testLines(report, width(oneLine(report.testId))).join('\n');
  const idWidth = Math.max(0, ...report.tests.map((t) => width(oneLine(t.testId))));
  const lines = report.tests.flatMap((t) => testLines(t, idWidth));
  const cancelled = report.notStarted.filter((t) => t.notStarted === 'cancelled').length;
  const aborted = report.notStarted.filter((t) => t.notStarted === 'aborted').length;
  lines.push([
    `run  ${formatUsdAgainst(report.cost)}${percent(report.cost)}`,
    `${report.actionsUsed} actions`,
    `${report.tests.length} started`,
    ...(report.stoppedByRunLimit ? [`${report.stoppedByRunLimit} stopped by run limit`] : []),
    ...(report.notStartedByRunLimit ? [`${report.notStartedByRunLimit} not started (run limit)`] : []),
    ...(cancelled ? [`${cancelled} not started (cancelled)`] : []),
    ...(aborted ? [`${aborted} not started (runner error)`] : []),
    ...(report.platformSkipped ? [`${report.platformSkipped} skipped (platform)`] : []),
  ].join('  '));
  if (report.cache) lines.push(`cache  ${report.cache.hits} steps replayed  ${report.cache.misses} live  ${report.cache.healed} healed`);
  if (report.topSpenders.length) {
    lines.push(`top spenders  ${report.topSpenders.map((s) => `${oneLine(s.testId)} ${formatUsd(s.costUsd)}`).join('  ')}`);
  }
  return lines.join('\n');
}
