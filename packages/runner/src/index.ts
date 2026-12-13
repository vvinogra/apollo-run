export {
  BudgetConfigError,
  DEFAULT_BUDGETS,
  MAX_TIMER_MS,
  RunBudget,
  RunBudgetExhaustedError,
  TestAbortedError,
  TestIdReusedError,
  resolveTestBudget,
  systemClock,
  validateRunBudgetConfig,
  type AbortReason,
  type BudgetAbortScope,
  type BudgetValues,
  type Budgets,
  type Clock,
  type EffectiveBudget,
  type RunBudgetConfig,
  type RunBudgetOptions,
  type TestBudget,
  type TestBudgetSpec,
} from './budget.js';
export {
  formatBudgetSummary,
  formatDuration,
  formatUsd,
  formatUsdAgainst,
  runBudgetReport,
  testBudgetReport,
  type BudgetUsage,
  type NotStartedTest,
  type RunBudgetReport,
  type Spender,
  type StepBudgetEntry,
  type TeardownBudgetEntry,
  type TestBudgetReport,
} from './budget-report.js';
export {
  DEFAULT_GRACE_MS,
  DEFAULT_TEARDOWN_TIMEOUT_MS,
  SinkError,
  expectedText,
  runTest,
  type ArtifactSink,
  type AssertionOutcome,
  type AssertionRunner,
  type RunTestInput,
  type StepRecord,
  type TeardownResult,
  type TestBudgetScope,
  type TestEvent,
  type TestResult,
  type TestResultReason,
} from './run-test.js';

export type Outcome = 'passed' | 'failed' | 'flaky' | 'error' | 'skipped';

/** Exit codes: 0 all passed (flaky counts as passed unless --strict), 1 any failed, 2 config or infra error. */
export const EXIT = { ok: 0, failed: 1, error: 2 } as const;
