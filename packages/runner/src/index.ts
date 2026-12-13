export interface Budgets {
  /** Per LLM call. Every call gets an AbortSignal. */
  callTimeoutMs: number;
  testTimeoutS: number;
  runTimeoutS: number;
  maxActionsPerStep: number;
  maxCostUsdPerTest: number;
  maxCostUsdPerRun: number;
}

export const DEFAULT_BUDGETS: Budgets = {
  callTimeoutMs: 60_000,
  testTimeoutS: 600,
  runTimeoutS: 3_600,
  maxActionsPerStep: 25,
  maxCostUsdPerTest: 1,
  maxCostUsdPerRun: 20,
};

export type Outcome = 'passed' | 'failed' | 'flaky' | 'error' | 'skipped';

/** Exit codes: 0 all passed (flaky counts as passed unless --strict), 1 any failed, 2 config or infra error. */
export const EXIT = { ok: 0, failed: 1, error: 2 } as const;
