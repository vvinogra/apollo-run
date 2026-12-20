import type { ResolvedAction } from '@apollo-run/agent';
import type { Platform } from '@apollo-run/devices';
import { UNKNOWN_APP_VERSION, stepKeys, toCachedStep, type CacheScope, type PutResult, type ReplayCache, type StepEntryInput } from '@apollo-run/replay';
import type { ResolvedStep } from '@apollo-run/spec';

/**
 * Recorder for the replay cache (openspec/specs/replay-cache, "Record on green"; task 1.2 of the
 * archived change openspec/changes/archive/2026-12-13-add-replay-cache). runTest notes every step of
 * the test's own sequence (setup, steps, the check-only step, expected_state assertions; never
 * teardown) as it runs; when the test passes, `recordPassedTest` stores the action steps'
 * resolved actions in one `put`. A test that does not pass records nothing through it; the one
 * exception is self-heal (`healEntry`): a step whose cached entry missed and that then passed live
 * is queued while the test runs and replaces its own entry in the write after the test
 * (`writeTestCache`), whatever happens later in the test.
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
 * test. `record`: store only, never read. `update` (`--cache update`): never read; store, then drop
 * the entries past the test's last step. Leave `cache` out for `--cache off`.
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
  // Not part of the chain (see chainKeys): its settings and files are not the agent's context.
  if (step.kind === 'device') return '';
  if (step.kind === 'assert') return `assert:${canonicalJson(step.assert)}`;
  if (step.kind === 'remember') return `remember:${step.as}\0${step.selector}`;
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

const warnerOf = (cache: TestCacheOptions) => cache.warn ?? ((m: string) => process.emitWarning(m, 'ApolloReplayCache'));

/**
 * Keys over a test's steps in order, where a step with empty text (a `device:` step, see
 * cacheStepText) is left out of the chain: it gets the key of the step before it and does not
 * change the keys after it. Device steps hold absolute file paths and environment settings, and
 * they are never cached themselves.
 */
export function chainKeys(scope: CacheScope, texts: readonly string[]): string[] {
  const kept = texts.filter((t) => t !== '');
  const keys = stepKeys(scope, kept);
  let k = -1;
  return texts.map((t) => {
    if (t !== '') k++;
    return k >= 0 ? keys[k]! : '';
  });
}

/** The recorder's entries for a passed test: one per cacheable step, keyed by the chain over every executed step. */
function recordEntries(scope: CacheScope, input: Pick<RecordInput, 'profile' | 'steps'>): StepEntryInput[] {
  const keys = chainKeys(scope, input.steps.map((s) => s.text));
  return input.steps.flatMap((s, i) => (s.cacheable
    ? [{
      index: s.index, key: keys[i]!, profile: input.profile, ...(s.screen ? { screen: s.screen } : {}),
      actions: s.actions ?? [], ...(s.detoured ? { detoured: true } : {}),
    }]
    : []));
}

/**
 * Store the steps of a passed test: one entry per cacheable step, keyed by the chain over every
 * executed step. Every cacheable step goes to `put`, so the store also removes the old entry of a
 * step it does not keep: one that performed no action (`no-actions`), took a detour (`detoured`),
 * is not replayable or holds a secret value. In `update` mode, entries past the last executed step
 * are dropped. With no reported screen size nothing is recorded (one warning per store). Never
 * throws: a store failure is a warning (the store's own, or `cache.warn`), and the result is
 * undefined. The write is bounded by `cache.writeTimeoutMs`: past it the result is undefined and
 * the test goes on (the write may still land). runTest calls `writeTestCache`, which does this
 * and the test's queued self-heals in one put.
 */
export async function recordPassedTest(input: RecordInput): Promise<PutResult | undefined> {
  return (await writeTestCache({ cache: input.cache, testId: input.testId, profile: input.profile, record: { platform: input.platform, steps: input.steps } })).put;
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

export interface HealEntryInput {
  /** The step as it ran: replayed actions (if any) followed by the live ones. */
  step: RecordedStep;
  /** The chained key the replayer looked the step up with, so the healed entry replaces that one. */
  key: string;
  profile: 'flash' | 'pro';
  /**
   * The run's secret redactor (runTest passes the vault's `scrub`; the CLI gives the store the same
   * one). An entry with a string it would change is not healed, so the old entry stays.
   */
  redact?: (text: string) => string;
}

/**
 * Self-heal (task 1.4): the entry that replaces a missed step's old one, or undefined when the step
 * must not heal (nothing is queued; in a test that does not pass its old entry stays, while a
 * passing test's recorder still sends the step to `put`, which removes the old entry of a step it
 * refuses). It heals only when the store would keep it: a
 * cacheable step that acted, took no detour, has only replayable actions, is a valid entry and
 * holds no string `redact` would change (`toCachedStep`). Checking before the `put` matters: the
 * store removes the old entry of a step it refuses, which is right for a green run's recorder but
 * not for a heal. Limit: the store applies its own redactor; one that refuses what `redact`
 * allowed (a store given another redactor than the run's vault) still removes the old entry.
 */
export function healEntry(input: HealEntryInput): StepEntryInput | undefined {
  const { step } = input;
  if (!step.cacheable) return undefined;
  const entry: StepEntryInput = {
    index: step.index, key: input.key, profile: input.profile, ...(step.screen ? { screen: step.screen } : {}),
    actions: step.actions ?? [], ...(step.detoured ? { detoured: true } : {}),
  };
  return typeof toCachedStep(entry, input.redact) === 'string' ? undefined : entry;
}

export interface TestCacheWrite {
  cache: TestCacheOptions;
  testId: string;
  profile: 'flash' | 'pro';
  /**
   * Self-heals queued while the test ran (entries from `healEntry`), written whatever its outcome,
   * under the scope the replayer looked them up with.
   */
  heals?: { scope: CacheScope; entries: readonly StepEntryInput[] };
  /** A passed test's whole executed sequence (teardown excluded): the recorder's entries. */
  record?: Pick<RecordInput, 'platform' | 'steps'>;
}

/**
 * The replay cache's one write after a test (runTest calls it after `sink.finish` and
 * `budget.dispose`, never while the test's clock runs): the recorder's entries of a passed test
 * (`record`, see `recordPassedTest`) and the queued self-heals (`heals`), in one `put`. On a passed
 * test the heals repeat the recorder's own entries for those steps under the same keys (both scopes
 * take the first screen the driver reported), so they change nothing unless the screens differed.
 * Bounded by `cache.writeTimeoutMs` like the recorder: past it nothing is reported as written
 * (`healed` empty) and the test goes on, but the write keeps running and may still land later.
 * Never throws: a store failure is a warning. `healed` lists the healed steps the store stored.
 */
export async function writeTestCache(input: TestCacheWrite): Promise<{ healed: number[]; put?: PutResult }> {
  const { cache, record } = input;
  const warn = warnerOf(cache);
  const heals = input.heals?.entries.length ? input.heals : undefined;
  let scope: CacheScope | undefined;
  if (record) {
    scope = recordScope({ cache, testId: input.testId, ...record });
    if (!scope && !warnedNoScreen.has(cache.store)) {
      warnedNoScreen.add(cache.store);
      warn('replay cache: the driver reported no screen size, so nothing is recorded (keys must pin the screen that coordinates belong to)');
    }
  }
  if (!scope && !heals) return { healed: [] };
  const write = async (): Promise<{ healed: number[]; put?: PutResult }> => {
    try {
      const recorded = scope && record ? recordEntries(scope, { profile: input.profile, steps: record.steps }) : [];
      const put = await cache.store.put(scope ?? heals!.scope, [...recorded, ...(heals?.entries ?? [])]);
      if (scope && record && cache.mode === 'update') await cache.store.invalidateFrom(scope, record.steps.length);
      const healed = (heals?.entries ?? []).map((e) => e.index).filter((i) => put.stored.includes(i));
      return { healed, ...(scope ? { put } : {}) };
    } catch (err) {
      warn(`replay cache: recording test ${input.testId} failed (${err instanceof Error ? err.message : String(err)}); continuing without it`);
      return { healed: [] };
    }
  };
  return (await bounded(cache, input.testId, write)) ?? { healed: [] };
}
