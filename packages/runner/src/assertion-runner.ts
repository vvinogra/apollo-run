/**
 * The runner's default assertion engine: evaluates a compiled `assert:` entry with
 * @appolo/assertions against fresh observations from `driver.waitForStable`, polling until it
 * passes or its timeout (default 5 s) runs out. No model is involved.
 */
import { SelectorSyntaxError, findNodes, waitForAssertion } from '@appolo/assertions';
import type { Driver, Observation, UiNode } from '@appolo/devices';
import type { Assertion, SourceRef } from '@appolo/spec';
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
  /** The budget's clock, for the poll interval and the timeout. */
  clock: Clock;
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
const norm = (v: string | undefined): string | undefined => v?.normalize('NFC').trim();

function clockSleep(clock: Clock): (ms: number, signal?: AbortSignal) => Promise<void> {
  return (ms, signal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = (): void => { clock.clearTimeout(handle); reject(signal!.reason); };
    const handle = clock.setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** One node's state, or why there is no single node. */
function single(hits: UiNode[], describe: (n: UiNode) => string): string {
  if (!hits.length) return 'not visible';
  if (hits.length > 1) return `ambiguous (${hits.length} matches)`;
  return describe(hits[0]!);
}

/** Selector, expected and actual for `assertion` on `obs`. */
export function assertionDiff(assertion: Assertion, obs: Observation | undefined): AssertionDiff {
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
 * screen); polling, the timeout and the poll sleep run on the budget's clock and stop on its
 * signal. A failure after at least one reading is `failed` with a diff from the last reading; if no
 * observation ever succeeded (driver errors, observes that time out), or a selector is malformed,
 * the outcome is `error`. Abort rejects with the signal's reason.
 */
export function createAssertionRunner(opts: AssertionRunnerOptions = {}): AssertionRunner {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_ASSERTION_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? 300;
  const stableCapMs = opts.stableCapMs ?? 1_000;
  return async (assertion, { driver, signal, clock }) => {
    let last: Observation | undefined;
    let readings = 0;
    const observer = {
      observe: async (s?: AbortSignal): Promise<Observation> => {
        const obs = await driver.waitForStable({ capMs: stableCapMs, ...(s ? { signal: s } : {}) });
        last = obs;
        readings++;
        return obs;
      },
    };
    try {
      const r = await waitForAssertion(observer, assertion, {
        timeoutMs, pollMs, signal, now: () => clock.now(), sleep: clockSleep(clock),
      });
      if (r.passed) return { passed: true, message: r.reason, attempts: r.attempts };
      if (!readings) return { passed: false, error: true, message: `assertion could not be evaluated: ${r.reason}`, attempts: r.attempts };
      return { passed: false, message: r.reason, diff: assertionDiff(assertion, last), attempts: r.attempts };
    } catch (err) {
      if (signal.aborted) throw err;
      if (err instanceof SelectorSyntaxError) return { passed: false, error: true, message: `invalid selector: ${err.message}` };
      throw err;
    }
  };
}

export const defaultAssertionRunner: AssertionRunner = createAssertionRunner();
