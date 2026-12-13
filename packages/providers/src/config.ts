import { z } from 'zod';
import { ConfigError } from './errors.js';
import {
  PROVIDER_KINDS,
  REASONING_EFFORTS,
  ROLES,
  type ModelRef,
  type ProviderKind,
  type Role,
} from './types.js';

const headers = z.record(z.string(), z.string());

/** Model id: `provider/model`. The model part may itself contain slashes (OpenRouter, Bedrock ARNs). */
export const ModelId = z.string().regex(/^[A-Za-z0-9._-]+\/.+$/, 'model id must look like provider/model');

export const RoleConfig = z.object({
  model: ModelId.optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
  timeoutMs: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
}).strict();
export type RoleConfig = z.infer<typeof RoleConfig>;

/** Settings for a built-in provider, or for a named endpoint when `type` is set. */
export const ProviderSettings = z.object({
  /** Only for named endpoints (e.g. `openrouter`, `azure`, `my-vllm`): which client to use. */
  type: z.enum(PROVIDER_KINDS).optional(),
  baseUrl: z.string().url().optional(),
  headers: headers.optional(),
  /** Name of the env var that holds the API key. The key itself never goes in the config file. */
  apiKeyEnv: z.string().regex(/^[A-Z_][A-Z0-9_]*$/).optional(),
  /** OpenAI only: which API to call. Defaults to `responses`, or `chat` when a custom baseUrl is set. */
  api: z.enum(['responses', 'chat']).optional(),
  /** Vertex: GCP project and location. Auth is Application Default Credentials, never an API key. */
  project: z.string().optional(),
  location: z.string().optional(),
  /** Bedrock: AWS region. Credentials come from the standard AWS env vars. */
  region: z.string().optional(),
  /** Mark stable prompt prefixes for caching where the provider supports it. Default true. */
  promptCache: z.boolean().optional(),
  /** Whether the endpoint supports JSON-schema constrained output. Defaults per provider. */
  structuredOutputs: z.boolean().optional(),
}).strict();
export type ProviderSettings = z.infer<typeof ProviderSettings>;

/** USD per 1M tokens. */
export const ModelPrice = z.object({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cachedInput: z.number().nonnegative().optional(),
  cacheWrite: z.number().nonnegative().optional(),
}).strict();
export type ModelPrice = z.infer<typeof ModelPrice>;

export const RetryConfig = z.object({
  /** Total attempts for transient errors (429, 5xx, network), including the first. */
  maxAttempts: z.number().int().min(1).max(10).default(3),
  baseDelayMs: z.number().int().nonnegative().default(500),
  maxDelayMs: z.number().int().nonnegative().default(10_000),
}).strict();
export type RetryConfig = z.infer<typeof RetryConfig>;

/**
 * The `models:` section of `appolo.config.yaml`.
 *
 * ```yaml
 * models:
 *   default: anthropic/claude-sonnet-5-5
 *   roles:
 *     grounder: { model: google/gemini-2.5-flash, reasoningEffort: low, timeoutMs: 30000 }
 *   providers:
 *     openrouter: { type: openai-compatible, baseUrl: https://openrouter.ai/api/v1, apiKeyEnv: OPENROUTER_API_KEY }
 * ```
 */
export const ProvidersConfig = z.object({
  /** Fallback model for any role without its own. */
  default: ModelId.optional(),
  /** Default per-call timeout, including retries. */
  timeoutMs: z.number().int().positive().default(60_000),
  roles: z.object(Object.fromEntries(ROLES.map((r) => [r, RoleConfig.optional()])) as Record<Role, z.ZodOptional<typeof RoleConfig>>).strict().default({}),
  providers: z.record(z.string().regex(/^[A-Za-z0-9._-]+$/), ProviderSettings).default({}),
  /** Price overrides keyed by full model id (`provider/model`). */
  pricing: z.record(z.string(), ModelPrice).default({}),
  retry: RetryConfig.default({ maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 10_000 }),
}).strict();
export type ProvidersConfigInput = z.input<typeof ProvidersConfig>;
export type ProvidersConfig = z.output<typeof ProvidersConfig>;

export type Env = Record<string, string | undefined>;

/** Parse the `models:` section, then apply env overrides (`APPOLO_MODEL`, `APPOLO_MODEL_<ROLE>`, `APPOLO_LLM_TIMEOUT_MS`). */
export function loadProvidersConfig(raw: unknown, env: Env = process.env): ProvidersConfig {
  const parsed = ProvidersConfig.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new ConfigError(`Invalid models config: ${z.prettifyError(parsed.error)}`);
  }
  const cfg = parsed.data;
  if (env.APPOLO_MODEL) cfg.default = checkId(env.APPOLO_MODEL, 'APPOLO_MODEL');
  if (env.APPOLO_LLM_TIMEOUT_MS) {
    const n = Number(env.APPOLO_LLM_TIMEOUT_MS);
    if (!Number.isInteger(n) || n <= 0) throw new ConfigError('APPOLO_LLM_TIMEOUT_MS must be a positive integer');
    cfg.timeoutMs = n;
  }
  for (const role of ROLES) {
    const v = env[`APPOLO_MODEL_${role.toUpperCase()}`];
    if (v) cfg.roles[role] = { ...cfg.roles[role], model: checkId(v, `APPOLO_MODEL_${role.toUpperCase()}`) };
  }
  return cfg;
}

function checkId(id: string, label: string): string {
  if (!ModelId.safeParse(id).success) throw new ConfigError(`${label} must look like provider/model, got "${id}"`);
  return id;
}

/** Split `provider/model` at the first slash. */
export function parseModelId(id: string): { provider: string; model: string } {
  const i = id.indexOf('/');
  if (i <= 0 || i === id.length - 1) throw new ConfigError(`Model id must look like provider/model, got "${id}"`);
  return { provider: id.slice(0, i), model: id.slice(i + 1) };
}

const DEFAULT_BASE_URLS: Partial<Record<ProviderKind, string>> = {
  ollama: 'http://localhost:11434/v1',
};

/** Resolve which provider kind and settings a provider name maps to. */
export function resolveProvider(name: string, cfg: ProvidersConfig, env: Env): { kind: ProviderKind; settings: ProviderSettings } {
  const settings = cfg.providers[name] ?? {};
  const builtIn = (PROVIDER_KINDS as readonly string[]).includes(name) ? (name as ProviderKind) : undefined;
  const kind = settings.type ?? builtIn;
  if (!kind) {
    throw new ConfigError(`Unknown provider "${name}". Use one of ${PROVIDER_KINDS.join(', ')} or declare it under models.providers.${name} with a type.`);
  }
  if (settings.type && builtIn && settings.type !== builtIn) {
    throw new ConfigError(`models.providers.${name}.type cannot change a built-in provider`);
  }
  const baseUrl = settings.baseUrl ?? envBaseUrl(kind, name, env) ?? DEFAULT_BASE_URLS[kind];
  if (kind === 'openai-compatible' && !baseUrl) {
    throw new ConfigError(`Provider "${name}" is OpenAI-compatible and needs a baseUrl (config or OPENAI_BASE_URL).`);
  }
  return { kind, settings: { ...settings, ...(baseUrl ? { baseUrl } : {}) } };
}

function envBaseUrl(kind: ProviderKind, name: string, env: Env): string | undefined {
  // Named endpoints only take their base URL from config.
  if (name !== kind) return undefined;
  switch (kind) {
    case 'openai':
    case 'openai-compatible':
      return env.OPENAI_BASE_URL || undefined;
    case 'anthropic':
      return env.ANTHROPIC_BASE_URL || undefined;
    case 'ollama':
      return env.OLLAMA_BASE_URL || undefined;
    default:
      return undefined;
  }
}

/** Resolve the model for a role: role config, then the default model. */
export function resolveRoleModel(role: Role, cfg: ProvidersConfig, env: Env = process.env): ModelRef {
  const rc = cfg.roles[role] ?? {};
  const id = rc.model ?? cfg.default;
  if (!id) throw new ConfigError(`No model for role "${role}": set models.roles.${role}.model or models.default (or APPOLO_MODEL).`);
  const { provider, model } = parseModelId(id);
  const { kind, settings } = resolveProvider(provider, cfg, env);
  return {
    id,
    provider,
    kind,
    model,
    ...(settings.baseUrl ? { baseUrl: settings.baseUrl } : {}),
    ...(settings.headers ? { headers: settings.headers } : {}),
    ...(rc.reasoningEffort ? { reasoningEffort: rc.reasoningEffort } : {}),
    timeoutMs: rc.timeoutMs ?? cfg.timeoutMs,
    ...(rc.maxOutputTokens ? { maxOutputTokens: rc.maxOutputTokens } : {}),
    ...(rc.temperature !== undefined ? { temperature: rc.temperature } : {}),
  };
}
