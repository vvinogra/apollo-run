import { runFlashStep, untilAborted, type FlashEvent, type Profile, type StepResult, type StructuredLlm } from '@appolo/agent';
import type { Driver, Platform } from '@appolo/devices';
import type { CostMeter } from '@appolo/providers';
import type { Assertion, CompiledTest, ResolvedStep, SecretVault, SourceRef } from '@appolo/spec';
import { TestAbortedError, type AbortReason, type BudgetAbortScope, type TestBudget } from './budget.js';

/**
 * A minimal test executor: runs a compiled test's steps through the Flash loop under its
 * TestBudget, and turns a budget abort (timeout, cost limit, run cancel) into an `error` result
 * that still reaches the artifact sink.
 *
 * Action budget: `budget.limits.maxActions` is a running total for the whole test, not a per-step
 * allowance. Each step gets what the earlier steps left (`maxActions - used`), so a test can never
 * perform more than `maxActions` device actions overall; a step that would start with none left
 * fails the test without running.
 */

export type Usage = StepResult['usage'];

/** Outcome of one deterministic check. */
export interface AssertionOutcome {
  passed: boolean;
  message: string;
}

/**
 * Evaluates an `assert:` step or expected_state entry. TODO(appolo-720.3): the runner's assertion
 * engine plugs in here. Without one, a test that contains an assertion ends as `error`: it is
 * never reported passed with its assertions unchecked.
 */
export type AssertionRunner = (
  assertion: Assertion,
  ctx: { driver: Driver; signal: AbortSignal; source: SourceRef },
) => Promise<AssertionOutcome>;

export interface StepRecord {
  /** Position in the executed sequence (setup steps first, then steps, then expected_state assertions). */
  index: number;
  kind: ResolvedStep['kind'];
  /** The step text, or the assertion as JSON. */
  text: string;
  source: SourceRef;
  status: 'passed' | 'failed' | 'inconclusive' | 'error';
  message: string;
  /** The agent's own result, for action steps that returned one. */
  result?: StepResult;
  /** Tokens and cost the step reported. */
  usage: Usage;
  /** What the run's meter charged this test while the step ran (includes calls the step could not report, e.g. after an abort). */
  meteredCostUsd: number;
  actionsUsed: number;
  durationMs: number;
}

export interface TestResult {
  testId: string;
  status: 'passed' | 'failed' | 'error';
  /** Set when the test's budget signal fired: why it was stopped. */
  reason?: AbortReason;
  /** Set when `reason` is `budget`: whether the test's or the run's cost limit was reached. */
  budgetScope?: BudgetAbortScope;
  message: string;
  steps: StepRecord[];
  /** Sum of what the steps reported. */
  usage: Usage;
  /** This test's spend on the run meter (authoritative for the cost limit). */
  meteredCostUsd: number;
  actionsUsed: number;
  durationMs: number;
}

export type TestEvent =
  | { type: 'step-start'; index: number; kind: ResolvedStep['kind']; text: string; source: SourceRef }
  | { type: 'agent'; index: number; event: FlashEvent }
  | { type: 'step-end'; step: StepRecord };

/** Where a test's events and final result go (report, logs, JUnit). */
export interface ArtifactSink {
  /** Events arriving after `finish` was called (from a step still unwinding after an abort) are dropped. */
  onEvent?(event: TestEvent): void;
  /** Called exactly once, also after an abort or an unexpected error. */
  finish(result: TestResult): void | Promise<void>;
}

export interface RunTestInput {
  test: CompiledTest;
  driver: Driver;
  /**
   * The model client, or a factory given the budget's meter. Calls must be charged to
   * `budget.meter` (the factory form guarantees it), or the cost limit never trips.
   */
  llm: StructuredLlm | ((meter: CostMeter) => StructuredLlm);
  /** Started for this test (`RunBudget.startTest`). runTest disposes it. */
  budget: TestBudget;
  sink: ArtifactSink;
  profile?: Profile;
  /** The test's app ids, the app under test first. */
  appIds?: readonly string[];
  platform?: Platform;
  /** The env vault; the test's declared secrets (`test.secrets`) are typed from it. */
  vault?: SecretVault;
  assertions?: AssertionRunner;
}

const zero = (): Usage => ({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
const addUsage = (to: Usage, u: Usage): void => {
  to.inputTokens += u.inputTokens;
  to.outputTokens += u.outputTokens;
  to.costUsd += u.costUsd;
};
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The expected_state text entries, joined; assert entries are left to the assertion runner. */
export function expectedText(test: Pick<CompiledTest, 'expected_state'>): string | undefined {
  const text = test.expected_state.flatMap((s) => (s.kind === 'action' ? [s.text] : [])).join('\n');
  return text || undefined;
}

/**
 * Run `test` and report it to `sink`. Never rejects because of the test itself: a budget abort,
 * a step error or an unexpected throw all become a result, and `sink.finish` is always called
 * (its own error is the only thing that propagates). After the budget signal fires the test
 * completes promptly, even if a driver or model call ignores the signal.
 */
export async function runTest(input: RunTestInput): Promise<TestResult> {
  const { test, driver, budget, sink } = input;
  const signal = budget.signal;
  let llm: StructuredLlm | undefined;
  const steps: StepRecord[] = [];
  const usage = zero();
  let actionsUsed = 0;
  let finished = false;
  const emit = (e: TestEvent): void => {
    if (!finished) sink.onEvent?.(e);
  };

  const sequence = [...test.setup, ...test.steps];
  const lastActionIndex = sequence.findLastIndex((s) => s.kind === 'action');
  const expected = expectedText(test);
  const checks = test.expected_state.filter((s) => s.kind === 'assert');

  let outcome: Pick<TestResult, 'status' | 'message'> = { status: 'passed', message: 'all steps passed' };

  const aborted = (): Pick<TestResult, 'status' | 'message'> => ({
    status: 'error',
    message: signal.reason instanceof TestAbortedError ? signal.reason.message : `test ${test.id} aborted`,
  });

  const runStep = async (step: ResolvedStep, index: number, opts: { expected?: string }): Promise<StepRecord> => {
    const text = step.kind === 'action' ? step.text : JSON.stringify(step.assert);
    emit({ type: 'step-start', index, kind: step.kind, text, source: step.source });
    const spentBefore = budget.spentUsd();
    const startedAt = budget.elapsedMs();
    const record: StepRecord = {
      index, kind: step.kind, text, source: step.source, status: 'error', message: '', usage: zero(), meteredCostUsd: 0, actionsUsed: 0, durationMs: 0,
    };
    try {
      if (step.kind === 'assert') {
        if (!input.assertions) {
          record.message = 'assertions are not run yet (no assertion runner); the test cannot pass unchecked';
        } else {
          const r = await untilAborted(input.assertions(step.assert, { driver, signal, source: step.source }), signal);
          record.status = r.passed ? 'passed' : 'failed';
          record.message = r.message;
        }
      } else {
        const remaining = budget.limits.maxActions - actionsUsed;
        if (remaining < 1) {
          record.status = 'failed';
          record.message = `action budget of ${budget.limits.maxActions} used up before this step`;
        } else {
          const result = await untilAborted(runFlashStep({
            goal: step.text,
            ...(opts.expected !== undefined ? { expected: opts.expected } : {}),
            driver,
            llm: llm!,
            signal,
            maxActions: remaining,
            testId: budget.testId,
            step: String(index),
            ...(input.profile ? { profile: input.profile } : {}),
            ...(input.appIds ? { appIds: input.appIds } : {}),
            ...(input.platform ? { platform: input.platform } : {}),
            ...(input.vault ? { secrets: { vault: input.vault, testSecrets: test.secrets } } : {}),
            onEvent: (event) => emit({ type: 'agent', index, event }),
          }), signal);
          record.result = result;
          record.status = result.status;
          record.message = result.reason;
          record.usage = { ...result.usage };
          record.actionsUsed = result.actionsUsed ?? result.actions.length;
        }
      }
    } catch (err) {
      // An abort (the step raced against the signal) or an unexpected throw: the step is an error.
      record.status = 'error';
      record.message = signal.aborted ? 'aborted' : messageOf(err);
    }
    record.meteredCostUsd = budget.spentUsd() - spentBefore;
    record.durationMs = budget.elapsedMs() - startedAt;
    return record;
  };

  try {
    llm = typeof input.llm === 'function' ? input.llm(budget.meter) : input.llm;
    const all: { step: ResolvedStep; expected?: string }[] = [
      ...sequence.map((step, i) => ({ step, ...(i === lastActionIndex && expected !== undefined ? { expected } : {}) })),
      ...checks.map((step) => ({ step })),
    ];
    for (const [index, { step, expected: exp }] of all.entries()) {
      if (signal.aborted) break;
      const record = await runStep(step, index, exp !== undefined ? { expected: exp } : {});
      steps.push(record);
      addUsage(usage, record.usage);
      actionsUsed += record.actionsUsed;
      emit({ type: 'step-end', step: record });
      if (signal.aborted) break;
      if (record.status !== 'passed') {
        // A failed step is a product failure; anything else (inconclusive, error) means no verdict.
        outcome = { status: record.status === 'failed' ? 'failed' : 'error', message: `step ${index + 1} (${record.text}): ${record.message}` };
        break;
      }
    }
    // An abort wins over whatever the step made of it (its own 'aborted' error, or a verdict
    // reached by a call that crossed the cost limit): the test was stopped by its budget.
    if (signal.aborted) outcome = aborted();
  } catch (err) {
    outcome = signal.aborted ? aborted() : { status: 'error', message: `unexpected error: ${messageOf(err)}` };
  }

  const result: TestResult = {
    testId: test.id,
    ...outcome,
    ...(signal.aborted && budget.reason ? { reason: budget.reason } : {}),
    ...(signal.aborted && budget.budgetScope ? { budgetScope: budget.budgetScope } : {}),
    steps,
    usage,
    meteredCostUsd: budget.spentUsd(),
    actionsUsed,
    durationMs: budget.elapsedMs(),
  };
  try {
    budget.dispose();
  } finally {
    finished = true;
    await sink.finish(result);
  }
  return result;
}
