import type { ResolvedAction } from '@appolo/agent';
import type { Platform } from '@appolo/devices';
import { UNKNOWN_APP_VERSION, stepKeys, type CacheScope, type PutResult, type ReplayCache, type StepEntryInput } from '@appolo/replay';
import type { ResolvedStep } from '@appolo/spec';

/**
 * Recorder for the replay cache (openspec/changes/add-replay-cache, task 1.2). runTest notes every
 * step of the test's own sequence (setup, steps, the check-only step, expected_state assertions;
 * never teardown) as it runs; when the test passes, `recordPassedTest` stores the action steps'
 * resolved actions in one `put`. A test that does not pass records nothing.
 *
 * Keys chain over the whole executed sequence, using what the runner actually sends: `action:<goal>`
 * for an agent step (the goal with any appended expected-state check), `assert:<canonical JSON>` for
 * an assertion. The texts are the compiled ones (env and params substituted, flows inlined), with
 * `${secrets.x}` placeholders, never values.
 */

/**
 * `record`: store the steps of a passing test (replay comes with task 1.3). `update` (`--update-cache`):
 * the same, then drop the entries past the test's last step. Leave `cache` out for `--no-cache`.
 */
export type CacheMode = 'record' | 'update';

export interface TestCacheOptions {
  store: ReplayCache;
  /** Default `record`. */
  mode?: CacheMode;
  /** The app build's version. Default `unknown` (the store warns once). */
  appVersion?: string;
  /** sha256 of the installed app binary, when known. */
  appBinaryHash?: string;
  /**
   * Called when recording threw something the store does not absorb (a bug). Recording never fails
   * the test. Default: `process.emitWarning`.
   */
  warn?: (message: string) => void;
}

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
 * The text a step contributes to the key chain: `action:<goal sent>` (plus, when the verifier is
 * shown one, `\0expected:<expected>`, so editing expected_state text invalidates in pro too) or
 * `assert:<canonical JSON>`.
 */
export function cacheStepText(step: ResolvedStep, goal?: string, expected?: string): string {
  if (step.kind === 'assert') return `assert:${canonicalJson(step.assert)}`;
  return `action:${goal ?? step.text}${expected !== undefined ? `\0expected:${expected}` : ''}`;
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
  /** Logical screen size of the step's first observation. */
  screen?: { width: number; height: number };
}

export interface RecordInput {
  cache: TestCacheOptions;
  testId: string;
  platform: Platform;
  profile: 'flash' | 'pro';
  /** The whole executed sequence (teardown excluded), in order. */
  steps: readonly RecordedStep[];
}

/** The scope a test's steps are stored under: the screen is the first one the test observed. */
export function recordScope(input: Pick<RecordInput, 'cache' | 'testId' | 'platform' | 'steps'>): CacheScope {
  const screen = input.steps.find((s) => s.screen)?.screen;
  return {
    testId: input.testId,
    platform: input.platform,
    appVersion: input.cache.appVersion ?? UNKNOWN_APP_VERSION,
    ...(input.cache.appBinaryHash ? { appBinaryHash: input.cache.appBinaryHash } : {}),
    ...(screen ? { screen } : {}),
  };
}

/**
 * Store the steps of a passed test: one entry per cacheable step that performed at least one action
 * (a step that only looked has nothing to replay and stays live), keyed by the chain over every
 * executed step. The store skips non-replayable steps and steps holding a secret value. In `update`
 * mode, entries past the last executed step are dropped. Never throws: a store failure is a warning
 * (the store's own, or `cache.warn`), and the result is undefined.
 */
export async function recordPassedTest(input: RecordInput): Promise<PutResult | undefined> {
  const { cache } = input;
  try {
    const scope = recordScope(input);
    const keys = stepKeys(scope, input.steps.map((s) => s.text));
    const entries: StepEntryInput[] = input.steps.flatMap((s, i) => (s.cacheable && s.actions?.length
      ? [{ index: s.index, key: keys[i]!, profile: input.profile, ...(s.screen ? { screen: s.screen } : {}), actions: s.actions }]
      : []));
    const result = await cache.store.put(scope, entries);
    if (cache.mode === 'update') await cache.store.invalidateFrom(scope, input.steps.length);
    return result;
  } catch (err) {
    const warn = cache.warn ?? ((m: string) => process.emitWarning(m, 'AppoloReplayCache'));
    warn(`replay cache: recording test ${input.testId} failed (${err instanceof Error ? err.message : String(err)}); continuing without it`);
    return undefined;
  }
}
