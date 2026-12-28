import type { Platform, ReadinessCause } from '../types.js';
import { DriverNotReadyError } from '../types.js';
import type { DriverRpc } from '../grpc/messages.js';
import { parseHierarchy } from './hierarchy.js';
import { sleep } from './process.js';

/**
 * 60 s: on a cold CI emulator the first start after an install spends ~10 s in dex verification
 * and JIT before the server answers, and the first hierarchy read takes seconds more; a restart
 * costs the same again. 30 s failed there (appolo-9al.8).
 */
export const DEFAULT_READINESS_TIMEOUT_MS = 60_000;
/** Longest single GetHierarchy wait while polling: the first read on a cold driver is slow. */
export const READINESS_CALL_CAP_MS = 15_000;

/**
 * The readiness budget: `APOLLO_READINESS_TIMEOUT_MS` when it is a positive whole number of
 * milliseconds (a slow machine may need more, a fast one may want to fail sooner), else
 * `fallback` (60 s; a real iOS device passes its own).
 */
export function readinessTimeoutFromEnv(env: NodeJS.ProcessEnv = process.env, fallback = DEFAULT_READINESS_TIMEOUT_MS): number {
  const raw = env['APOLLO_READINESS_TIMEOUT_MS']?.trim();
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  const ms = Number(raw);
  return ms > 0 && Number.isSafeInteger(ms) ? ms : fallback;
}

/** What to do about a driver that was still not ready after `ms`, the limit it was waited for. */
const raiseHint = (ms: number): string => `set APOLLO_READINESS_TIMEOUT_MS above ${ms} to wait longer`;

export interface ReadinessOptions {
  platform: Platform;
  timeoutMs?: number;
  /** The whole budget `timeoutMs` is a part of, which the error says to raise. Default: `timeoutMs`. */
  budgetMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  /**
   * The start of the driver process, shared with the caller. When given, `timeoutMs` counts from
   * `upAt`, and until that is set the wait is bounded by `launchTimeoutMs`. The caller sets `upAt`
   * when it sees the process running; a reply from the server that is not yet a healthy one sets it
   * too. Polling runs all along, so a driver that answers is ready whether or not `upAt` was set.
   */
  launch?: { upAt: number | null };
  /** Longest wait for `launch.upAt`. Default: `timeoutMs`. */
  launchTimeoutMs?: number;
  /** Returns a message when the driver host process has died; polling stops at once. */
  processExited?: () => string | null;
  /** Time source for the budget. Default: wall clock. */
  now?: () => number;
  /** Wait between polls. Default: a real abortable timer. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/**
 * Ready means a real hierarchy read succeeded: GetHierarchy returned success
 * and a payload that parses to at least one node. A gRPC ping or a screenshot
 * alone is not enough, because the server answers long before UiAutomation is
 * bound. Fails within `timeoutMs` (default 60 s), counted from the process
 * being up when `launch` is given, with a named cause.
 */
export async function awaitDriverReady(rpc: DriverRpc, opts: ReadinessOptions): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS;
  const pollMs = opts.pollMs ?? 500;
  const now = opts.now ?? Date.now;
  const wait = opts.sleep ?? sleep;
  const started = now();
  const launchTimeoutMs = opts.launchTimeoutMs ?? timeoutMs;
  const { launch } = opts;
  /** What is left to wait: of the launch until the process is up, then of the budget. */
  const left = (): number => {
    const upAt = launch ? launch.upAt : started;
    return (upAt === null ? started + launchTimeoutMs : upAt + timeoutMs) - now();
  };
  let cause: ReadinessCause = 'timeout';
  let last = 'no response yet';
  for (;;) {
    if (opts.signal?.aborted) throw new DriverNotReadyError('aborted', 'setup was cancelled', { cause: opts.signal.reason });
    const exited = opts.processExited?.();
    if (exited) throw new DriverNotReadyError('process_exited', exited);
    const remaining = left();
    if (remaining <= 0) break;
    try {
      const res = await rpc.call('getHierarchy', {}, { timeoutMs: Math.min(READINESS_CALL_CAP_MS, Math.max(250, remaining)), signal: opts.signal });
      if (!res.success) {
        cause = 'hierarchy_unavailable';
        last = res.message ?? 'GetHierarchy reported failure';
      } else if (!res.hierarchy) {
        cause = 'hierarchy_unavailable';
        last = 'GetHierarchy returned no hierarchy';
      } else {
        const nodes = parseHierarchy(res.hierarchy, opts.platform);
        if (nodes.length > 0) return;
        cause = 'hierarchy_unavailable';
        last = 'hierarchy is empty (UiAutomation/XCTest not attached to any window)';
      }
      // Not ready, but it replied, so its process is running.
      if (launch) launch.upAt ??= now();
    } catch (e) {
      if (opts.signal?.aborted) continue;
      const code = (e as { code?: number }).code;
      // 16 UNAUTHENTICATED: a driver answers on this port but rejects our
      // session token, so it belongs to another session. Waiting cannot help.
      if (code === 16) throw new DriverNotReadyError('identity_mismatch', `the driver on this port rejected our session token: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
      // 14 UNAVAILABLE, 4 DEADLINE_EXCEEDED: the server is not up (yet).
      if (code === 14 || code === 4 || code === undefined) {
        if (cause !== 'hierarchy_unavailable') cause = 'grpc_unreachable';
      } else {
        cause = 'hierarchy_unavailable';
        if (launch) launch.upAt ??= now();
      }
      last = e instanceof Error ? e.message : String(e);
    }
    const rest = left();
    if (rest <= 0) break;
    try {
      await wait(Math.min(pollMs, rest), opts.signal);
    } catch {
      continue;
    }
  }
  if (launch && launch.upAt === null) {
    throw new DriverNotReadyError('timeout', `the driver process did not start within ${Math.round(launchTimeoutMs / 1000)}s (${raiseHint(launchTimeoutMs)}): ${last}`);
  }
  const within = `${Math.round(timeoutMs / 1000)}s${launch ? ' of the driver starting' : ''}`;
  throw new DriverNotReadyError(cause, `no successful hierarchy read within ${within} (${raiseHint(opts.budgetMs ?? timeoutMs)}): ${last}`);
}
