import { APICallError, RetryError } from 'ai';
import type { RetryConfig } from './config.js';

export interface TransientInfo {
  transient: boolean;
  statusCode?: number;
  /** Server-requested delay (Retry-After), if any. */
  retryAfterMs?: number;
}

const NETWORK_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

function statusOf(err: unknown): number | undefined {
  if (APICallError.isInstance(err)) return err.statusCode;
  const s = (err as { statusCode?: unknown; status?: unknown } | null)?.statusCode ?? (err as { status?: unknown } | null)?.status;
  return typeof s === 'number' ? s : undefined;
}

function retryAfter(err: unknown): number | undefined {
  if (!APICallError.isInstance(err)) return undefined;
  const h = err.responseHeaders ?? {};
  const ms = h['retry-after-ms'];
  if (ms && Number.isFinite(Number(ms))) return Number(ms);
  const s = h['retry-after'];
  if (!s) return undefined;
  if (Number.isFinite(Number(s))) return Number(s) * 1000;
  const date = Date.parse(s);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/** 408, 409, 425, 429, 5xx and network failures are transient; 4xx auth/validation errors are not. */
export function classifyError(err: unknown): TransientInfo {
  if (RetryError.isInstance(err)) return classifyError(err.lastError);
  const statusCode = statusOf(err);
  if (statusCode !== undefined) {
    const transient = statusCode === 408 || statusCode === 409 || statusCode === 425 || statusCode === 429 || statusCode >= 500;
    return { transient, statusCode, retryAfterMs: retryAfter(err) };
  }
  if (APICallError.isInstance(err)) return { transient: err.isRetryable };
  let cur: unknown = err;
  for (let depth = 0; cur && depth < 5; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string' && NETWORK_CODES.has(code)) return { transient: true };
    if (cur instanceof TypeError && /fetch failed|network/i.test(cur.message)) return { transient: true };
    cur = (cur as { cause?: unknown }).cause;
  }
  return { transient: false };
}

/** Full-jitter exponential backoff: random in [0, min(max, base * 2^(attempt-1))], at least Retry-After. */
export function backoffDelay(attempt: number, cfg: RetryConfig, retryAfterMs?: number, random: () => number = Math.random): number {
  const cap = Math.min(cfg.maxDelayMs, cfg.baseDelayMs * 2 ** Math.max(0, attempt - 1));
  const jittered = Math.floor(random() * cap);
  return retryAfterMs !== undefined ? Math.min(Math.max(jittered, retryAfterMs), Math.max(cfg.maxDelayMs, retryAfterMs)) : jittered;
}

/** Sleep that ends early (rejecting with the signal's reason) when the signal aborts. */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(t);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
