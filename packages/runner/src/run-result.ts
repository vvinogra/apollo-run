import path from 'node:path';
import { formatUsd } from './budget-report.js';
import { RUN_RESULT_SCHEMA_VERSION, type RunResultJson, type RunResultNotPassed, type RunResultProblem } from './cli-output-schema.js';
import { codedError } from './error-codes.js';
import { outcomeFor, problemCode, type RunProblem } from './exit-codes.js';
import { didNotPass } from './last-failed.js';
import { oneLine } from './progress.js';
import type { RunSuiteResult } from './run-suite.js';
import { EVENTS_FILE } from './sink.js';

/**
 * The result of `apollo-run run --json` (openspec/specs/ci-reporting, "Result of a run as JSON"),
 * built from what a run returned: concise, so a program can decide its next step from it, with
 * pointers to the rest (`reports`, each test's `artifactsDir`, `next`). The model and its field
 * descriptions are in cli-output-schema.ts.
 *
 * The text `apollo-run run` prints without `--json` is a view of the same data: its error lines
 * are this document's `problems`, and its next-step lines are `next`.
 */

/** Longest `message` of a test in the result; `summary.json` has it whole. */
export const MAX_RESULT_MESSAGE = 500;

/** `file` relative to `cwd` when it is inside it (`.` for `cwd` itself), else absolute. */
export function shownPath(file: string, cwd: string): string {
  const abs = path.resolve(cwd, file);
  const rel = path.relative(cwd, abs);
  if (rel === '') return '.';
  return rel.startsWith('..') || path.isAbsolute(rel) ? abs : rel;
}

/** A path as a shell argument: quoted when it has a character a shell would split or expand. */
const shellArg = (arg: string): string => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll('\'', '\'\\\'\'')}'`);

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** A run problem as the result lists it: its code, and its hint (its own, else the code's). */
export function resultProblem(p: RunProblem, scrub: (text: string) => string = (t) => t): RunResultProblem {
  const coded = codedError(problemCode(p), scrub(p.message), p.hint === undefined ? undefined : scrub(p.hint));
  return { ...coded, testId: p.testId ?? null, warning: p.warning ?? false };
}

/** What a run returned, as `runResultJson` reads it (a `RunFromOptionsResult` fits). */
export type RunResultSource = Pick<RunSuiteResult, 'summary' | 'problems' | 'reports' | 'devices' | 'budget' | 'cancelled' | 'exitCode' | 'configFailed' | 'notStarted'> & {
  /** Absolute. */
  artifactsDir: string;
  scrub?(text: string): string;
};

export interface RunResultOptions {
  /** The directory the command ran in: paths inside it are given relative to it. */
  cwd: string;
  /** `--strict`: a flaky test did not pass. */
  strict: boolean;
}

/**
 * Why a stopped run stopped, as problems: a cancel, and the run's cost limit. Neither is a problem
 * of the run itself (in `summary.json` the tests that did not start say it); the result names them
 * so a reader does not have to infer them.
 */
function stopProblems(run: RunResultSource): RunResultProblem[] {
  const out: RunResultProblem[] = [];
  const notStarted = (why: string): number => run.notStarted.filter((t) => t.notStarted === why).length;
  if (run.cancelled) {
    const n = notStarted('cancelled');
    out.push({ ...codedError('cancelled_by_signal', `the run was cancelled${n ? `: ${count(n, 'test')} did not start` : ''}`), testId: null, warning: false });
  }
  const { notStartedByRunLimit, stoppedByRunLimit, cost } = run.budget;
  if (notStartedByRunLimit + stoppedByRunLimit > 0) {
    const parts = [
      ...(stoppedByRunLimit ? [`${count(stoppedByRunLimit, 'test')} ${stoppedByRunLimit === 1 ? 'was' : 'were'} stopped`] : []),
      ...(notStartedByRunLimit ? [`${count(notStartedByRunLimit, 'test')} did not start`] : []),
    ];
    out.push({
      ...codedError('cost_limit_reached', `the run reached its cost limit${Number.isFinite(cost.limit) ? ` of ${formatUsd(cost.limit)}` : ''}: ${parts.join(', ')}`),
      testId: null,
      warning: false,
    });
  }
  return out;
}

/** The run in one sentence. */
function sentence(run: RunResultSource, problems: readonly RunResultProblem[]): string {
  const t = run.summary.totals;
  const real = problems.filter((p) => !p.warning).length;
  if (run.configFailed) return `the run did not start: ${count(real, 'problem')} to fix`;
  if (t.tests === 0) return `no test ran${real ? `: ${count(real, 'problem')}` : ''}`;
  const parts = [
    ...(t.passed ? [`${t.passed} passed${t.flaky ? ` (${t.flaky} flaky)` : ''}`] : []),
    ...(t.failed ? [`${t.failed} failed`] : []),
    ...(t.errors ? [count(t.errors, 'error')] : []),
    ...(t.skipped ? [`${t.skipped} skipped`] : []),
  ];
  const stop = problems.find((p) => p.code === 'cancelled_by_signal') ? '; the run was cancelled' : problems.find((p) => p.code === 'cost_limit_reached') ? '; the run reached its cost limit' : '';
  return `${count(t.tests, 'test')}: ${parts.join(', ')}${stop}`;
}

/**
 * The directory of the last attempt of a test that ran: where its last `events.jsonl` is. A
 * summary's artifact paths are relative to the directory the run was started in.
 */
function lastAttemptDir(artifacts: readonly string[]): string | null {
  const events = artifacts.filter((a) => path.basename(a) === EVENTS_FILE).at(-1);
  return events === undefined ? null : path.dirname(events) || '.';
}

/** The result of a run, as `apollo-run run --json` prints it. */
export function runResultJson(run: RunResultSource, options: RunResultOptions): RunResultJson {
  const scrub = run.scrub ?? ((text: string): string => text);
  const { summary } = run;
  const shown = (file: string): string => shownPath(file, options.cwd);
  const problems = [...run.problems.map((p) => resultProblem(p, scrub)), ...stopProblems(run)];
  // Without `noDevice`: a test skipped for its platform did not fail this run. --last-failed runs it again all the same.
  const notPassed = summary.tests
    .filter((t) => didNotPass({ status: t.status, type: t.type }, options.strict))
    .map((t): RunResultNotPassed => ({
      id: t.id,
      file: t.file,
      status: t.status as RunResultNotPassed['status'],
      type: t.type,
      message: oneLine(t.message ?? '', MAX_RESULT_MESSAGE),
      attempts: t.attempts,
      devices: (run.devices[t.id] ?? []).map((d) => ({ ...d })),
      artifactsDir: lastAttemptDir(t.artifacts),
    }));
  const artifactsDir = shown(run.artifactsDir);
  const reports = run.reports ? { junit: shown(run.reports.junit), summary: shown(run.reports.summary), json: shown(run.reports.json) } : null;
  const { notFinished: _notFinished, ...totals } = summary.totals;
  return {
    schemaVersion: RUN_RESULT_SCHEMA_VERSION,
    message: sentence(run, problems),
    outcome: outcomeFor(run.exitCode),
    exitCode: run.exitCode,
    cancelled: run.cancelled,
    totals,
    durationMs: summary.durationMs,
    cost: { usedUsd: summary.budget?.costUsd ?? summary.costUsd, limitUsd: summary.budget?.limitUsd ?? null },
    notPassed,
    problems,
    reports,
    artifactsDir,
    next: reports && run.exitCode !== 0
      ? [
          `Results: ${reports.summary} (for a program: ${reports.json})`,
          `Open the report: apollo-run report ${shellArg(artifactsDir)}`,
          ...(notPassed.length
            ? [`Rerun what did not pass: apollo-run run --last-failed${artifactsDir === 'artifacts' ? '' : ` --artifacts ${shellArg(artifactsDir)}`} (with your other flags)`]
            : []),
        ]
      : [],
  };
}

/**
 * The result of a run that had nothing to run and is not an error: `--last-failed` after a run in
 * which every test passed. Outcome `passed`, exit code 0, no totals, no reports of its own.
 */
export function emptyRunResult(input: { message: string; artifactsDir: string; cwd: string }): RunResultJson {
  return {
    schemaVersion: RUN_RESULT_SCHEMA_VERSION,
    message: input.message,
    outcome: 'passed',
    exitCode: 0,
    cancelled: false,
    totals: { tests: 0, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 },
    durationMs: null,
    cost: { usedUsd: 0, limitUsd: null },
    notPassed: [],
    problems: [],
    reports: null,
    artifactsDir: shownPath(input.artifactsDir, input.cwd),
    next: [],
  };
}
