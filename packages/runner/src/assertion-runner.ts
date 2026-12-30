/**
 * The runner's default assertion engine: evaluates a compiled `assert:` entry with
 * @apollo-run/assertions against fresh observations from `driver.waitForStable`, polling until it
 * passes or its timeout (default 5 s) runs out. No model is involved.
 */
import { DEFAULT_FINAL_READING_MS, SelectorSyntaxError, findNodes, foregroundAppId, isEnabled, shownText, waitForAssertion, waitForText } from '@apollo-run/assertions';
import type { Driver, Observation, UiNode } from '@apollo-run/devices';
import { assertionSelector, type Assertion, type Platform, type SourceRef } from '@apollo-run/spec';
import type { Clock } from './budget.js';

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
  /** How long an assertion may wait for the screen to satisfy it; must be > 0. Default 5000 ms. */
  timeoutMs?: number;
  /** Delay between observations. Default 300 ms. */
  pollMs?: number;
  /** Most `capMs` given to a `waitForStable`. Default 1000 ms. */
  stableCapMs?: number;
  /**
   * Time kept back from each observation's budget for the observe that ends `waitForStable`
   * (screenshot and hierarchy), so the driver returns its latest frame before the deadline
   * instead of being aborted. Default 250 ms.
   */
  stableMarginMs?: number;
  /**
   * Least time an observation gets before it is abandoned, even past the timeout, so the poll that
   * lands on the deadline still yields a reading (`waitForAssertion`'s `finalReadingMs`). Its
   * settle wait is still capped by the time actually left, so at the deadline it is a single
   * capture. Default 1000 ms; on a screen that reads slowly it rises, up to 15 s.
   */
  finalReadingMs?: number;
}

export const DEFAULT_ASSERTION_TIMEOUT_MS = 5_000;
export const DEFAULT_STABLE_MARGIN_MS = 250;

const q = (s: string): string => JSON.stringify(s);
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Throws a RangeError unless `v` is a finite number >= 0 (> 0 with `positive`). */
export function checkAssertionDuration(name: string, v: number, positive = false): void {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || (positive && v === 0)) {
    throw new RangeError(`${name} must be a finite number ${positive ? '> 0' : '>= 0'}, got ${String(v)}`);
  }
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
export function assertionDiff(assertion: Assertion, obs: Observation | undefined, scrub?: (text: string) => string, platform?: Platform): AssertionDiff {
  const norm = (v: string | undefined): string | undefined => shownText(v, scrub);
  if ('app_in_foreground' in assertion) {
    return { expected: `foreground app ${q(foregroundAppId(assertion.app_in_foreground, platform))}`, actual: obs ? `foreground app ${q(obs.foregroundApp)}` : 'no observation' };
  }
  const selector = assertionSelector(assertion)!;
  const expected = 'text_equals' in assertion ? `text ${q(norm(assertion.text_equals.value)!)}`
    : 'not_visible' in assertion ? 'not visible'
      : Object.keys(assertion)[0]!;
  if (!obs) return { selector, expected, actual: 'no observation' };
  if (!obs.hierarchy.length) return { selector, expected, actual: 'empty hierarchy' };
  const hits = findNodes(obs.hierarchy, selector, obs.screen);
  let actual: string;
  if ('visible' in assertion || 'not_visible' in assertion) {
    actual = hits.length ? `visible (${hits.length} match${hits.length === 1 ? '' : 'es'})` : 'not visible';
  } else if ('text_equals' in assertion) {
    actual = single(hits, (n) => `text ${[norm(n.text), norm(n.label)].filter((v) => v !== undefined).map((v) => q(v!)).join(' / ') || '""'}`);
  } else if ('checked' in assertion || 'unchecked' in assertion) {
    actual = single(hits, (n) => (n.checked === undefined ? 'not a checkbox, switch or radio button' : n.checked ? 'checked' : 'unchecked'));
  } else {
    actual = single(hits, (n) => (isEnabled(obs.hierarchy, n) ? 'enabled' : 'disabled'));
  }
  return { selector, expected, actual };
}

/**
 * The default AssertionRunner. Each observation is a `waitForStable` (so the check reads a settled
 * screen); polling, the timeout, the observe deadline and the poll sleep run on the budget's clock
 * and stop on its signal. Each `waitForStable` gets `capMs = max(0, min(stableCapMs, timeLeft -
 * stableMarginMs))`, where timeLeft is the time before the observation's deadline, so on a screen
 * that keeps animating the driver hands back its latest frame (`stable: false`) in time rather than
 * being aborted. A reading is an observation with a non-empty hierarchy (any observation for
 * `app_in_foreground`). A pass on a frame that was not stable counts only once the next reading
 * confirms it; the wait may run up to one poll interval past the timeout for that reading. An
 * observation that starts with less than `finalReadingMs` left (the poll that lands on the
 * deadline) is a single capture that may take up to `finalReadingMs`, even past the timeout (more
 * on a screen that reads slowly: 1.5 times the slowest earlier reading, up to 15 s), so a
 * failing assertion ends `failed` with a diff rather than `error` from an observe cut to 0 ms. A
 * failure whose final attempt was a reading is `failed` with a diff from that reading. It is
 * `error` when no reading ever came back (driver errors, observes that time out, a screen that
 * never loads), when the final attempt was no reading (the message says how many earlier readings
 * succeeded), when the final reading passed but could not be confirmed in time, or when a selector
 * is malformed. Abort rejects with the signal's reason. With a real clock (`clock.real`), whose
 * timers are unref'd, a ref'd handle keeps the process alive while an assertion waits. Throws a
 * RangeError for a bad option.
 *
 * Minimum useful timeout: a `waitForStable` can report `stable: true` only when its `capMs` covers
 * two screenshots one driver poll apart (300 ms by default), so `timeoutMs` must exceed
 * `stableMarginMs` + that poll + two captures, roughly 1000 ms with the defaults. Below that every
 * frame comes back `stable: false`, so a pass needs a second, confirming reading (one more poll
 * interval, possibly past the timeout); with `timeoutMs <= stableMarginMs` each observation is a
 * single frame (`capMs: 0`). Assertions still work there, but cannot wait for a screen to settle.
 */
export function createAssertionRunner(opts: AssertionRunnerOptions = {}): AssertionRunner {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_ASSERTION_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? 300;
  const stableCapMs = opts.stableCapMs ?? 1_000;
  const marginMs = opts.stableMarginMs ?? DEFAULT_STABLE_MARGIN_MS;
  checkAssertionDuration('timeoutMs', timeoutMs, true);
  checkAssertionDuration('pollMs', pollMs);
  checkAssertionDuration('stableCapMs', stableCapMs);
  checkAssertionDuration('stableMarginMs', marginMs);
  const finalReadingMs = opts.finalReadingMs ?? DEFAULT_FINAL_READING_MS;
  checkAssertionDuration('finalReadingMs', finalReadingMs);
  return async (assertion, { driver, signal, clock, scrub }) => {
    const observer = {
      // budgetMs is the time left before this observation's deadline (waitForAssertion tracks it,
      // including the extra poll interval it allows for a confirming reading).
      observe: (s?: AbortSignal, budgetMs = timeoutMs): Promise<Observation> => driver.waitForStable({
        capMs: Math.max(0, Math.min(stableCapMs, budgetMs - marginMs)), ...(s ? { signal: s } : {}),
      }),
    };
    // A real clock's timers are unref'd: without this the process could exit mid-wait.
    const keepAlive = clock.real ? setInterval(() => {}, 2 ** 31 - 1) : undefined;
    try {
      const platform = 'app_in_foreground' in assertion && typeof assertion.app_in_foreground !== 'string' ? driver.device.platform : undefined;
      const r = await waitForAssertion(observer, assertion, {
        timeoutMs, pollMs, finalReadingMs, signal, now: () => clock.now(), timers: clock, ...(scrub ? { scrub } : {}), ...(platform ? { platform } : {}),
      });
      if (r.passed) return { passed: true, message: r.reason, attempts: r.attempts };
      if (r.unconfirmed) {
        // The screen satisfied the assertion but never on a confirmed reading: no verdict, and no
        // diff (it would contradict the message).
        const why = 'not_visible' in assertion ? 'could not confirm with a second reading' : 'could not confirm on a stable frame';
        return { passed: false, error: true, message: `assertion could not be evaluated: ${why}: ${r.reason}`, attempts: r.attempts };
      }
      if (!r.readings) return { passed: false, error: true, message: `assertion could not be evaluated: ${r.reason}`, attempts: r.attempts };
      if (!r.lastWasReading) {
        return {
          passed: false, error: true, attempts: r.attempts,
          message: `assertion could not be evaluated: ${r.reason} (${plural(r.readings, 'earlier reading')} succeeded)`,
        };
      }
      return { passed: false, message: r.reason, diff: assertionDiff(assertion, r.last, scrub, platform), attempts: r.attempts };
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

/** What a `remember` step read: `value` when exactly one element had text, else why not. */
export interface TextReading {
  value?: string;
  message: string;
  /** Nothing could be read (invalid selector, no reading from the device): no verdict. */
  error?: boolean;
  attempts?: number;
}

/** Reads the text of the one element a selector matches, polling like an assertion. */
export type TextReader = (selector: string, ctx: Omit<AssertionContext, 'source'>) => Promise<TextReading>;

/**
 * A `remember` step's reader: `waitForText` polled through `driver.waitForStable`, with the same
 * timeout, poll interval and observation budget as `createAssertionRunner`.
 */
export function createTextReader(opts: AssertionRunnerOptions = {}): TextReader {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_ASSERTION_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? 300;
  const stableCapMs = opts.stableCapMs ?? 1_000;
  const marginMs = opts.stableMarginMs ?? DEFAULT_STABLE_MARGIN_MS;
  const finalReadingMs = opts.finalReadingMs ?? DEFAULT_FINAL_READING_MS;
  checkAssertionDuration('timeoutMs', timeoutMs, true);
  checkAssertionDuration('pollMs', pollMs);
  checkAssertionDuration('stableCapMs', stableCapMs);
  checkAssertionDuration('stableMarginMs', marginMs);
  checkAssertionDuration('finalReadingMs', finalReadingMs);
  return async (selector, { driver, signal, clock, scrub }) => {
    const observer = {
      observe: (s?: AbortSignal, budgetMs = timeoutMs): Promise<Observation> => driver.waitForStable({
        capMs: Math.max(0, Math.min(stableCapMs, budgetMs - marginMs)), ...(s ? { signal: s } : {}),
      }),
    };
    const keepAlive = clock.real ? setInterval(() => {}, 2 ** 31 - 1) : undefined;
    try {
      const r = await waitForText(observer, selector, {
        timeoutMs, pollMs, finalReadingMs, signal, now: () => clock.now(), timers: clock, ...(scrub ? { scrub } : {}),
      });
      if (r.passed && r.value !== undefined) return { value: r.value, message: r.reason, attempts: r.attempts };
      if (!r.readings || !r.lastWasReading) return { error: true, message: `could not read the screen: ${r.reason}`, attempts: r.attempts };
      return { message: r.reason, attempts: r.attempts };
    } catch (err) {
      if (signal.aborted) throw err;
      if (err instanceof SelectorSyntaxError) return { error: true, message: `invalid selector: ${err.message}` };
      throw err;
    } finally {
      if (keepAlive) clearInterval(keepAlive);
    }
  };
}
