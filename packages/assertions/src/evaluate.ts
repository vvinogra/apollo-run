/**
 * Deterministic evaluators for `assert:` steps. Every function here reads an
 * `Observation` (or polls a driver for one) and nothing else: there is no model
 * client in any signature, so an assertion cannot cost a model call.
 */
import type { Observation, StableObservation, UiNode } from '@apollo-run/devices';
import { assertionSelector, type Assertion, type Platform } from '@apollo-run/spec';
import { findNodes, isEnabled, norm, parseSelector } from './selector.js';

export interface AssertionResult {
  passed: boolean;
  /** Why it passed or failed, for logs and reports. */
  reason: string;
  /**
   * The screen could not be read well enough to judge: a `not_visible` without a match on a
   * hierarchy that holds only part of the screen. `passed` is false, and that is no verdict.
   */
  noReading?: boolean;
}

export interface WaitResult extends AssertionResult {
  /** Observations taken (at least 1). */
  attempts: number;
  elapsedMs: number;
  /**
   * Observations that were readings: a non-empty hierarchy (any observation for
   * `app_in_foreground`). A failed or timed-out observe and an empty hierarchy are not.
   */
  readings: number;
  /** Whether the final attempt was a reading. */
  lastWasReading: boolean;
  /** The last reading, if any. */
  last?: Observation;
  /**
   * The final reading passed but still needed confirming (a `not_visible` without its second
   * reading, or a pass on a frame with `stable: false`) when time ran out. `passed` is false, but
   * the screen did satisfy the assertion once: this is no verdict, not a failure.
   */
  unconfirmed?: boolean;
}

/**
 * What `waitForAssertion` observes. `budgetMs` is how long the observation may take before it is
 * abandoned (the time left before the deadline); an observer that waits for the screen to settle
 * can use it to return early instead of being aborted. `Driver` fits (it ignores the budget).
 */
export interface Observer {
  observe(signal?: AbortSignal, budgetMs?: number): Promise<Observation>;
}

/** Timers for the observe deadline and the default poll sleep. */
export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface EvaluateOptions {
  /**
   * Applied to screen and expected text before it is normalized, for messages only
   * (matching uses the raw text). Lets a secret vault mask a value whose trimmed or
   * NFC form it would not recognise.
   */
  scrub?: (text: string) => string;
  /** The platform of the observed device: picks the id of an `app_in_foreground: {android, ios}`. */
  platform?: Platform;
}

export interface WaitOptions extends EvaluateOptions {
  /** Give up after this long; must be > 0. Default 5000 ms. */
  timeoutMs?: number;
  /** Delay between observations. Default 300 ms. */
  pollMs?: number;
  /**
   * Least time any observe may take before it is abandoned, even past the deadline: the poll that
   * lands on the deadline has (almost) no time left, and a real capture is not instant. Default
   * 1000 ms; must be >= 0 (0: an observe gets only the time left, as before). On a screen that reads
   * slowly it rises to 1.5 times the slowest earlier reading, up to MAX_SLOW_READING_MS.
   */
  finalReadingMs?: number;
  signal?: AbortSignal;
  /** Clock and sleep, for tests. Default `Date.now` and a sleep on `timers`. */
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Timers for the observe deadline and the default sleep. Default the global timers. */
  timers?: Timers;
}

/** Default `finalReadingMs`: the least time an observe gets, even when it starts at the deadline. */
export const DEFAULT_FINAL_READING_MS = 1000;

/** How far slow readings raise the floor: a hung observe is still abandoned. */
const MAX_SLOW_READING_MS = 15_000;

/** Longest node text quoted in a message or diff; longer text is cut and ends with "…". */
export const MAX_SHOWN_TEXT = 200;

export function clipText(s: string): string {
  const chars = [...s];
  return chars.length > MAX_SHOWN_TEXT ? `${chars.slice(0, MAX_SHOWN_TEXT).join('')}…` : s;
}

/**
 * Text as messages show it: scrubbed raw (so a secret with surrounding spaces is still
 * recognised), normalized, scrubbed again, and clipped to MAX_SHOWN_TEXT.
 */
export function shownText(v: string | undefined, scrub: (text: string) => string = (t) => t): string | undefined {
  if (v === undefined) return undefined;
  return clipText(scrub(norm(scrub(v))!));
}

const q = (s: string): string => JSON.stringify(s);
const plural = (n: number, w: string): string => `${n} ${w}${n === 1 ? '' : w.endsWith('h') ? 'es' : 's'}`;
/**
 * The app id an `app_in_foreground` asks for on `platform`, trimmed. Throws for a per-platform
 * form with no platform to choose by, or without an id for it (the test loader rejects that).
 */
export function foregroundAppId(want: string | { android?: string; ios?: string }, platform?: Platform): string {
  if (typeof want === 'string') return want.trim();
  const id = platform === undefined ? undefined : want[platform];
  if (id === undefined) {
    throw new Error(platform === undefined
      ? 'app_in_foreground gives an app id per platform, but the platform of the device is not known'
      : `app_in_foreground gives no app id for ${platform}`);
  }
  return id.trim();
}

/** Nothing matched. A screen read only in part cannot say the element is not there. */
function missing(selector: string, obs: Observation): { passed: false; reason: string } {
  return { passed: false, reason: `${q(selector)} ${obs.hierarchyTruncated ? 'was not found in the part of the screen that was read' : 'is not visible'}` };
}

/** Throws `SelectorSyntaxError` for a malformed selector; that is an authoring error, not a failed assertion. */
export function evaluateAssertion(assertion: Assertion, obs: Observation, opts: EvaluateOptions = {}): AssertionResult {
  const show = (v: string | undefined): string | undefined => shownText(v, opts.scrub);
  const shown = (n: UiNode): string => q(show(n.text) ?? show(n.label) ?? '');
  /** `text_equals` and the state checks read one node, so several matches are an authoring error. */
  const ambiguous = (sel: string, hits: UiNode[]): AssertionResult => {
    const list = hits.slice(0, 3).map((n) => `${n.role}${n.id ? `#${opts.scrub ? opts.scrub(n.id) : n.id}` : ''} ${shown(n)}`).join(', ');
    return { passed: false, reason: `${q(sel)}: ambiguous selector (${hits.length} matches): ${list}${hits.length > 3 ? ', ...' : ''}` };
  };
  const find = (sel: string): UiNode[] => findNodes(obs.hierarchy, sel, obs.screen);

  if ('app_in_foreground' in assertion) {
    const want = foregroundAppId(assertion.app_in_foreground, opts.platform);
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
      : missing(assertion.visible, obs);
  }
  if ('not_visible' in assertion) {
    const hits = find(assertion.not_visible);
    if (hits.length) return { passed: false, reason: `${q(assertion.not_visible)} is visible (${plural(hits.length, 'match')})` };
    return obs.hierarchyTruncated
      ? { passed: false, noReading: true, reason: `cannot tell whether ${q(assertion.not_visible)} is visible: the screen was read only in part` }
      : { passed: true, reason: `${q(assertion.not_visible)} is not visible` };
  }
  if ('text_equals' in assertion) {
    const { target, value } = assertion.text_equals;
    const hits = find(target);
    if (!hits.length) return missing(target, obs);
    if (hits.length > 1) return ambiguous(target, hits);
    const n = hits[0]!;
    const want = norm(value)!;
    const wantShown = show(value)!;
    if (norm(n.text) === want || norm(n.label) === want) return { passed: true, reason: `${q(target)} has text ${q(wantShown)}` };
    const actual = [show(n.text), show(n.label)].filter((v) => v !== undefined).map((v) => q(v!)).join(' / ') || '""';
    return { passed: false, reason: `${q(target)} has text ${actual}, expected ${q(wantShown)}` };
  }
  /** A check of the one matched node's own state. */
  const state = (sel: string, judge: (n: UiNode) => AssertionResult): AssertionResult => {
    const hits = find(sel);
    if (!hits.length) return missing(sel, obs);
    if (hits.length > 1) return ambiguous(sel, hits);
    return judge(hits[0]!);
  };
  const says = (sel: string, passed: boolean, what: string): AssertionResult => ({ passed, reason: `${q(sel)} ${what}` });
  if ('checked' in assertion) {
    const sel = assertion.checked;
    return state(sel, (n) => (n.checked === true ? says(sel, true, 'is checked') : says(sel, false, 'is not checked')));
  }
  if ('unchecked' in assertion) {
    const sel = assertion.unchecked;
    // Only a checkbox, switch or radio button reports a state: a label beside a switch must not pass as "off".
    return state(sel, (n) => (n.checked === false ? says(sel, true, 'is unchecked')
      : says(sel, false, n.checked === true ? 'is checked' : 'is not a checkbox, switch or radio button')));
  }
  if ('enabled' in assertion) {
    const sel = assertion.enabled;
    return state(sel, (n) => (isEnabled(obs.hierarchy, n) ? says(sel, true, 'is enabled') : says(sel, false, 'is disabled')));
  }
  if ('disabled' in assertion) {
    const sel = assertion.disabled;
    return state(sel, (n) => (isEnabled(obs.hierarchy, n) ? says(sel, false, 'is enabled') : says(sel, true, 'is disabled')));
  }
  const never: never = assertion;
  throw new Error(`unknown assertion ${JSON.stringify(never)}`);
}

const globalTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

function sleepOn(timers: Timers): (ms: number, signal?: AbortSignal) => Promise<void> {
  return (ms, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = (): void => { timers.clearTimeout(t); reject(signal!.reason); };
    const t = timers.setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function checkDuration(name: string, v: number, positive = false): void {
  if (!Number.isFinite(v) || v < 0 || (positive && v === 0)) {
    throw new RangeError(`${name} must be a finite number ${positive ? '> 0' : '>= 0'}, got ${v}`);
  }
}

type ObserveOutcome = { obs: Observation } | { timedOut: true } | { error: string };

/**
 * One `observe`, bounded by the caller's signal and `ms` of real time. A hung
 * observe is abandoned (its signal aborts) rather than awaited. `budgetMs` is what the
 * observer is told it has (the time left before the deadline); `ms` may be longer. Caller
 * abort rethrows; any other failure is returned so polling can go on.
 */
async function observeWithin(
  driver: Observer, ms: number, budgetMs: number, timers: Timers, signal?: AbortSignal,
): Promise<ObserveOutcome> {
  const ac = new AbortController();
  let timedOut = false;
  ms = Math.max(0, ms);
  const timer = timers.setTimeout(() => { timedOut = true; ac.abort(new Error('observe timed out')); }, ms);
  const onAbort = (): void => ac.abort(signal!.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const aborted = new Promise<never>((_, reject) => {
    ac.signal.addEventListener('abort', () => reject(ac.signal.reason), { once: true });
  });
  try {
    return { obs: await Promise.race([driver.observe(ac.signal, Math.max(0, budgetMs)), aborted]) };
  } catch (e) {
    if (signal?.aborted) throw signal.reason;
    if (timedOut) return { timedOut: true };
    return { error: `observe failed: ${e instanceof Error ? e.message : String(e)}` };
  } finally {
    timers.clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Observe and evaluate until the assertion passes or `timeoutMs` runs out. The
 * last sleep is shortened so one observation lands on the deadline, so a screen
 * that settles within the timeout passes. Each observe is told the time left
 * before the deadline (as `budgetMs`, so a settle wait can return early) but is
 * abandoned only after `max(time left, finalReadingMs)`: the poll that lands on the
 * deadline has about 0 ms left, and without this floor a real driver's capture would
 * always time out there, turning a plain failure into "no reading". So an observe that
 * starts near the deadline may end up to `finalReadingMs` past it; one that does not
 * return by then fails with "timed out". (The alternative, starting the last poll
 * `finalReadingMs` early, would miss a screen that settles just before the deadline.)
 * A failing observe or an empty hierarchy is not a reading: polling goes on
 * (`app_in_foreground` reads only the foreground app, so for it any observation is
 * a reading). A `not_visible` passes only after two consecutive readings at least
 * `pollMs` apart both lack the element; any other assertion that passes on a frame
 * with `stable: false` passes only once the next reading passes too. While a pass is
 * waiting for its confirming reading the sleep is never shortened, so when the pass
 * comes less than `pollMs` before the deadline the wait may run past it, by at most
 * one poll interval: the confirming observation starts by `timeoutMs + pollMs` and is
 * done by then or `finalReadingMs` after it starts, whichever is later. In all, the wait
 * ends by `timeoutMs + pollMs + finalReadingMs` (`timeoutMs + finalReadingMs` without a
 * pending confirmation).
 * A pass that is still unconfirmed when time runs out returns `passed: false` with
 * `unconfirmed: true` (no verdict). The observe
 * deadline and the default sleep run on `timers`. Abort rejects with the signal's reason;
 * a malformed selector, a `timeoutMs` that is not > 0 or a `pollMs` or `finalReadingMs`
 * that is not >= 0 throws before the device is touched.
 */
export async function waitForAssertion(
  driver: Observer,
  assertion: Assertion,
  opts: WaitOptions = {},
): Promise<WaitResult> {
  checkWaitOptions(opts);
  const selector = assertionSelector(assertion);
  if (selector !== undefined) parseSelector(selector);
  if ('app_in_foreground' in assertion) foregroundAppId(assertion.app_in_foreground, opts.platform);
  const evaluate = (obs: Observation): AssertionResult => evaluateAssertion(assertion, obs, {
    ...(opts.scrub ? { scrub: opts.scrub } : {}), ...(opts.platform ? { platform: opts.platform } : {}),
  });
  const { value: _value, ...result } = await pollFor(driver, evaluate, {
    needsConfirm: 'not_visible' in assertion,
    anyObservationReads: 'app_in_foreground' in assertion,
  }, opts);
  return result;
}

/** A `waitForText` result: `value` is set when it passed. */
export interface TextResult extends WaitResult {
  value?: string;
}

/**
 * The text of the one element `selector` matches: its text, NFC-normalized and trimmed like
 * `text_equals` compares it, or its label when the text is empty. Fails (no value) when no element
 * or several match, or the one match has no text. Throws `SelectorSyntaxError` for a bad selector.
 *
 * Messages never quote screen text: the value read becomes a remembered value that reports mask,
 * and an ambiguous match's texts are what the test meant to read. They name the selector, the
 * match count, the matches' roles and ids, and the value's length.
 */
export function readText(selector: string, obs: Observation, opts: EvaluateOptions = {}): AssertionResult & { value?: string } {
  if (!obs.hierarchy.length) return { passed: false, reason: 'hierarchy empty' };
  const hits = findNodes(obs.hierarchy, selector, obs.screen);
  if (!hits.length) return missing(selector, obs);
  if (hits.length > 1) {
    const list = hits.slice(0, 3).map((n) => `${n.role}${n.id ? `#${opts.scrub ? opts.scrub(n.id) : n.id}` : ''}`).join(', ');
    return { passed: false, reason: `${q(selector)}: ambiguous selector (${hits.length} matches): ${list}${hits.length > 3 ? ', ...' : ''}` };
  }
  const node = hits[0]!;
  const value = norm(node.text) || norm(node.label);
  if (!value) return { passed: false, reason: `${q(selector)} has no text` };
  return { passed: true, reason: `${q(selector)} has text (${value.length} characters)`, value };
}

/**
 * Poll like `waitForAssertion` until exactly one element matches `selector` with a non-empty text
 * (see `readText`), on a stable frame (an unstable one needs the next reading to read the same
 * value; a stable frame is taken as it is), or
 * `timeoutMs` runs out. The value returned is the one read on the confirming frame.
 */
export async function waitForText(driver: Observer, selector: string, opts: WaitOptions = {}): Promise<TextResult> {
  checkWaitOptions(opts);
  parseSelector(selector);
  return pollFor(driver, (obs) => readText(selector, obs, opts.scrub ? { scrub: opts.scrub } : {}), {
    needsConfirm: false,
    anyObservationReads: false,
  }, opts);
}

/** Durations are checked before selectors, so a bad option is a RangeError whatever the selector. */
function checkWaitOptions(opts: WaitOptions): void {
  checkDuration('timeoutMs', opts.timeoutMs ?? 5000, true);
  checkDuration('pollMs', opts.pollMs ?? 300);
  checkDuration('finalReadingMs', opts.finalReadingMs ?? DEFAULT_FINAL_READING_MS);
}

/**
 * The polling loop shared by `waitForAssertion` and `waitForText`. A pass waiting for its
 * confirming reading is confirmed only by a reading with the same `value` (text that is still
 * changing, e.g. mid-animation, starts the wait for confirmation again).
 */
async function pollFor(
  driver: Observer,
  evaluate: (obs: Observation) => AssertionResult & { value?: string },
  mode: { needsConfirm: boolean; anyObservationReads: boolean },
  opts: WaitOptions,
): Promise<TextResult> {
  const { timeoutMs = 5000, pollMs = 300, finalReadingMs = DEFAULT_FINAL_READING_MS, signal, now = Date.now, timers = globalTimers } = opts;
  const sleep = opts.sleep ?? sleepOn(timers);
  checkDuration('timeoutMs', timeoutMs, true);
  checkDuration('pollMs', pollMs);
  checkDuration('finalReadingMs', finalReadingMs);
  const { needsConfirm } = mode;
  const start = now();
  let attempts = 0;
  let readings = 0;
  /** The longest an observe that returned a screen has taken. */
  let slowestMs = 0;
  let lastWasReading = false;
  let last: Observation | undefined;
  /** When the current run of passing readings that still needs confirming began. */
  let passSince: number | undefined;
  /** The value of the pass waiting for confirmation. */
  let pendingValue: string | undefined;
  /** Time (since start) the current observation must be done by: the timeout, or one poll later while confirming. */
  let deadline = timeoutMs;
  const progress = (elapsedMs: number): Omit<WaitResult, 'passed' | 'reason'> => ({
    attempts, elapsedMs, readings, lastWasReading, ...(last ? { last } : {}),
  });
  const after = (elapsedMs: number): string => `after ${elapsedMs} ms (${plural(attempts, 'attempt')})`;
  for (;;) {
    signal?.throwIfAborted();
    attempts++;
    const startedAt = now() - start;
    const left = deadline - startedAt;
    const floor = finalReadingMs && Math.max(finalReadingMs, Math.min(Math.ceil(1.5 * slowestMs), MAX_SLOW_READING_MS));
    const limitMs = Math.max(left, floor);
    const out = await observeWithin(driver, limitMs, left, timers, signal);
    let elapsedMs = now() - start;
    if ('timedOut' in out) {
      lastWasReading = false;
      return { passed: false, reason: `observe timed out ${after(Math.max(elapsedMs, startedAt + limitMs))}`, ...progress(elapsedMs) };
    }
    let r: AssertionResult & { value?: string };
    /** This reading passed but still needs confirming. */
    let pending = false;
    if ('error' in out) {
      r = { passed: false, reason: out.error };
      lastWasReading = false;
      passSince = undefined;
    } else {
      slowestMs = Math.max(slowestMs, elapsedMs - startedAt);
      r = evaluate(out.obs);
      lastWasReading = !r.noReading && (mode.anyObservationReads || out.obs.hierarchy.length > 0);
      if (lastWasReading) {
        readings++;
        last = out.obs;
      }
      const unstable = (out.obs as Partial<StableObservation>).stable === false;
      if (r.passed) {
        const t = now();
        // not_visible: the two readings must be pollMs apart; an unstable frame needs any next reading.
        if (passSince !== undefined && r.value !== pendingValue) passSince = undefined;
        pendingValue = r.value;
        const confirmed = passSince !== undefined && t - passSince >= (needsConfirm ? pollMs : 0);
        if ((needsConfirm || unstable) && !confirmed) {
          passSince ??= t;
          pending = true;
          r = { passed: false, reason: `${r.reason} once${unstable ? ' on a frame that was not stable' : ''}, not yet confirmed` };
        }
      } else {
        passSince = undefined;
      }
    }
    elapsedMs = now() - start;
    if (r.passed) return { ...r, ...progress(elapsedMs) };
    const remaining = timeoutMs - elapsedMs;
    const stop = (): WaitResult => ({
      passed: false, reason: `${r.reason} ${after(elapsedMs)}`, ...progress(elapsedMs), ...(pending ? { unconfirmed: true } : {}),
    });
    if (remaining <= 0) return stop();
    if (pending && remaining < pollMs) {
      // Do not shorten the sleep: a confirming reading must come a full poll later (for
      // not_visible) and still fit. It gets until one poll interval past the deadline.
      deadline = timeoutMs + pollMs;
      await sleep(pollMs, signal);
      continue;
    }
    await sleep(Math.min(pollMs, remaining), signal);
  }
}
