import { z } from 'zod';
import type { ResolvedAction, Selector } from '@apollo-run/agent';
import type { Platform } from '@apollo-run/devices';
import { CACHE_SCHEMA_VERSION } from './key.js';

const num = z.number().finite();
const Point = z.object({ x: num, y: num });
const Bounds = z.object({ x: num, y: num, width: num, height: num });
const Permissions = z.record(z.string(), z.enum(['grant', 'deny', 'unset']));

/**
 * The actions replay can perform: `StepAction` (driver actions plus `wait`) without `set_network` and
 * `biometric`, which are left out on purpose, so a step holding one runs live every time. An unknown
 * type fails the file, which reads as a miss.
 */
const Action = z.discriminatedUnion('type', [
  z.object({ type: z.literal('tap'), target: Point, repeat: z.number().int().positive().optional() }),
  z.object({ type: z.literal('long_press'), target: Point, durationMs: num.optional() }),
  z.object({ type: z.literal('input_text'), text: z.string(), clear: z.boolean().optional() }),
  z.object({ type: z.literal('erase_text'), count: z.number().int().nonnegative().optional() }),
  z.object({ type: z.literal('swipe'), from: Point, to: Point, durationMs: num.optional() }),
  z.object({ type: z.literal('drag'), from: Point, to: Point, durationMs: num.optional() }),
  z.object({ type: z.literal('pinch'), center: Point, scale: num }),
  z.object({ type: z.literal('back') }),
  z.object({ type: z.literal('home') }),
  z.object({ type: z.literal('hide_keyboard') }),
  z.object({ type: z.literal('press_key'), key: z.string() }),
  z.object({ type: z.literal('rotate'), orientation: z.enum(['portrait', 'landscape']) }),
  z.object({ type: z.literal('deep_link'), url: z.string() }),
  z.object({
    type: z.literal('launch_app'),
    appId: z.string(),
    clearState: z.boolean().optional(),
    permissions: Permissions.optional(),
    args: z.record(z.string(), z.string()).optional(),
  }),
  z.object({ type: z.literal('kill_app'), appId: z.string() }),
  z.object({ type: z.literal('set_location'), lat: num, lon: num }),
  z.object({ type: z.literal('set_appearance'), mode: z.enum(['light', 'dark']) }),
  z.object({ type: z.literal('set_locale'), locale: z.string() }),
  z.object({ type: z.literal('set_permissions'), appId: z.string(), permissions: Permissions }),
  z.object({ type: z.literal('wait'), ms: num.nonnegative() }),
]);

/**
 * What re-find needs: resource-id / accessibility id, text, content-desc, hint (a field's
 * placeholder; never empty: `selectorOf` leaves an empty one out), class, index, bounds. Every field
 * is optional: an entry without `hint` reads as before.
 */
const CachedSelectorSchema = z.object({
  id: z.string().optional(),
  text: z.string().optional(),
  label: z.string().optional(),
  hint: z.string().min(1).optional(),
  role: z.string().optional(),
  index: z.number().int().optional(),
  bounds: Bounds.optional(),
});

const CachedActionSchema = z.object({
  action: Action,
  selector: CachedSelectorSchema.optional(),
  before: z.string(),
  after: z.string(),
});

export const CachedStepSchema = z.object({
  index: z.number().int().nonnegative(),
  key: z.string().regex(/^[0-9a-f]{64}$/),
  profile: z.enum(['flash', 'pro']).optional(),
  screen: z.object({ width: num, height: num }).optional(),
  checks: z.literal('now').optional(),
  actions: z.array(CachedActionSchema),
});

export const CacheFileSchema = z.object({
  schema: z.literal(CACHE_SCHEMA_VERSION),
  testId: z.string(),
  platform: z.enum(['android', 'ios']),
  appVersion: z.string(),
  steps: z.array(CachedStepSchema),
});

/** A selector as cached: the agent's `Selector` plus the target's bounds (a tie-break for re-find). */
export type CachedSelector = Selector & { bounds?: { x: number; y: number; width: number; height: number } };

/** An action as cached. Never carries `replayable`: non-replayable actions are not cached at all. */
export interface CachedAction {
  action: ResolvedAction['action'];
  selector?: CachedSelector;
  before: string;
  after: string;
}

/** One step's cache entry. `key` is the step's chained key from `stepKeys`. */
export interface CachedStep {
  index: number;
  key: string;
  profile?: 'flash' | 'pro';
  /** Logical screen size the actions were recorded on, so replay can scale swipes. */
  screen?: { width: number; height: number };
  /** The step also asks to check something on screen: after its actions a replay has the model look. */
  checks?: 'now';
  actions: CachedAction[];
}

/** What `put` takes: the step's actions as the agent returned them (with `replayable`). */
export interface StepEntryInput {
  index: number;
  key: string;
  profile?: 'flash' | 'pro';
  screen?: { width: number; height: number };
  /** See StepResult.checks. `earlier` cannot be checked after a replay: `put` removes the key's old entry. */
  checks?: 'now' | 'earlier';
  /** Empty: the step only looked; `put` removes the key's old entry (`no-actions`). */
  actions: ReadonlyArray<ResolvedAction & { selector?: CachedSelector }>;
  /** The step's run took a detour (recovery, refused or timed-out action): `put` removes the key's old entry (`detoured`). */
  detoured?: boolean;
}

export interface CacheFile {
  schema: typeof CACHE_SCHEMA_VERSION;
  testId: string;
  platform: Platform;
  appVersion: string;
  steps: CachedStep[];
}

/** Parse untrusted file content. Returns the reason on failure instead of throwing. */
export function parseCacheFile(text: string): { ok: true; file: CacheFile } | { ok: false; reason: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, reason: 'invalid JSON' };
  }
  const version = (raw as { schema?: unknown } | null)?.schema;
  if (version !== CACHE_SCHEMA_VERSION) return { ok: false, reason: `unknown schema version ${JSON.stringify(version ?? null)}` };
  const parsed = CacheFileSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: `invalid entry: ${parsed.error.issues[0]?.path.join('.') || 'root'} ${parsed.error.issues[0]?.message ?? ''}`.trim() };
  return { ok: true, file: parsed.data as CacheFile };
}
