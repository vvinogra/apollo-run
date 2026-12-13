/**
 * Deterministic evaluators for `assert:` steps. Every function here reads an
 * `Observation` (or polls a driver for one) and nothing else: there is no model
 * client in any signature, so an assertion cannot cost a model call.
 */
import type { Driver, Observation, UiNode } from '@appolo/devices';
import type { Assertion } from '@appolo/spec';
import { findNodes, parseSelector } from './selector.js';

export interface AssertionResult {
  passed: boolean;
  /** Why it passed or failed, for logs and reports. */
  reason: string;
}

export interface WaitResult extends AssertionResult {
  /** Observations taken (at least 1). */
  attempts: number;
  elapsedMs: number;
}

export interface WaitOptions {
  /** Give up after this long. Default 5000 ms. */
  timeoutMs?: number;
  /** Delay between observations. Default 300 ms. */
  pollMs?: number;
  signal?: AbortSignal;
  /** Clock and sleep, for tests. Default `Date.now` and a timer. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const q = (s: string): string => JSON.stringify(s);
const shown = (n: UiNode): string => q((n.text ?? n.label ?? '').trim());

/** Throws `SelectorSyntaxError` for a malformed selector; that is an authoring error, not a failed assertion. */
export function evaluateAssertion(assertion: Assertion, obs: Observation): AssertionResult {
  const find = (sel: string): UiNode[] => findNodes(obs.hierarchy, sel, obs.screen);

  if ('visible' in assertion) {
    const hits = find(assertion.visible);
    return hits.length
      ? { passed: true, reason: `${q(assertion.visible)} is visible (${hits.length} match${hits.length > 1 ? 'es' : ''})` }
      : { passed: false, reason: `${q(assertion.visible)} is not visible` };
  }
  if ('not_visible' in assertion) {
    const hits = find(assertion.not_visible);
    return hits.length
      ? { passed: false, reason: `${q(assertion.not_visible)} is visible (${hits.length} match${hits.length > 1 ? 'es' : ''})` }
      : { passed: true, reason: `${q(assertion.not_visible)} is not visible` };
  }
  if ('text_equals' in assertion) {
    const { target, value } = assertion.text_equals;
    const hits = find(target);
    if (!hits.length) return { passed: false, reason: `${q(target)} is not visible` };
    const want = value.trim();
    const ok = hits.some((n) => (n.text ?? n.label ?? '').trim() === want);
    return ok
      ? { passed: true, reason: `${q(target)} has text ${q(want)}` }
      : { passed: false, reason: `${q(target)} has text ${hits.map(shown).join(', ')}, expected ${q(want)}` };
  }
  if ('app_in_foreground' in assertion) {
    const want = assertion.app_in_foreground.trim();
    return obs.foregroundApp === want
      ? { passed: true, reason: `${q(want)} is in the foreground` }
      : { passed: false, reason: `foreground app is ${q(obs.foregroundApp)}, expected ${q(want)}` };
  }
  if ('checked' in assertion) {
    const hits = find(assertion.checked);
    if (!hits.length) return { passed: false, reason: `${q(assertion.checked)} is not visible` };
    return hits.some((n) => n.checked === true)
      ? { passed: true, reason: `${q(assertion.checked)} is checked` }
      : { passed: false, reason: `${q(assertion.checked)} is not checked` };
  }
  const never: never = assertion;
  throw new Error(`unknown assertion ${JSON.stringify(never)}`);
}

/** The selectors an assertion uses, so they can be checked before the device is polled. */
function selectorsOf(a: Assertion): string[] {
  if ('visible' in a) return [a.visible];
  if ('not_visible' in a) return [a.not_visible];
  if ('text_equals' in a) return [a.text_equals.target];
  if ('checked' in a) return [a.checked];
  return [];
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = (): void => { clearTimeout(t); reject(signal!.reason); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Observe and evaluate until the assertion passes or `timeoutMs` runs out. The
 * last sleep is shortened so one observation lands on the deadline, so a screen
 * that settles within the timeout passes. Abort rejects with the signal's reason;
 * a malformed selector throws before the device is touched.
 */
export async function waitForAssertion(
  driver: Pick<Driver, 'observe'>,
  assertion: Assertion,
  opts: WaitOptions = {},
): Promise<WaitResult> {
  const { timeoutMs = 5000, pollMs = 300, signal, now = Date.now, sleep = defaultSleep } = opts;
  for (const s of selectorsOf(assertion)) parseSelector(s);
  const start = now();
  let attempts = 0;
  for (;;) {
    signal?.throwIfAborted();
    const obs = await driver.observe(signal);
    attempts++;
    const r = evaluateAssertion(assertion, obs);
    const elapsedMs = now() - start;
    if (r.passed) return { ...r, attempts, elapsedMs };
    const remaining = timeoutMs - elapsedMs;
    if (remaining <= 0) {
      return { passed: false, reason: `${r.reason} after ${elapsedMs} ms (${attempts} attempt${attempts > 1 ? 's' : ''})`, attempts, elapsedMs };
    }
    await sleep(Math.min(pollMs, remaining), signal);
  }
}
