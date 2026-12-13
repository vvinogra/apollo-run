import { createHash } from 'node:crypto';
import type { WaitForStableOptions } from '../types.js';
import { throwIfAborted } from './process.js';
import { systemClock, type Clock } from './clock.js';

export const DEFAULT_STABLE_POLL_MS = 300;
export const DEFAULT_STABLE_CAP_MS = 5_000;
/** No single screenshot may take longer than this, whatever the cap. */
export const MAX_CAPTURE_MS = 10_000;

export function hashScreenshot(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface StableResult { stable: boolean; waitedMs: number; polls: number }

/**
 * Poll screenshots until two consecutive hashes match or the cap is reached,
 * and report which happened. A screen that animates forever returns at the
 * cap with `stable: false` instead of hanging the test. Each capture gets at
 * most the time left before the cap (and never more than 10 s), so a slow or
 * hung screenshot cannot push the wait past the cap.
 *
 * `clock` supplies the time and the waits between polls (default: wall clock),
 * so a test can play the cap out on virtual time. The per-capture budget stays
 * a real timer, because it bounds a real screenshot call.
 */
export async function pollUntilStable(
  capture: (signal: AbortSignal, timeoutMs: number) => Promise<Uint8Array>,
  opts: WaitForStableOptions = {},
  clock: Pick<Clock, 'now' | 'sleep'> = systemClock,
): Promise<StableResult> {
  const now = (): number => clock.now();
  const pollMs = Math.max(0, opts.pollMs ?? DEFAULT_STABLE_POLL_MS);
  const capMs = Math.max(0, opts.capMs ?? DEFAULT_STABLE_CAP_MS);
  const started = now();
  let previous: string | undefined;
  let polls = 0;
  for (;;) {
    throwIfAborted(opts.signal);
    const budget = Math.min(MAX_CAPTURE_MS, Math.max(1, capMs - (now() - started)));
    const bytes = await captureWithin(capture, budget, opts.signal);
    if (bytes === null) return { stable: false, waitedMs: now() - started, polls };
    const hash = hashScreenshot(bytes);
    polls++;
    const waitedMs = now() - started;
    if (previous !== undefined && hash === previous) return { stable: true, waitedMs, polls };
    previous = hash;
    if (waitedMs + pollMs > capMs) return { stable: false, waitedMs, polls };
    await clock.sleep(pollMs, opts.signal);
  }
}

/** One capture bounded by `budgetMs`; null when the budget ran out first. */
async function captureWithin(
  capture: (signal: AbortSignal, timeoutMs: number) => Promise<Uint8Array>,
  budgetMs: number,
  outer?: AbortSignal,
): Promise<Uint8Array | null> {
  const budget = new AbortController();
  const timer = setTimeout(() => budget.abort(new Error('screenshot budget exhausted')), budgetMs);
  const signal = outer ? AbortSignal.any([outer, budget.signal]) : budget.signal;
  let onAbort: (() => void) | undefined;
  const expired = new Promise<null>((resolve) => {
    onAbort = () => resolve(null);
    budget.signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const pending = capture(signal, budgetMs);
    pending.catch(() => undefined); // a capture abandoned at the budget may still reject later
    const result = await Promise.race([pending, expired]);
    throwIfAborted(outer);
    return result;
  } catch (e) {
    throwIfAborted(outer);
    if (budget.signal.aborted) return null;
    throw e;
  } finally {
    clearTimeout(timer);
    if (onAbort) budget.signal.removeEventListener('abort', onAbort);
  }
}
