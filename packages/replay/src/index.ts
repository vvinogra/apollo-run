import type { ResolvedAction } from '@appolo/agent';

/**
 * Cache key: test file hash + step index + app version + platform.
 * On replay, each action's selector is re-found in the live hierarchy; if it is
 * missing, the agent is asked to self-heal that step only and the cache is updated.
 */
export interface ReplayCache {
  get(key: string): Promise<ResolvedAction[] | undefined>;
  put(key: string, actions: ResolvedAction[]): Promise<void>;
  invalidate(key: string): Promise<void>;
}
