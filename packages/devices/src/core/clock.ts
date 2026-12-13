import { sleep } from './process.js';

/**
 * Time source for deadline logic (readiness budgets, process-gone polling).
 * Injectable so tests can run that logic on virtual time: a shared deadline
 * then plays out the same way however slow or loaded the machine is.
 */
export interface Clock {
  /** Milliseconds, like `Date.now()`. */
  now(): number;
  /** Abortable sleep; rejects with the signal's reason when aborted. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** A signal that aborts once `ms` have passed on this clock, like `AbortSignal.timeout`. */
  timeout(ms: number): AbortSignal;
}

/** Wall-clock time and real timers. Frozen: it is shared, so no caller can replace a method for everyone else. */
export const systemClock: Clock = Object.freeze<Clock>({
  now: () => Date.now(),
  sleep: (ms, signal) => sleep(ms, signal),
  timeout: (ms) => AbortSignal.timeout(Math.max(0, ms)),
});
