/**
 * Action and selector cache. Keys chain the test's step texts (`stepKeys`), so editing step i
 * invalidates i and later. On replay, each action's selector is re-found in the live hierarchy; if
 * it is missing, the agent self-heals that step only and the cache is updated.
 * See openspec/changes/add-replay-cache/design.md.
 */
export { CACHE_SCHEMA_VERSION, baseKey, cacheFileName, stepKeys, type CacheScope } from './key.js';
export { CacheFileSchema, parseCacheFile, type CacheFile, type CachedAction, type CachedSelector, type CachedStep, type StepEntryInput } from './schema.js';
export {
  FileReplayCache,
  MemoryReplayCache,
  MAX_CACHE_FILE_BYTES,
  toCachedStep,
  type CacheOptions,
  type PutResult,
  type ReplayCache,
  type SkipReason,
} from './store.js';
