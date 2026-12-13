import { createHash } from 'node:crypto';
import type { WaitForStableOptions } from '../types.js';
import { sleep, throwIfAborted } from './process.js';

export const DEFAULT_STABLE_POLL_MS = 300;
export const DEFAULT_STABLE_CAP_MS = 5_000;

export function hashScreenshot(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface StableResult { stable: boolean; waitedMs: number; polls: number }

/**
 * Poll screenshots until two consecutive hashes match or the cap is reached,
 * and report which happened. A screen that animates forever returns at the
 * cap with `stable: false` instead of hanging the test.
 */
export async function pollUntilStable(
  capture: (signal?: AbortSignal) => Promise<Uint8Array>,
  opts: WaitForStableOptions = {},
  now: () => number = Date.now,
): Promise<StableResult> {
  const pollMs = Math.max(0, opts.pollMs ?? DEFAULT_STABLE_POLL_MS);
  const capMs = Math.max(0, opts.capMs ?? DEFAULT_STABLE_CAP_MS);
  const started = now();
  let previous: string | undefined;
  let polls = 0;
  for (;;) {
    throwIfAborted(opts.signal);
    const hash = hashScreenshot(await capture(opts.signal));
    polls++;
    const waitedMs = now() - started;
    if (previous !== undefined && hash === previous) return { stable: true, waitedMs, polls };
    previous = hash;
    if (waitedMs + pollMs > capMs) return { stable: false, waitedMs, polls };
    await sleep(pollMs, opts.signal);
  }
}
