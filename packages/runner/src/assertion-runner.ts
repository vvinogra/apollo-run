/**
 * The runner's default assertion engine: evaluates a compiled `assert:` entry with
 * @appolo/assertions against fresh observations from `driver.waitForStable`, polling until it
 * passes or its timeout (default 5 s) runs out. No model is involved.
 */
import { SelectorSyntaxError, findNodes, shownText, waitForAssertion } from '@appolo/assertions';
import type { Driver, Observation, UiNode } from '@appolo/devices';
import type { Assertion, SourceRef } from '@appolo/spec';
import { systemClock, type Clock } from './budget.js';

/** What an assertion wanted and what the screen showed. Strings only, so they can be scrubbed. */
export interface AssertionDiff {
  /** The selector, for assertions that use one (not `app_in_foreground`). */
  selector?: string;
  expected: string;
  actual: string;
}

/** Outcome of one deterministic check. */
export interface AssertionOutcome {
  passed: boolean;
  message: string;
  /** The assertion could not be evaluated (invalid selector, no reading from the device): no verdict. */
  error?: boolean;
  /** Set on a failure the engine could read the screen for. */
  diff?: AssertionDiff;
  /** Observations taken. */
  attempts?: number;
}

export interface AssertionContext {
  driver: Driver;
  /** The budget's signal: abort rejects with its reason. */
  signal: AbortSignal;
  source: SourceRef;
  /** The budget's clock, for the poll interval, the observe deadline and the timeout. */
  clock: Clock;
  /**
   * Masks secrets in messages and diffs. Applied to raw screen text before it is trimmed and
   * NFC-normalized, so a value with surrounding spaces is still recognised.
   */
  scrub?: (text: string) => string;
}

/**
 * Evaluates an `assert:` step or expected_state entry. Resolve with `passed: false` for a failed
 * check, `error: true` for one that could not be evaluated; a throw is treated like `error`.
 */
export type AssertionRunner = (assertion: Assertion, ctx: AssertionContext) => Promise<AssertionOutcome>;

export interface AssertionRunnerOptions {
  /** How long an assertion may wait for the screen to satisfy it. Default 5000 ms. */
  timeoutMs?: number;
  /** Delay between observations. Default 300 ms. */
  pollMs?: number;
  /** `capMs` given to each `waitForStable`. Default 1000 ms. */
  stableCapMs?: number;
}

export const DEFAULT_ASSERTION_TIMEOUT_MS = 5_000;

const q = (s: string): string => JSON.stringify(s);
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Throws a RangeError unless `v` is a finite number >= 0. */
export function checkAssertionDuration(name: string, v: number): void {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new RangeError(`${name} must be a finite number >= 0, got ${String(v)}`);
}

/** One node's state, or why there is no single node. */
function single(hits: UiNode[], describe: (n: UiNode) => string): string {
  if (!hits.length) return 'not visible';
  if (hits.length > 1) return `ambiguous (${hits.length} matches)`;
  return describe(hits[0]!);
}

/**
 * Selector, expected and actual for `assertion` on `obs`. Quoted text is scrubbed with `scrub`
 * before it is normalized and clipped to 200 characters.
 */
export function assertionDiff(assertion: Assertion, obs: Observation | undefined, scrub?: (text: string) => string): AssertionDiff {
  const norm = (v: string | undefined): string | undefined => shownText(v, scrub);
  if ('app_in_foreground' in assertion) {
    return { expected: `foreground app ${q(assertion.app_in_foreground.trim())}`, actual: obs ? `foreground app ${q(obs.foregroundApp)}` : 'no observation' };
  }
  const [selector, expected] = 'visible' in assertion ? [assertion.visible, 'visible']
    : 'not_visible' in assertion ? [assertion.not_visible, 'not visible']
      : 'text_equals' in assertion ? [assertion.text_equals.target, `text ${q(norm(assertion.text_equals.value)!)}`]
        : [assertion.checked, 'checked'];
  if (!obs) return { selector, expected, actual: 'no observation' };
  if (!obs.hierarchy.length) return { selector, expected, actual: 'empty hierarchy' };
  const hits = findNodes(obs.hierarchy, selector, obs.screen);
  let actual: string;
  if ('visible' in assertion || 'not_visible' in assertion) {
    actual = hits.length ? `visible (${hits.length} match${hits.length === 1 ? '' : 'es'})` : 'not visible';
  } else if ('text_equals' in assertion) {
    actual = single(hits, (n) => `text ${[norm(n.text), norm(n.label)].filter((v) => v !== undefined).map((v) => q(v!)).join(' / ') || '""'}`);
  } else {
    actual = single(hits, (n) => (n.checked === true ? 'checked' : 'not checked'));
  }
  return { selector, expected, actual };
}

/**
 * The default AssertionRunner. Each observation is a `waitForStable` (so the check reads a settled
 * screen); polling, the timeout, the observe deadline and the poll sleep run on the budget's clock
 * and stop on its signal. A reading is an observation with a non-empty hierarchy (any observation
 * for `app_in_foreground`). A pass on a frame that was not stable counts only once the next reading
 * confirms it. A failure whose final attempt was a reading is `failed` with a diff from that
 * reading. It is `error` when no reading ever came back (driver errors, observes that time out, a
 * screen that never loads), when the final attempt was no reading (the message says how many
 * earlier readings succeeded), or when a selector is malformed. Abort rejects with the signal's
 * reason. With the real clock, whose timers are unref'd, a ref'd handle keeps the process alive
 * while an assertion waits. Throws a RangeError for a bad option.
 */
export function createAssertionRunner(opts: AssertionRunnerOptions = {}): AssertionRunner {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_ASSERTION_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? 300;
  const stableCapMs = opts.stableCapMs ?? 1_000;
  checkAssertionDuration('timeoutMs', timeoutMs);
  checkAssertionDuration('pollMs', pollMs);
  checkAssertionDuration('stableCapMs', stableCapMs);
  return async (assertion, { driver, signal, clock, scrub }) => {
    const observer = {
      observe: (s?: AbortSignal): Promise<Observation> => driver.waitForStable({ capMs: stableCapMs, ...(s ? { signal: s } : {}) }),
    };
    // The real clock's timers are unref'd: without this the process could exit mid-wait.
    const keepAlive = clock === systemClock ? setInterval(() => {}, 2 ** 31 - 1) : undefined;
    try {
      const r = await waitForAssertion(observer, assertion, {
        timeoutMs, pollMs, signal, now: () => clock.now(), timers: clock, ...(scrub ? { scrub } : {}),
      });
      if (r.passed) return { passed: true, message: r.reason, attempts: r.attempts };
      if (!r.readings) return { passed: false, error: true, message: `assertion could not be evaluated: ${r.reason}`, attempts: r.attempts };
      if (!r.lastWasReading) {
        return {
          passed: false, error: true, attempts: r.attempts,
          message: `assertion could not be evaluated: ${r.reason} (${plural(r.readings, 'earlier reading')} succeeded)`,
        };
      }
      return { passed: false, message: r.reason, diff: assertionDiff(assertion, r.last, scrub), attempts: r.attempts };
    } catch (err) {
      if (signal.aborted) throw err;
      if (err instanceof SelectorSyntaxError) return { passed: false, error: true, message: `invalid selector: ${err.message}` };
      throw err;
    } finally {
      if (keepAlive) clearInterval(keepAlive);
    }
  };
}

export const defaultAssertionRunner: AssertionRunner = createAssertionRunner();
