import { LlmAbortedError, LlmTimeoutError } from './errors.js';
import { MAX_TIMEOUT_MS } from './config.js';

const TIMEOUT = Symbol('apollo.timeout');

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

/**
 * One timeout for a model request and its transient retries, combined with the caller's
 * AbortSignal. The client starts a fresh one for its single retry after a timeout and for a request
 * asked again after an empty reply.
 */
export function createDeadline(timeoutMs: number, callerSignal: AbortSignal | undefined, what: string): Deadline {
  // Config validation caps timeouts; clamp here too, since setTimeout fires after 1 ms above 2^31-1.
  const ms = Math.min(Math.max(1, Math.floor(timeoutMs)), MAX_TIMEOUT_MS);
  const timer = new AbortController();
  const handle = setTimeout(() => timer.abort(TIMEOUT), ms);
  // Combine by hand rather than AbortSignal.any, so the listener on a long-lived caller
  // signal (one per test or run) is removed in dispose() and nothing accumulates on it.
  let onCallerAbort: (() => void) | undefined;
  if (callerSignal) {
    if (callerSignal.aborted) timer.abort(callerSignal.reason);
    else {
      onCallerAbort = (): void => timer.abort(callerSignal.reason);
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }
  const signal = timer.signal;

  const translate = (_err: unknown): Error | undefined => {
    if (callerSignal?.aborted) return new LlmAbortedError(callerSignal.reason);
    if (timer.signal.aborted && timer.signal.reason === TIMEOUT) return new LlmTimeoutError(timeoutMs, what);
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
      if (onCallerAbort) callerSignal?.removeEventListener('abort', onCallerAbort);
      onCallerAbort = undefined;
    },
  };
}
