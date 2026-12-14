/**
 * Action and selector cache. Keys chain the test's step texts (`stepKeys`), so editing step i
 * invalidates i and later. On replay, each action's selector is re-found in the live hierarchy; if
 * it is missing, the agent self-heals that step only and the cache is updated.
 * Spec: openspec/specs/replay-cache/spec.md; design: openspec/changes/archive/2026-12-13-add-replay-cache/design.md.
 */
export { CACHE_SCHEMA_VERSION, UNKNOWN_APP_VERSION, baseKey, cacheFileName, isUnversioned, stepKeys, type CacheScope } from './key.js';
export { CacheFileSchema, parseCacheFile, type CacheFile, type CachedAction, type CachedSelector, type CachedStep, type StepEntryInput } from './schema.js';
export { centreOf, refind, sameScreen, scalePoint, type RefindOptions, type RefindResult, type Screen } from './refind.js';
export {
  FileReplayCache,
  MemoryReplayCache,
  CACHE_DIR_PARTS,
  CacheDirRefused,
  MAX_CACHE_FILE_BYTES,
  MAX_VARIANTS_PER_INDEX,
  toCachedStep,
  type CacheOptions,
  type FileCacheOptions,
  type RawFile,
  type PutResult,
  type ReplayCache,
  type SkipReason,
} from './store.js';
