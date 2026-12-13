import { LlmAbortedError, LlmTimeoutError } from './errors.js';

const TIMEOUT = Symbol('appolo.timeout');

export interface Deadline {
  /** Fires on caller abort or timeout. Pass to the SDK and to sleeps. */
  signal: AbortSignal;
  /**
   * Run `fn` and settle as soon as the deadline fires, even if `fn` ignores its signal
   * (a hung socket or a provider that never answers).
   */
  run<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T>;
  /** Map an error caused by the deadline to LlmTimeoutError / LlmAbortedError; otherwise undefined. */
  translate(err: unknown): Error | undefined;
  dispose(): void;
}

/** One timeout for the whole call (all attempts), combined with the caller's AbortSignal. */
export function createDeadline(timeoutMs: number, callerSignal: AbortSignal | undefined, what: string): Deadline {
  const timer = new AbortController();
  const handle = setTimeout(() => timer.abort(TIMEOUT), timeoutMs);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timer.signal]) : timer.signal;

  const translate = (_err: unknown): Error | undefined => {
    if (callerSignal?.aborted) return new LlmAbortedError(callerSignal.reason);
    if (timer.signal.aborted) return new LlmTimeoutError(timeoutMs, what);
    return undefined;
  };

  return {
    signal,
    translate,
    run<T>(fn: (s: AbortSignal) => Promise<T>): Promise<T> {
      if (signal.aborted) return Promise.reject(translate(signal.reason) ?? signal.reason);
      return new Promise<T>((resolve, reject) => {
        const onAbort = (): void => reject(translate(signal.reason) ?? signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
        fn(signal).then(
          (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
          (e) => { signal.removeEventListener('abort', onAbort); reject(translate(e) ?? e); },
        );
      });
    },
    dispose(): void {
      clearTimeout(handle);
    },
  };
}
