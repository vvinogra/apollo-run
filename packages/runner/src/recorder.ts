import type { ResolvedAction } from '@appolo/agent';
import type { Platform } from '@appolo/devices';
import { UNKNOWN_APP_VERSION, stepKeys, type CacheScope, type PutResult, type ReplayCache, type StepEntryInput } from '@appolo/replay';
import type { ResolvedStep } from '@appolo/spec';

/**
 * Recorder for the replay cache (openspec/changes/add-replay-cache, task 1.2). runTest notes every
 * step of the test's own sequence (setup, steps, the check-only step, expected_state assertions;
 * never teardown) as it runs; when the test passes, `recordPassedTest` stores the action steps'
 * resolved actions in one `put`. A test that does not pass records nothing through it; the one
 * exception is self-heal (`healStep`): a step whose cached entry missed and that then passed live
 * replaces its own entry as soon as it passes, whatever happens later in the test.
 *
 * Keys chain over the whole executed sequence: `action:<compiled step text>` (plus
 * `\0expected:<expected>` for the step that carries the expected-state check) for an agent step,
 * `assert:<canonical JSON>` for an assertion. The text does not depend on the profile (flash appends
 * the check to the goal it sends, pro hands it to the verifier; the actions are device actions
 * either way). The texts are the compiled ones (env and params substituted, flows inlined), with
 * `${secrets.x}` placeholders, never values.
 */

/**
 * `replay` (the default): replay cached steps (see replayer.ts) and store the steps of a passing
 * test. `record`: store only, never read. `update` (`--update-cache`): never read; store, then drop
 * the entries past the test's last step. Leave `cache` out for `--no-cache`.
 */
export type CacheMode = 'replay' | 'record' | 'update';

export interface TestCacheOptions {
  store: ReplayCache;
  /** Default `replay`. */
  mode?: CacheMode;
  /** The app build's version. Default `unknown` (the store warns once). */
  appVersion?: string;
  /**
   * sha256 of the app build under test, when known: one value, or one per platform (the test's
   * platform picks it). Part of every key, so a new build misses everywhere.
   */
  appBinaryHash?: string | Partial<Record<Platform, string>>;
  /**
   * Read the cache (`replay` mode) only when `appBinaryHash` has a value for the test's platform;
   * without one the cache is still written but never read. The CLI sets it: the app version is not
   * known there, so only the build's hash ties a cached path to the build it was recorded on.
   */
  requireAppBinaryHash?: boolean;
  /**
   * Called when recording threw something the store does not absorb (a bug), timed out, or was
   * skipped for an unknown screen size. Recording never fails the test. Default: `process.emitWarning`.
   */
  warn?: (message: string) => void;
  /** Longest wait for the store's write; past it the test goes on (the write may still land). Default 5000 ms. */
  writeTimeoutMs?: number;
}

/** The build hash `cache` gives for `platform`, if any. */
export function appBinaryHashFor(cache: Pick<TestCacheOptions, 'appBinaryHash'>, platform: Platform): string | undefined {
  const h = cache.appBinaryHash;
  return (typeof h === 'string' ? h : h?.[platform]) || undefined;
}

/** Default bound on one test's cache write. */
export const DEFAULT_CACHE_WRITE_TIMEOUT_MS = 5_000;

/** JSON with object keys sorted at every level, so equal values always give the same text. */
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort((v as Record<string, unknown>)[k])]));
    }
    return v;
  };
  return JSON.stringify(sort(value)) ?? 'null';
}

/**
 * The text a step contributes to the key chain: `action:<compiled step text>` (plus, for the step
 * that carries the expected-state check, `\0expected:<expected>`, so editing expected_state text
 * invalidates it) or `assert:<canonical JSON>`. Built from the compiled step, never from the goal a
 * profile sends, so flash and pro give the same keys.
 */
export function cacheStepText(step: ResolvedStep, expected?: string): string {
  if (step.kind === 'assert') return `assert:${canonicalJson(step.assert)}`;
  return `action:${step.text}${expected !== undefined ? `\0expected:${expected}` : ''}`;
}

/** One executed step as the recorder sees it. */
export interface RecordedStep {
  /** Position in the executed sequence (`StepRecord.index`). */
  index: number;
  /** From `cacheStepText`. */
  text: string;
  /** False for steps whose actions are not stored (assertions, the check-only step). */
  cacheable: boolean;
  /** The agent's resolved actions, for a step that returned a result. */
  actions?: readonly ResolvedAction[];
  /** Screen size the driver reported with the step's first observation (never a hierarchy guess). */
  screen?: { width: number; height: number };
  /**
   * The step's run took a detour that replay should not repeat (an action the driver refused, that
   * failed or timed out; a relaunch after leaving the app): not stored, and its old entry is removed.
   */
  detoured?: boolean;
}

export interface RecordInput {
  cache: TestCacheOptions;
  testId: string;
  platform: Platform;
  profile: 'flash' | 'pro';
  /** The whole executed sequence (teardown excluded), in order. */
  steps: readonly RecordedStep[];
}

/**
 * The scope a test's steps are stored under: the screen is the first one the driver reported in the
 * test. Undefined when no step has a reported screen size: the key would not pin the screen the
 * coordinates belong to, so nothing is recorded.
 */
export function recordScope(input: Pick<RecordInput, 'cache' | 'testId' | 'platform' | 'steps'>): CacheScope | undefined {
  const screen = input.steps.find((s) => s.screen)?.screen;
  if (!screen) return undefined;
  return {
    testId: input.testId,
    platform: input.platform,
    appVersion: input.cache.appVersion ?? UNKNOWN_APP_VERSION,
    ...(appBinaryHashFor(input.cache, input.platform) ? { appBinaryHash: appBinaryHashFor(input.cache, input.platform)! } : {}),
    screen,
  };
}

/** Stores already warned that the screen size was unknown (one warning per store). */
const warnedNoScreen = new WeakSet<ReplayCache>();

const warnerOf = (cache: TestCacheOptions) => cache.warn ?? ((m: string) => process.emitWarning(m, 'AppoloReplayCache'));

/**
 * Store the steps of a passed test: one entry per cacheable step, keyed by the chain over every
 * executed step. Every cacheable step goes to `put`, so the store also removes the old entry of a
 * step it does not keep: one that performed no action (`no-actions`), took a detour (`detoured`),
 * is not replayable or holds a secret value. In `update` mode, entries past the last executed step
 * are dropped. With no reported screen size nothing is recorded (one warning per store). Never
 * throws: a store failure is a warning (the store's own, or `cache.warn`), and the result is
 * undefined. The write is bounded by `cache.writeTimeoutMs`: past it the result is undefined and
 * the test goes on.
 */
export async function recordPassedTest(input: RecordInput): Promise<PutResult | undefined> {
  const { cache } = input;
  const warn = warnerOf(cache);
  const scope = recordScope(input);
  if (!scope) {
    if (!warnedNoScreen.has(cache.store)) {
      warnedNoScreen.add(cache.store);
      warn('replay cache: the driver reported no screen size, so nothing is recorded (keys must pin the screen that coordinates belong to)');
    }
    return undefined;
  }
  const write = async (): Promise<PutResult | undefined> => {
    try {
      const keys = stepKeys(scope, input.steps.map((s) => s.text));
      const entries: StepEntryInput[] = input.steps.flatMap((s, i) => (s.cacheable
        ? [{
          index: s.index, key: keys[i]!, profile: input.profile, ...(s.screen ? { screen: s.screen } : {}),
          actions: s.actions ?? [], ...(s.detoured ? { detoured: true } : {}),
        }]
        : []));
      const result = await cache.store.put(scope, entries);
      if (cache.mode === 'update') await cache.store.invalidateFrom(scope, input.steps.length);
      return result;
    } catch (err) {
      warn(`replay cache: recording test ${input.testId} failed (${err instanceof Error ? err.message : String(err)}); continuing without it`);
      return undefined;
    }
  };
  return bounded(cache, input.testId, write);
}

/** Wait for `write` up to `cache.writeTimeoutMs`; past it warn and resolve undefined (the write may still land). */
async function bounded<T>(cache: TestCacheOptions, testId: string, write: () => Promise<T | undefined>): Promise<T | undefined> {
  const timeoutMs = cache.writeTimeoutMs ?? DEFAULT_CACHE_WRITE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), timeoutMs);
    timer.unref?.();
  });
  try {
    const outcome = await Promise.race([write(), timedOut]);
    if (outcome !== 'timeout') return outcome;
    warnerOf(cache)(`replay cache: recording test ${testId} took longer than ${timeoutMs} ms; continuing without waiting for it`);
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export interface HealInput {
  cache: TestCacheOptions;
  testId: string;
  profile: 'flash' | 'pro';
  /** The scope and chained key the replayer looked the step up with (so the healed entry replaces that one). */
  scope: CacheScope;
  key: string;
  /** The step as it ran: replayed actions (if any) followed by the live ones. */
  step: RecordedStep;
}

/**
 * Self-heal (task 1.4): a step whose cached entry missed and that then passed live replaces that
 * one entry right away, even if a later step fails. Only a step the recorder would store is
 * written (it has actions, no detour, every action replayable); otherwise nothing is written and
 * the old entry stays (a green run's recorder still applies its own rules). The store's secret
 * check still applies: a step it refuses as `secret` loses its entry. True when the step was
 * stored. Never throws; bounded by `cache.writeTimeoutMs` like the recorder.
 */
export async function healStep(input: HealInput): Promise<boolean> {
  const { cache, step } = input;
  const actions = step.actions ?? [];
  if (!step.cacheable || step.detoured || actions.length === 0 || actions.some((a) => a.replayable === false)) return false;
  const result = await bounded(cache, input.testId, async () => {
    try {
      return await cache.store.put(input.scope, [{
        index: step.index, key: input.key, profile: input.profile, ...(step.screen ? { screen: step.screen } : {}), actions,
      }]);
    } catch (err) {
      warnerOf(cache)(`replay cache: healing step ${step.index + 1} of test ${input.testId} failed (${err instanceof Error ? err.message : String(err)}); continuing without it`);
      return undefined;
    }
  });
  return !!result?.stored.includes(step.index);
}
