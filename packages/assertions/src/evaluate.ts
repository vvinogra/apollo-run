/**
 * Deterministic evaluators for `assert:` steps. Every function here reads an
 * `Observation` (or polls a driver for one) and nothing else: there is no model
 * client in any signature, so an assertion cannot cost a model call.
 */
import type { Driver, Observation, UiNode } from '@appolo/devices';
import type { Assertion } from '@appolo/spec';
import { findNodes, norm, parseSelector } from './selector.js';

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
const shown = (n: UiNode): string => q(norm(n.text) ?? norm(n.label) ?? '');
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : w.endsWith('h') ? 'es' : 's'}`;

/** `checked` and `text_equals` read one node's state, so several matches are an authoring error. */
function ambiguous(sel: string, hits: UiNode[]): AssertionResult {
  const list = hits.slice(0, 3).map((n) => `${n.role}${n.id ? `#${n.id}` : ''} ${shown(n)}`).join(', ');
  return { passed: false, reason: `${q(sel)}: ambiguous selector (${hits.length} matches): ${list}${hits.length > 3 ? ', ...' : ''}` };
}

/** Throws `SelectorSyntaxError` for a malformed selector; that is an authoring error, not a failed assertion. */
export function evaluateAssertion(assertion: Assertion, obs: Observation): AssertionResult {
  const find = (sel: string): UiNode[] => findNodes(obs.hierarchy, sel, obs.screen);

  if ('app_in_foreground' in assertion) {
    const want = assertion.app_in_foreground.trim();
    return obs.foregroundApp === want
      ? { passed: true, reason: `${q(want)} is in the foreground` }
      : { passed: false, reason: `foreground app is ${q(obs.foregroundApp)}, expected ${q(want)}` };
  }
  // An empty hierarchy is no reading (screen not rendered yet, driver hiccup), not an empty screen.
  if (!obs.hierarchy.length) return { passed: false, reason: 'hierarchy empty' };
  if ('visible' in assertion) {
    const hits = find(assertion.visible);
    return hits.length
      ? { passed: true, reason: `${q(assertion.visible)} is visible (${plural(hits.length, 'match')})` }
      : { passed: false, reason: `${q(assertion.visible)} is not visible` };
  }
  if ('not_visible' in assertion) {
    const hits = find(assertion.not_visible);
    return hits.length
      ? { passed: false, reason: `${q(assertion.not_visible)} is visible (${plural(hits.length, 'match')})` }
      : { passed: true, reason: `${q(assertion.not_visible)} is not visible` };
  }
  if ('text_equals' in assertion) {
    const { target, value } = assertion.text_equals;
    const hits = find(target);
    if (!hits.length) return { passed: false, reason: `${q(target)} is not visible` };
    if (hits.length > 1) return ambiguous(target, hits);
    const n = hits[0]!;
    const want = norm(value)!;
    if (norm(n.text) === want || norm(n.label) === want) return { passed: true, reason: `${q(target)} has text ${q(want)}` };
    const actual = [norm(n.text), norm(n.label)].filter((v) => v !== undefined).map((v) => q(v!)).join(' / ') || '""';
    return { passed: false, reason: `${q(target)} has text ${actual}, expected ${q(want)}` };
  }
  if ('checked' in assertion) {
    const hits = find(assertion.checked);
    if (!hits.length) return { passed: false, reason: `${q(assertion.checked)} is not visible` };
    if (hits.length > 1) return ambiguous(assertion.checked, hits);
    return hits[0]!.checked === true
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

function checkDuration(name: string, v: number): void {
  if (!Number.isFinite(v) || v < 0) throw new RangeError(`${name} must be a finite number >= 0, got ${v}`);
}

type ObserveOutcome = { obs: Observation } | { timedOut: true } | { error: string };

/**
 * One `observe`, bounded by the caller's signal and `ms` of real time. A hung
 * observe is abandoned (its signal aborts) rather than awaited. Caller abort
 * rethrows; any other failure is returned so polling can go on.
 */
async function observeWithin(driver: Pick<Driver, 'observe'>, ms: number, signal?: AbortSignal): Promise<ObserveOutcome> {
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(new Error('observe timed out')); }, Math.max(0, ms));
  const onAbort = (): void => ac.abort(signal!.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const aborted = new Promise<never>((_, reject) => {
    ac.signal.addEventListener('abort', () => reject(ac.signal.reason), { once: true });
  });
  try {
    return { obs: await Promise.race([driver.observe(ac.signal), aborted]) };
  } catch (e) {
    if (signal?.aborted) throw signal.reason;
    if (timedOut) return { timedOut: true };
    return { error: `observe failed: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Observe and evaluate until the assertion passes or `timeoutMs` runs out. The
 * last sleep is shortened so one observation lands on the deadline, so a screen
 * that settles within the timeout passes. Each observe gets only the time left
 * before the deadline; one that does not return in time fails with "timed out".
 * A failing observe or an empty hierarchy is not a reading: polling goes on. A
 * `not_visible` passes only after two consecutive non-empty readings at least
 * `pollMs` apart both lack the element. Abort rejects with the signal's reason;
 * a malformed selector or a bad `timeoutMs`/`pollMs` throws before the device is
 * touched.
 */
export async function waitForAssertion(
  driver: Pick<Driver, 'observe'>,
  assertion: Assertion,
  opts: WaitOptions = {},
): Promise<WaitResult> {
  const { timeoutMs = 5000, pollMs = 300, signal, now = Date.now, sleep = defaultSleep } = opts;
  checkDuration('timeoutMs', timeoutMs);
  checkDuration('pollMs', pollMs);
  for (const s of selectorsOf(assertion)) parseSelector(s);
  const needsConfirm = 'not_visible' in assertion;
  const start = now();
  let attempts = 0;
  let absentSince: number | undefined;
  const after = (elapsedMs: number): string => `after ${elapsedMs} ms (${plural(attempts, 'attempt')})`;
  for (;;) {
    signal?.throwIfAborted();
    attempts++;
    const out = await observeWithin(driver, timeoutMs - (now() - start), signal);
    let elapsedMs = now() - start;
    if ('timedOut' in out) {
      return { passed: false, reason: `observe timed out ${after(Math.max(elapsedMs, timeoutMs))}`, attempts, elapsedMs };
    }
    let r: AssertionResult;
    if ('error' in out) {
      r = { passed: false, reason: out.error };
      absentSince = undefined;
    } else {
      r = evaluateAssertion(assertion, out.obs);
      if (r.passed && needsConfirm) {
        const t = now();
        if (absentSince === undefined || t - absentSince < pollMs) {
          absentSince ??= t;
          r = { passed: false, reason: `${r.reason} once, not yet confirmed` };
        }
      } else {
        absentSince = undefined;
      }
    }
    elapsedMs = now() - start;
    if (r.passed) return { ...r, attempts, elapsedMs };
    const remaining = timeoutMs - elapsedMs;
    if (remaining <= 0) return { passed: false, reason: `${r.reason} ${after(elapsedMs)}`, attempts, elapsedMs };
    await sleep(Math.min(pollMs, remaining), signal);
  }
}
