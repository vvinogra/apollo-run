import { randomBytes } from 'node:crypto';
import { sharedPortAllocator } from '../core/ports.js';
import type { Adb } from './adb.js';

/** Longest one adb command of the check may take: a listing does not wait long on a wedged server. */
const CHECK_TIMEOUT_MS = 3_000;

/** The device side of a check's forward: a socket nothing listens on, named after the process that made it. */
const PROBE = /^localabstract:apollo-probe-(\d+)-[0-9a-f]+$/;

/**
 * Whether an adb server that counts as local opens its forwards somewhere else, as one reached
 * through a tunnel does. A throwaway forward on `serial` (`tcp:0`, to a socket name of its own)
 * makes a server on this computer listen here before adb answers. Yes only when the port refuses a
 * connection while the server still lists that forward, so a server on this computer is never taken
 * for one elsewhere; no in every doubt. The forward is removed again, and so is one a killed process
 * left behind.
 */
export async function forwardsElsewhere(
  adb: Adb,
  serial: string,
  opts: { isListening?: (port: number) => Promise<boolean>; timeoutMs?: number } = {},
): Promise<boolean> {
  const isListening = opts.isListening ?? sharedPortAllocator().isListening;
  const timeoutMs = Math.min(opts.timeoutMs ?? CHECK_TIMEOUT_MS, CHECK_TIMEOUT_MS);
  const name = `localabstract:apollo-probe-${process.pid}-${randomBytes(4).toString('hex')}` as const;
  let port: number | undefined;
  let refused = false;
  try {
    port = await adb.forwardAnyPort(serial, name, timeoutMs);
    refused = !(await isListening(port));
  } catch {
    // Not forwarded, or not known to be: nothing is proved.
  }
  const held = await adb.listForwards(undefined, AbortSignal.timeout(timeoutMs)).catch(() => []);
  const elsewhere = refused && held.some((f) => f.local === `tcp:${port}` && f.remote === name);
  // Without its port (adb did not print it in time, yet may have made the forward), it is found by name.
  const left = held.filter((f) => f.remote === name || isLeftBehind(f.remote)).map((f) => ({ serial: f.serial, port: Number(f.local.slice('tcp:'.length)) }));
  if (port !== undefined && !left.some((f) => f.port === port)) left.push({ serial, port });
  for (const f of left) await adb.removeForward(f.serial, f.port).catch(() => undefined);
  return elsewhere;
}

/** A check's forward whose process is gone. */
function isLeftBehind(remote: string): boolean {
  const pid = Number(PROBE.exec(remote)?.[1]);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}
