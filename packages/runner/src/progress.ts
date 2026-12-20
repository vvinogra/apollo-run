import { sanitizeForTerminal } from '@apollo-run/security';
import type { CompiledTest } from '@apollo-run/spec';
import { formatDuration, formatUsd } from './budget-report.js';
import type { TestResult } from './run-test.js';

/**
 * A run as a watcher follows it (openspec/specs/ci-reporting, "Progress on stderr"): what runSuite
 * says as it goes (`RunProgress`), and the lines `apollo-run run` writes to stderr from it.
 *
 * Every line stands on its own, so the lines of tests running at once (shards) can interleave: a
 * test's position in the run's order and the total (`[3/12]`), its id, then what happened.
 *
 *   running 12 tests, up to 2 at once
 *   [3/12] auth/login: started on emulator-5554 (android)
 *   [3/12] auth/login: retry 1 of 2 on emulator-5554 (android); attempt 1 failed after 40s: no Sign in button
 *   [3/12] auth/login: flaky (passed on attempt 2) in 1m25s, $0.03 on emulator-5554 (android)
 *   [4/12] cart/add: failed (assertion) in 12s, $0.01 on emulator-5556 (android): expected "2 items", got "1 item"
 *   [5/12] cart/pay: error (infra): not run: no device: none connected
 *   [6/12] cart/empty: skipped (cancelled): not started: the run was cancelled
 *
 * The position is the test's place in the run's order, the same in all of its lines. A start line
 * is written once the test's device is leased (so it can name it); a test that never got one has a
 * finish line only. Ids, device names and messages come from test files, devices, the app and the
 * model: each is made one line, stripped of control characters and escape sequences
 * (sanitizeForTerminal) and cut, so none can write to the terminal or break a line. The caller
 * scrubs each line with the run's secrets before printing it.
 */

/** A test's place in the run: 1-based, in the run's order, out of `total` tests the run will start. */
export interface ProgressPosition {
  test: CompiledTest;
  position: number;
  total: number;
}

export interface AttemptStarted extends ProgressPosition {
  /** 1 for the first attempt, 2 for the first retry. */
  attempt: number;
  /** The first attempt plus the retries the test may have. */
  maxAttempts: number;
  /** The leased device, `<id> (<platform>)`; a multi-device test's as `<role>=<id> (<platform>), ...`. */
  device: string;
  /** For a retry: how the attempt before it ended. */
  previous?: Pick<TestResult, 'status' | 'message' | 'durationMs'>;
}

export interface TestFinished extends ProgressPosition {
  /** As summary.json names it; `skipped`: the run did not start it. */
  status: 'passed' | 'flaky' | 'failed' | 'error' | 'skipped';
  /** summary.json's `type`: what decided the status, or why the test did not start. */
  type: string | null;
  /** The result's message (scrubbed by runTest), or why the test did not start. */
  message: string;
  /** Time and cost over every attempt; null when the test did not start. */
  durationMs: number | null;
  costUsd: number | null;
  /** How many attempts ran; null when the test did not start. */
  attempts: number | null;
  /** The device of the last attempt that got one. */
  device?: string;
}

/**
 * What runSuite tells a watcher while a run goes (`RunSuiteInput.progress`). Each call is made
 * once, synchronously, in the order things happen; a throw is ignored. A run whose configuration
 * fails calls none.
 */
export interface RunProgress {
  /** The run is past configuration: its first test is asking for a device. */
  runStarted?(e: { total: number; shards: number }): void;
  /** An attempt of a test is about to run on the device it leased. */
  attemptStarted?(e: AttemptStarted): void;
  /** A test is over: its reported result over every attempt, or why it did not start. */
  testFinished?(e: TestFinished): void;
}

/** Where the progress lines go (`RunFromOptionsDeps.progress`). */
export interface ProgressOutput {
  /** One progress line, without its newline, scrubbed with the run's secrets. */
  line(text: string): void;
  /** Colour the status word with ANSI codes. Only for a terminal that did not opt out (`NO_COLOR`). Default false. */
  color?: boolean;
  /**
   * The step each running test is on, for one transient line on a terminal; undefined when no
   * test is running. Only for a terminal: the text is plain, and how it is drawn and erased is the caller's.
   */
  status?(text: string | undefined): void;
}

/** Longest test id, device name and message in a progress line (code units; a cut one ends in `…`). */
export const MAX_PROGRESS_ID = 120;
export const MAX_PROGRESS_DEVICE = 120;
export const MAX_PROGRESS_MESSAGE = 200;
/** Longest step text in the status line, per test. */
export const MAX_STATUS_STEP = 60;

/** `text` as one line that is safe to print: no control character, escape sequence or line break, at most `max` long. */
export function oneLine(text: string, max: number): string {
  return sanitizeForTerminal(text.replace(/\s+/gu, ' ').trim(), { keepNewlines: false, maxLength: max });
}

const COLORS: Record<TestFinished['status'], string> = { passed: '32', flaky: '33', failed: '31', error: '31', skipped: '2' };
const paint = (word: TestFinished['status'], color: boolean): string => (color ? `\u001b[${COLORS[word]}m${word}\u001b[0m` : word);

const head = (e: ProgressPosition): string => `[${e.position}/${e.total}] ${oneLine(e.test.id, MAX_PROGRESS_ID)}:`;
const on = (device: string | undefined): string => (device ? ` on ${oneLine(device, MAX_PROGRESS_DEVICE)}` : '');

/** `running 12 tests, up to 2 at once`. */
export function runStartedLine(e: { total: number; shards: number }): string {
  const atOnce = Math.min(e.shards, e.total);
  return `running ${e.total} test${e.total === 1 ? '' : 's'}${atOnce > 1 ? `, up to ${atOnce} at once` : ''}`;
}

/** A test's start line, or for `attempt` 2 and up the line of that retry. */
export function attemptStartedLine(e: AttemptStarted): string {
  if (e.attempt <= 1) return `${head(e)} started${on(e.device)}`;
  const before = e.previous
    ? `; attempt ${e.attempt - 1} ${e.previous.status === 'failed' ? 'failed' : 'ended in an error'} after ${formatDuration(e.previous.durationMs)}: ${oneLine(e.previous.message, MAX_PROGRESS_MESSAGE)}`
    : '';
  return `${head(e)} retry ${e.attempt - 1} of ${e.maxAttempts - 1}${on(e.device)}${before}`;
}

/** A test's finish line: status, what decided it, time and cost over every attempt, the device, and the message unless it passed. */
export function testFinishedLine(e: TestFinished, color = false): string {
  const attempts = e.attempts ?? 1;
  const notes = [
    ...(e.type ? [e.type] : []),
    ...(attempts > 1 ? [e.status === 'flaky' || e.status === 'passed' ? `passed on attempt ${attempts}` : `${attempts} attempts`] : []),
  ];
  // Time and cost only for a test that ran: one that got no device spent neither.
  const spent = e.device && e.durationMs !== null ? ` in ${formatDuration(e.durationMs)}, ${formatUsd(e.costUsd ?? 0)}` : '';
  const why = e.status === 'passed' || e.status === 'flaky' ? '' : `: ${oneLine(e.message, MAX_PROGRESS_MESSAGE)}`;
  return `${head(e)} ${paint(e.status, color)}${notes.length ? ` (${notes.join(', ')})` : ''}${spent}${on(e.device)}${why}`;
}

/** `RunProgress` that writes the lines above to `out`, plus `stepStarted` for the status line. */
export interface ProgressReporter extends Required<RunProgress> {
  /** A step of a running test started (its `step-start` event): the status line follows. */
  stepStarted(test: CompiledTest, index: number, text: string): void;
}

/** The progress lines of a run, written to `out` as runSuite reports them. `scrub` masks the run's secrets in every line. */
export function progressReporter(out: ProgressOutput, scrub: (text: string) => string = (text) => text): ProgressReporter {
  const line = (text: string): void => out.line(scrub(text));
  /** The tests running now, in the order they started, with the step each is on. */
  const running = new Map<string, string>();
  const status = (): void => {
    if (!out.status) return;
    if (running.size === 0) return out.status(undefined);
    out.status(scrub([...running].map(([id, step]) => `${oneLine(id, MAX_PROGRESS_ID)}${step ? ` ${step}` : ''}`).join(' | ')));
  };
  return {
    runStarted: (e) => line(runStartedLine(e)),
    attemptStarted: (e) => {
      line(attemptStartedLine(e));
      running.set(e.test.id, e.attempt > 1 ? `(attempt ${e.attempt})` : '');
      status();
    },
    testFinished: (e) => {
      // Before the line: the caller erases the status line to print it, and draws this one after.
      running.delete(e.test.id);
      line(testFinishedLine(e, out.color === true));
      status();
    },
    stepStarted: (test, index, text) => {
      if (!out.status || !running.has(test.id)) return;
      running.set(test.id, `step ${index + 1}: ${oneLine(text, MAX_STATUS_STEP)}`);
      status();
    },
  };
}
