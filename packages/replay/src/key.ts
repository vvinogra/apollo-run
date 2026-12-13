import { createHash } from 'node:crypto';
import type { Platform } from '@appolo/devices';

/** Bumped when the entry format or the key derivation changes; other versions read as a miss. */
export const CACHE_SCHEMA_VERSION = 1;

/** Which cache file a step belongs to. `appVersion` is `unknown` when the app's version is not known. */
export interface CacheScope {
  testId: string;
  platform: Platform;
  appVersion: string;
}

const sha256 = (...parts: string[]): string => {
  const h = createHash('sha256');
  parts.forEach((p, i) => {
    if (i > 0) h.update('\0');
    h.update(p, 'utf8');
  });
  return h.digest('hex');
};

/** The key every step key chains from: schema version, test id, platform and app version. */
export function baseKey(scope: CacheScope): string {
  return sha256(JSON.stringify([CACHE_SCHEMA_VERSION, scope.testId, scope.platform, scope.appVersion]));
}

/**
 * One key per step: `k[i] = sha256(k[i-1] ‖ 0 ‖ step_i)` with `k[-1] = baseKey(scope)`. A step's key
 * covers every earlier step's text, so editing step i changes the keys of i and every later step
 * and none before it. Pass the texts the runner actually executes (placeholders, never secret values).
 */
export function stepKeys(scope: CacheScope, steps: readonly string[]): string[] {
  const keys: string[] = [];
  let prev = baseKey(scope);
  for (const step of steps) {
    prev = sha256(prev, step);
    keys.push(prev);
  }
  return keys;
}

/**
 * The cache file name for a test on a platform: the id with every char outside `[A-Za-z0-9_-]`
 * replaced by `_` (capped at 80 chars), a hash of the full id so distinct ids never share a file,
 * and the platform. Always one safe path segment, whatever the id holds (`../x`, `a/b`, `CON`).
 */
export function cacheFileName(testId: string, platform: Platform): string {
  const safe = testId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || '_';
  const platformSafe = platform.replace(/[^a-z]/g, '_');
  return `${safe}-${sha256(testId).slice(0, 12)}.${platformSafe}.json`;
}
