import { ROLES, usdReached, type Role } from '@appolo/providers';
import type { EffectiveBudget } from './budget.js';
import type { StepRecord, TestBudgetScope, TestResult, TestResultReason } from './run-test.js';

/**
 * Spend against budget: the data the JUnit/summary and web report writers render, and a plain-text
 * summary. A report holds numbers, statuses, test ids and fixed reason codes only. It never copies a
 * step's text or a result's message, so it cannot carry a secret the runner did not already put in
 * a test id.
 *
 * `exceeded` means the limit was reached (used >= limit), which is when the budget stops a test.
 * `fraction` is used / limit, 0 when there is no limit (Infinity).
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
  costUsd: number;
  actionsUsed: number;
  durationMs: number;
  steps: StepBudgetEntry[];
}

export interface TestBudgetReport {
  testId: string;
  status: TestResult['status'];
  /** The test's own time in ms (teardown excluded) against its timeout. */
  time: BudgetUsage;
  /** The test's metered spend (teardown excluded) against `maxCostUsd`. */
  cost: BudgetUsage;
  /** The test's device actions (teardown excluded) against `maxActionsPerTest`. */
  actions: BudgetUsage;
  /** Why the test ended without a verdict, when it did. */
  stop?: { reason: TestResultReason; scope?: TestBudgetScope };
  /** `cost.used` per model role. Roles with no calls are omitted. */
  costByRole: Partial<Record<Role, number>>;
  steps: StepBudgetEntry[];
  /** Listed separately: never part of `time`, `cost` or `actions`. */
  teardown?: TeardownBudgetEntry;
}

/** A test the run did not start: its cost limit was reached (`budget`) or it was cancelled. */
export interface NotStartedTest {
  testId: string;
  notStarted: 'budget' | 'cancelled';
}

export interface Spender {
  testId: string;
  /** The test's spend plus its teardown's. */
  costUsd: number;
}

export interface RunBudgetReport {
  /** Run spend (teardown included) against the run's cost limit. */
  cost: BudgetUsage;
  /** Device actions of all tests, teardown included. */
  actionsUsed: number;
  tests: TestBudgetReport[];
  notStarted: NotStartedTest[];
  /** Tests not started because the run reached its cost limit. */
  notStartedByRunLimit: number;
  /** Tests stopped mid-way by the run's cost limit (`budget`, scope `run`). */
  stoppedByRunLimit: number;
  /** Highest spend first, ties by test id. */
  topSpenders: Spender[];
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
  if (result.reason) report.stop = { reason: result.reason, ...(result.budgetScope ? { scope: result.budgetScope } : {}) };
  if (td) {
    report.teardown = {
      status: td.status,
      skipped: td.message.startsWith('skipped:'),
      costUsd: td.costUsd,
      actionsUsed: td.steps.reduce((n, s) => n + s.actionsUsed, 0),
      durationMs: td.durationMs,
      steps: td.steps.map(stepEntry),
    };
  }
  return report;
}

const isNotStarted = (t: TestBudgetReport | NotStartedTest): t is NotStartedTest => 'notStarted' in t;
const spend = (t: TestBudgetReport): number => t.cost.used + (t.teardown?.costUsd ?? 0);

/**
 * Totals for a run. `run.meter`, when given (a RunBudget passes itself), is the authoritative run
 * spend; without it the tests' spend and teardown spend are summed.
 */
export function runBudgetReport(
  entries: readonly (TestBudgetReport | NotStartedTest)[],
  run: { readonly maxCostUsd: number; readonly meter?: { total(): { costUsd: number } } },
  options: { top?: number } = {},
): RunBudgetReport {
  const tests = entries.filter((t): t is TestBudgetReport => !isNotStarted(t));
  const notStarted = entries.filter(isNotStarted).map((t) => ({ testId: t.testId, notStarted: t.notStarted }));
  const spent = run.meter ? run.meter.total().costUsd : tests.reduce((n, t) => n + spend(t), 0);
  const topSpenders = tests
    .map((t) => ({ testId: t.testId, costUsd: spend(t) }))
    .filter((s) => s.costUsd > 0)
    .sort((a, b) => b.costUsd - a.costUsd || (a.testId < b.testId ? -1 : a.testId > b.testId ? 1 : 0))
    .slice(0, options.top ?? 3);
  return {
    cost: usage(spent, run.maxCostUsd, usdReached),
    actionsUsed: tests.reduce((n, t) => n + t.actions.used + (t.teardown?.actionsUsed ?? 0), 0),
    tests,
    notStarted,
    notStartedByRunLimit: notStarted.filter((t) => t.notStarted === 'budget').length,
    stoppedByRunLimit: tests.filter((t) => t.stop?.reason === 'budget' && t.stop.scope === 'run').length,
    topSpenders,
  };
}

// ---- Plain-text summary ----

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd)) return 'no limit';
  return `$${usd === 0 || Math.abs(usd) >= 0.01 ? usd.toFixed(2) : usd.toFixed(4)}`;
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

/** Test ids are the only caller-supplied text: keep each on one line. */
const oneLine = (s: string): string => [...s].map((c) => (c.charCodeAt(0) < 0x20 || c === '\u007f' ? ' ' : c)).join('');

function verdict(t: TestBudgetReport): string {
  if (!t.stop) return t.status.toUpperCase();
  if (t.stop.reason === 'setup') return 'ERROR: setup';
  return `STOPPED: ${t.stop.reason}${t.stop.scope ? ` (${t.stop.scope})` : ''}`;
}

function testLines(t: TestBudgetReport, idWidth: number): string[] {
  const lines = [[
    oneLine(t.testId).padEnd(idWidth),
    `${formatUsd(t.cost.used)} / ${formatUsd(t.cost.limit)}${percent(t.cost)}`,
    `${t.actions.used}/${Number.isFinite(t.actions.limit) ? t.actions.limit : '-'} actions`,
    `${formatDuration(t.time.used)} / ${formatDuration(t.time.limit)}`,
    verdict(t),
  ].join('  ')];
  const roles = ROLES.filter((r) => t.costByRole[r] !== undefined).map((r) => `${r} ${formatUsd(t.costByRole[r]!)}`);
  if (roles.length) lines.push(`  roles  ${roles.join('  ')}`);
  const td = t.teardown;
  if (td) {
    lines.push(td.skipped
      ? '  teardown  skipped'
      : `  teardown  ${formatUsd(td.costUsd)}  ${td.actionsUsed} actions  ${formatDuration(td.durationMs)}  ${td.status.toUpperCase()}`);
  }
  return lines;
}

/**
 * Plain-text lines (joined with `\n`, no trailing newline), deterministic for a given report: one
 * line per test with cost, actions and time against its limits and its stop reason, then its
 * per-role cost and teardown on indented lines; for a run, the run total, not-started count and top
 * spenders last.
 */
export function formatBudgetSummary(report: TestBudgetReport | RunBudgetReport): string {
  if (!('tests' in report)) return testLines(report, oneLine(report.testId).length).join('\n');
  const width = Math.max(0, ...report.tests.map((t) => oneLine(t.testId).length));
  const lines = report.tests.flatMap((t) => testLines(t, width));
  const cancelled = report.notStarted.length - report.notStartedByRunLimit;
  lines.push([
    `run  ${formatUsd(report.cost.used)} / ${formatUsd(report.cost.limit)}${percent(report.cost)}`,
    `${report.actionsUsed} actions`,
    `${report.tests.length} started`,
    ...(report.stoppedByRunLimit ? [`${report.stoppedByRunLimit} stopped by run limit`] : []),
    ...(report.notStartedByRunLimit ? [`${report.notStartedByRunLimit} not started (run limit)`] : []),
    ...(cancelled ? [`${cancelled} not started (cancelled)`] : []),
  ].join('  '));
  if (report.topSpenders.length) {
    lines.push(`top spenders  ${report.topSpenders.map((s) => `${oneLine(s.testId)} ${formatUsd(s.costUsd)}`).join('  ')}`);
  }
  return lines.join('\n');
}
