import { createHash } from 'node:crypto';
import type { Platform } from '@apollo-run/devices';

/**
 * Bumped when the entry format, the key derivation or what drivers report changes; other versions
 * read as a miss. 2: Android fields parse as `text_field` and an empty field reports a hint, not
 * text; selectors may store a field's `hint`. 3: an entry says whether its step also checks something
 * (`checks`); one written before cannot tell, so its checks would be skipped.
 */
export const CACHE_SCHEMA_VERSION = 3;

/** The app version to use when the build's version is not known. */
export const UNKNOWN_APP_VERSION = 'unknown';

/**
 * Which cache file a step belongs to, and everything its base key covers.
 *
 * `appVersion` is `unknown` when the app's version is not known; the cache is then not tied to a
 * build unless `appBinaryHash` is given (the store warns once). `screen` is the logical screen size
 * from `Observation.screen` (orientation follows from width vs height): selector-less actions replay
 * at raw coordinates, so a different screen must miss. The driver does not report density, font
 * scale or locale yet (`DeviceInfo` has none); they join the base key when it does.
 */
export interface CacheScope {
  testId: string;
  platform: Platform;
  appVersion: string;
  /** sha256 of the installed app binary, when the caller has it. */
  appBinaryHash?: string;
  /** Logical screen size the steps run on (same space as taps), when known. */
  screen?: { width: number; height: number };
}

/** True when nothing ties the scope to a build: unknown app version and no binary hash. */
export function isUnversioned(scope: CacheScope): boolean {
  return scope.appVersion === UNKNOWN_APP_VERSION && !scope.appBinaryHash;
}

const sha256 = (...parts: string[]): string => {
  const h = createHash('sha256');
  parts.forEach((p, i) => {
    if (i > 0) h.update('\0');
    h.update(p, 'utf8');
  });
  return h.digest('hex');
};

/**
 * The key every step key chains from: schema version, test id, platform, app version, app binary
 * hash and screen size (absent fields as `null`).
 */
export function baseKey(scope: CacheScope): string {
  const screen = scope.screen ? [scope.screen.width, scope.screen.height] : null;
  return sha256(
    JSON.stringify([CACHE_SCHEMA_VERSION, scope.testId, scope.platform, scope.appVersion, scope.appBinaryHash ?? null, screen]),
  );
}

/**
 * One key per step: `k[i] = sha256(k[i-1] ‖ 0 ‖ step_i)` with `k[-1] = baseKey(scope)`. A step's key
 * covers every earlier step's text, so editing step i changes the keys of i and every later step
 * and none before it. Pass the compiled texts the runner actually executes (env and params
 * substituted, flows inlined; secrets stay placeholders), so an edited flow file changes the keys too.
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
