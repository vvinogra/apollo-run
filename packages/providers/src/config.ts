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

/** Longest timeout or retry delay accepted (30 min). Node timers overflow above 2^31-1 ms and fire at once. */
export const MAX_TIMEOUT_MS = 30 * 60 * 1000;
const timeoutMs = z.number().int().positive().max(MAX_TIMEOUT_MS, `must be at most ${MAX_TIMEOUT_MS} ms (30 min)`);
const delayMs = z.number().int().nonnegative().max(MAX_TIMEOUT_MS, `must be at most ${MAX_TIMEOUT_MS} ms (30 min)`);

/** Header names that carry credentials: their values must come from the environment (`headersEnv`), never the file. */
export const SECRET_HEADER_NAMES: ReadonlySet<string> = new Set(['authorization', 'proxy-authorization', 'api-key', 'x-api-key']);

const headers = z.record(z.string(), z.string()).superRefine((h, ctx) => {
  for (const name of Object.keys(h)) {
    if (SECRET_HEADER_NAMES.has(name.toLowerCase())) {
      ctx.addIssue({ code: 'custom', path: [name], message: `header "${name}" carries a credential; name the env var that holds it under headers_env instead` });
    }
  }
});
const envVarName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/, 'must be an env var name like MY_TOKEN');

/** Model id: `provider/model`. The model part may itself contain slashes (OpenRouter, Bedrock ARNs). */
export const ModelId = z.string().regex(/^[A-Za-z0-9._-]+\/.+$/, 'model id must look like provider/model');

export const RoleConfig = z.object({
  model: ModelId.optional(),
  reasoningEffort: z.enum(REASONING_EFFORTS).optional(),
  timeoutMs: timeoutMs.optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  temperature: z.number().min(0).max(2).optional(),
}).strict();
export type RoleConfig = z.infer<typeof RoleConfig>;

/** Settings for a built-in provider, or for a named endpoint when `type` is set. */
export const ProviderSettings = z.object({
  /** Only for named endpoints (e.g. `openrouter`, `azure`, `my-vllm`): which client to use. */
  type: z.enum(PROVIDER_KINDS).optional(),
  baseUrl: z.string().url().optional(),
  /** Extra request headers with literal values. Credential headers (Authorization, api-key, x-api-key) are rejected here. */
  headers: headers.optional(),
  /** Extra request headers whose values are read from env vars: `{ Authorization: GATEWAY_AUTH }`. */
  headersEnv: z.record(z.string(), envVarName).optional(),
  /**
   * Name of the env var that holds the API key. The key itself never goes in the config file.
   * Required for a named endpoint that needs a key: named endpoints never fall back to the
   * built-in provider's key (OPENAI_API_KEY, ANTHROPIC_API_KEY, ...), so a key is never sent
   * to a URL it was not meant for.
   */
  apiKeyEnv: envVarName.optional(),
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
  /**
   * Anthropic without native structured output: ask for a structured reply as the input of one tool
   * (`reply`), which the API returns as parsed JSON, instead of JSON text in the reply. Default true.
   * Plain text replies are still accepted. false: the schema in the prompt only.
   */
  jsonTool: z.boolean().optional(),
}).strict();
export type ProviderSettings = z.infer<typeof ProviderSettings>;

const PriceRates = {
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cachedInput: z.number().nonnegative().optional(),
  cacheWrite: z.number().nonnegative().optional(),
};

/** USD per 1M tokens. */
export const ModelPrice = z.object({
  ...PriceRates,
  /**
   * Rates for long prompts: used for the whole call when its input (including cached tokens)
   * exceeds `aboveInputTokens`, as Claude Haiku 5.5 and Gemini 2.5 Pro bill.
   */
  longContext: z.object({ aboveInputTokens: z.number().int().positive(), ...PriceRates }).strict().optional(),
}).strict();
export type ModelPrice = z.infer<typeof ModelPrice>;

export const RetryConfig = z.object({
  /** Total attempts for transient errors (429, 5xx, network), including the first. */
  maxAttempts: z.number().int().min(1).max(10).default(3),
  baseDelayMs: delayMs.default(500),
  maxDelayMs: delayMs.default(10_000),
}).strict();
export type RetryConfig = z.infer<typeof RetryConfig>;

/** `models.speed` (and APOLLO_SPEED). */
export const SPEEDS = ['default', 'fast'] as const;
export type Speed = (typeof SPEEDS)[number];

/** `models.batch_actions` (and APOLLO_BATCH_ACTIONS): most actions one planner turn may give. */
export const MAX_BATCH_ACTIONS = 4;

/** What `speed: fast` fills in for a role that sets nothing itself (see withSpeed). */
export const SPEED_PRESETS = {
  fast: { reasoningEffort: 'low', anthropicGrounder: 'anthropic/claude-haiku-5-5' },
} as const;

/**
 * The `models:` section of `apollo.config.yaml`.
 *
 * ```yaml
 * models:
 *   default: anthropic/claude-sonnet-5-5
 *   roles:
 *     grounder: { model: google/gemini-2.5-flash, reasoning_effort: low, timeout_ms: 30000 }
 *   providers:
 *     openrouter: { type: openai-compatible, base_url: https://openrouter.ai/api/v1, api_key_env: OPENROUTER_API_KEY }
 * ```
 */
export const ProvidersConfig = z.object({
  /** Fallback model for any role without its own. */
  default: ModelId.optional(),
  /**
   * `fast`: quicker model calls at some cost in accuracy (SPEED_PRESETS): low reasoning effort for
   * every role that sets none, and on Anthropic a small model for the grounder when it names none.
   * Settings a role gives itself always win. Default `default`: the models' own defaults.
   */
  speed: z.enum(SPEEDS).default('default'),
  /**
   * Experimental: most actions the planner may give in one turn (1 to MAX_BATCH_ACTIONS), such as the
   * fields of one form; each later one runs only while its element is still where the planner saw it.
   * Default 1: one action per planner turn.
   */
  batchActions: z.number().int().min(1).max(MAX_BATCH_ACTIONS).default(1),
  /** Default per-call timeout, including retries. */
  timeoutMs: timeoutMs.default(60_000),
  roles: z.object(Object.fromEntries(ROLES.map((r) => [r, RoleConfig.optional()])) as Record<Role, z.ZodOptional<typeof RoleConfig>>).strict().default({}),
  providers: z.record(z.string().regex(/^[A-Za-z0-9._-]+$/), ProviderSettings).default({}),
  /** Price overrides keyed by full model id (`provider/model`). */
  pricing: z.record(z.string(), ModelPrice).default({}),
  retry: RetryConfig.default({ maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 10_000 }),
}).strict();
export type ProvidersConfigInput = z.input<typeof ProvidersConfig>;
export type ProvidersConfig = z.output<typeof ProvidersConfig>;

export type Env = Record<string, string | undefined>;

/**
 * Where a `models:` config came from, which decides which credentials it may reach.
 *
 * The workspace `apollo.config.yaml` arrives through pull requests like test specs do, so by
 * default it is untrusted: it may not name arbitrary env vars as credentials (`apiKeyEnv`,
 * `headersEnv`), and a `baseUrl` it sets turns off the built-in key fallbacks
 * (`OPENAI_API_KEY`, ...) and ambient credentials (Vertex ADC, AWS keys). See SECURITY.md.
 */
export interface ConfigTrustOptions {
  /**
   * The config comes from a trusted source (the user's own `~/.config/apollo/config.yaml`,
   * CLI flags), not the workspace. Everything it names is honoured.
   */
  trusted?: boolean;
  /**
   * Env var names an untrusted config may use in `apiKeyEnv` / `headersEnv`, on top of
   * `APOLLO_TRUSTED_CREDENTIAL_ENVS` (comma-separated) from the environment.
   */
  trustedCredentialEnvs?: readonly string[];
}

/** The trust a loaded config was given. */
export interface ConfigTrust {
  trusted: boolean;
  credentialEnvs: ReadonlySet<string>;
}

const trustOf = new WeakMap<ProvidersConfig, ConfigTrust>();

/** Env var that lists the credential env vars an untrusted (workspace) config may name. */
export const TRUSTED_CREDENTIAL_ENVS_VAR = 'APOLLO_TRUSTED_CREDENTIAL_ENVS';

function buildTrust(env: Env, opts: ConfigTrustOptions): ConfigTrust {
  const names = new Set<string>(opts.trustedCredentialEnvs ?? []);
  for (const n of (env[TRUSTED_CREDENTIAL_ENVS_VAR] ?? '').split(',')) {
    const t = n.trim();
    if (t) names.add(t);
  }
  return { trusted: opts.trusted === true, credentialEnvs: names };
}

/**
 * The trust recorded for a config by `loadProvidersConfig`. A config that was not loaded
 * through it (e.g. `ProvidersConfig.parse`) is untrusted, with the env allowlist only.
 */
export function configTrust(cfg: ProvidersConfig, env: Env = process.env): ConfigTrust {
  return trustOf.get(cfg) ?? buildTrust(env, {});
}

/**
 * Parse the `models:` section, then apply env overrides (`APOLLO_MODEL`, `APOLLO_MODEL_<ROLE>`,
 * `APOLLO_LLM_TIMEOUT_MS`). The config is untrusted unless `trust.trusted` is set; see
 * `ConfigTrustOptions`.
 */
export function loadProvidersConfig(raw: unknown, env: Env = process.env, trust: ConfigTrustOptions = {}): ProvidersConfig {
  const parsed = ProvidersConfig.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new ConfigError(`Invalid models config: ${z.prettifyError(parsed.error)}`);
  }
  const cfg = parsed.data;
  const t = buildTrust(env, trust);
  trustOf.set(cfg, t);
  // Fail early for credential names an untrusted config may not use.
  for (const [name, settings] of Object.entries(cfg.providers)) checkCredentialNames(name, settings, t);
  if (env.APOLLO_MODEL) cfg.default = checkId(env.APOLLO_MODEL, 'APOLLO_MODEL');
  if (env.APOLLO_SPEED) {
    if (!(SPEEDS as readonly string[]).includes(env.APOLLO_SPEED)) throw new ConfigError(`APOLLO_SPEED must be one of ${SPEEDS.join(', ')}, got "${env.APOLLO_SPEED}"`);
    cfg.speed = env.APOLLO_SPEED as Speed;
  }
  if (env.APOLLO_BATCH_ACTIONS) {
    const n = Number(env.APOLLO_BATCH_ACTIONS);
    if (!Number.isInteger(n) || n < 1 || n > MAX_BATCH_ACTIONS) {
      throw new ConfigError(`APOLLO_BATCH_ACTIONS must be a whole number from 1 to ${MAX_BATCH_ACTIONS}, got "${env.APOLLO_BATCH_ACTIONS}"`);
    }
    cfg.batchActions = n;
  }
  if (env.APOLLO_LLM_TIMEOUT_MS) {
    const n = Number(env.APOLLO_LLM_TIMEOUT_MS);
    if (!Number.isInteger(n) || n <= 0 || n > MAX_TIMEOUT_MS) {
      throw new ConfigError(`APOLLO_LLM_TIMEOUT_MS must be a positive integer of at most ${MAX_TIMEOUT_MS} ms (30 min), got "${env.APOLLO_LLM_TIMEOUT_MS}"`);
    }
    cfg.timeoutMs = n;
  }
  for (const role of ROLES) {
    const v = env[`APOLLO_MODEL_${role.toUpperCase()}`];
    if (v) cfg.roles[role] = { ...cfg.roles[role], model: checkId(v, `APOLLO_MODEL_${role.toUpperCase()}`) };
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

/**
 * The vendor's own endpoint for each built-in provider. An untrusted config may spell these
 * out without losing the built-in key fallback, since the key goes where it belongs.
 */
const VENDOR_BASE_URLS: Partial<Record<ProviderKind, readonly string[]>> = {
  openai: ['https://api.openai.com/v1'],
  anthropic: ['https://api.anthropic.com/v1'],
  google: ['https://generativelanguage.googleapis.com/v1beta'],
  ollama: ['http://localhost:11434/v1', 'http://127.0.0.1:11434/v1'],
};

function sameUrl(a: string, b: string): boolean {
  const norm = (u: string): string => {
    try {
      return new URL(u).href.replace(/\/+$/, '');
    } catch {
      return u;
    }
  };
  return norm(a) === norm(b);
}

function checkCredentialNames(provider: string, settings: ProviderSettings, trust: ConfigTrust): void {
  if (trust.trusted) return;
  const refs: Array<[string, string]> = [];
  if (settings.apiKeyEnv) refs.push([`models.providers.${provider}.api_key_env`, settings.apiKeyEnv]);
  for (const [h, v] of Object.entries(settings.headersEnv ?? {})) refs.push([`models.providers.${provider}.headers_env.${h}`, v]);
  for (const [where, varName] of refs) {
    if (!trust.credentialEnvs.has(varName)) {
      throw new ConfigError(
        `${where} names env var ${varName}, but the workspace config is untrusted and may only name credential env vars ` +
        `you allow: set ${TRUSTED_CREDENTIAL_ENVS_VAR}=${varName} (comma-separated), or move this provider to your user config ` +
        '(~/.config/apollo/config.yaml). See SECURITY.md.',
      );
    }
  }
}

/** Resolved provider: kind, settings, and whether ambient credentials may be sent. */
export interface ResolvedProvider {
  kind: ProviderKind;
  settings: ProviderSettings;
  /**
   * Whether built-in key env vars (`OPENAI_API_KEY`, ...) and ambient credentials (Vertex ADC,
   * AWS keys) may be sent. False when an untrusted config moved the provider to a base URL that
   * is not the vendor's own.
   */
  ambientCredentials: boolean;
}

/** Resolve which provider kind and settings a provider name maps to. */
export function resolveProvider(name: string, cfg: ProvidersConfig, env: Env): ResolvedProvider {
  const settings = cfg.providers[name] ?? {};
  const builtIn = (PROVIDER_KINDS as readonly string[]).includes(name) ? (name as ProviderKind) : undefined;
  const kind = settings.type ?? builtIn;
  if (!kind) {
    throw new ConfigError(`Unknown provider "${name}". Use one of ${PROVIDER_KINDS.join(', ')} or declare it under models.providers.${name} with a type.`);
  }
  if (settings.type && builtIn && settings.type !== builtIn) {
    throw new ConfigError(`models.providers.${name}.type cannot change a built-in provider`);
  }
  const trust = configTrust(cfg, env);
  checkCredentialNames(name, settings, trust);
  const baseUrl = settings.baseUrl ?? envBaseUrl(kind, name, env) ?? DEFAULT_BASE_URLS[kind];
  if (kind === 'openai-compatible' && !baseUrl) {
    throw new ConfigError(`Provider "${name}" is OpenAI-compatible and needs a base_url (config or OPENAI_BASE_URL).`);
  }
  const fileUrl = settings.baseUrl;
  const ambientCredentials = trust.trusted || !fileUrl || (VENDOR_BASE_URLS[kind] ?? []).some((u) => sameUrl(u, fileUrl));
  if (!ambientCredentials && (kind === 'google-vertex' || kind === 'amazon-bedrock')) {
    throw new ConfigError(
      `models.providers.${name}.base_url: the workspace config is untrusted and may not send ${kind} credentials to ${shownBaseUrl(fileUrl)}; ` +
      'set the endpoint in your user config (~/.config/apollo/config.yaml) or the environment instead. See SECURITY.md.',
    );
  }
  return { kind, settings: { ...settings, ...(baseUrl ? { baseUrl } : {}) }, ambientCredentials };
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

/**
 * A base URL as a message may show it: scheme, host and path, never the user, password, query or
 * fragment, and `***` for a path segment that reads like a key.
 */
export function shownBaseUrl(url: string): string {
  try {
    const { protocol, host, pathname } = new URL(url);
    const shownPath = pathname.split('/').map((s) => (readsLikeKey(s) ? '***' : s)).join('/');
    return `${protocol}//${host}${pathname === '/' ? '' : shownPath}`;
  } catch {
    return '(not a URL)';
  }
}

/** `text` with `***` for each path segment of `baseUrl` that reads like a key, wherever it is quoted. */
export function withoutPathKeys(text: string, baseUrl: string | undefined): string {
  let path: string;
  try {
    path = new URL(baseUrl ?? '').pathname;
  } catch {
    return text;
  }
  return path.split('/').filter(readsLikeKey).reduce((out, segment) => out.split(segment).join('***'), text);
}

/**
 * Whether a URL path segment reads like a key or token, which some gateways take there: a UUID, a
 * run of 16 or more letters and digits holding both, or 24 or more characters mixing both cases and
 * digits. Version, project, deployment and model names do not.
 */
function readsLikeKey(segment: string): boolean {
  if (/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(segment)) return true;
  if ((segment.match(/[A-Za-z0-9]{16,}/g) ?? []).some((run) => /[0-9]/.test(run) && /[A-Za-z]/.test(run))) return true;
  return segment.length >= 24 && /[a-z]/.test(segment) && /[A-Z]/.test(segment) && /[0-9]/.test(segment);
}

/** Resolve the model for a role: role config, then the default model. */
export function resolveRoleModel(role: Role, cfg: ProvidersConfig, env: Env = process.env): ModelRef {
  const rc = withSpeed(role, cfg.roles[role] ?? {}, cfg);
  const id = rc.model ?? cfg.default;
  if (!id) throw new ConfigError(`No model for role "${role}": set models.roles.${role}.model or models.default (or APOLLO_MODEL).`);
  const { provider, model } = parseModelId(id);
  const { kind, settings, ambientCredentials } = resolveProvider(provider, cfg, env);
  const headers = resolveHeaders(provider, settings, env);
  return {
    id,
    provider,
    kind,
    model,
    ambientCredentials,
    ...(settings.baseUrl ? { baseUrl: settings.baseUrl } : {}),
    ...(headers ? { headers } : {}),
    ...(rc.reasoningEffort ? { reasoningEffort: rc.reasoningEffort } : {}),
    timeoutMs: rc.timeoutMs ?? cfg.timeoutMs,
    ...(rc.maxOutputTokens ? { maxOutputTokens: rc.maxOutputTokens } : {}),
    ...(rc.temperature !== undefined ? { temperature: rc.temperature } : {}),
  };
}

/**
 * A role's settings with the speed preset's defaults filled in where the role sets nothing
 * (SPEED_PRESETS): `fast` gives every role low reasoning effort and, when the default model is an
 * Anthropic one and the grounder names no model, the grounder the small Anthropic model.
 */
function withSpeed(role: Role, rc: RoleConfig, cfg: ProvidersConfig): RoleConfig {
  if (cfg.speed !== 'fast') return rc;
  const preset = SPEED_PRESETS.fast;
  const out: RoleConfig = { ...rc };
  out.reasoningEffort ??= preset.reasoningEffort;
  if (role === 'grounder' && out.model === undefined && cfg.default && parseModelId(cfg.default).provider === 'anthropic') out.model = preset.anthropicGrounder;
  return out;
}

/** Literal headers plus `headersEnv` values read from the environment. A missing env var is a config error. */
function resolveHeaders(provider: string, settings: ProviderSettings, env: Env): Record<string, string> | undefined {
  if (!settings.headers && !settings.headersEnv) return undefined;
  const out: Record<string, string> = { ...settings.headers };
  for (const [name, varName] of Object.entries(settings.headersEnv ?? {})) {
    const v = env[varName];
    if (!v) throw new ConfigError(`models.providers.${provider}.headers_env.${name}: env var ${varName} is not set`);
    out[name] = v;
  }
  return out;
}

/** The keys of a models config file, in their file (snake_case) spelling, per level. */
/** The keys a models config takes at its top level, as a file writes them. */
export const MODELS_FILE_KEYS: readonly string[] = ['default', 'speed', 'batch_actions', 'timeout_ms', 'roles', 'providers', 'pricing', 'retry'];

const FILE_KEYS = {
  top: MODELS_FILE_KEYS,
  role: ['model', 'reasoning_effort', 'timeout_ms', 'max_output_tokens', 'temperature'],
  provider: ['type', 'base_url', 'headers', 'headers_env', 'api_key_env', 'api', 'project', 'location', 'region', 'prompt_cache', 'structured_outputs', 'json_tool'],
  price: ['input', 'output', 'cached_input', 'cache_write', 'long_context'],
  longContext: ['above_input_tokens', 'input', 'output', 'cached_input', 'cache_write'],
  retry: ['max_attempts', 'base_delay_ms', 'max_delay_ms'],
} as const;

const camel = (key: string): string => key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
const snake = (key: string): string => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A models config as written in a YAML file (snake_case keys: `timeout_ms`, `base_url`,
 * `api_key_env`, ...) in the form `loadProvidersConfig` takes. A camelCase key is an error that
 * names its snake_case spelling; an unknown key is left for the schema to reject. Keys the user
 * names (roles, provider names, header names, model ids) are kept as written.
 */
export function modelsConfigFromFile(raw: unknown): unknown {
  const level = (value: unknown, keys: readonly string[], where: string, inner?: (k: string, v: unknown, at: string) => unknown): unknown => {
    if (!isRecord(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const at = where ? `${where}.${k}` : k;
      if (/[A-Z]/.test(k) && keys.includes(snake(k))) throw new ConfigError(`${at}: config keys are snake_case; write ${snake(k)}`);
      out[keys.includes(k) ? camel(k) : k] = inner ? inner(k, v, at) : v;
    }
    return out;
  };
  const each = (value: unknown, where: string, keys: readonly string[], inner?: (k: string, v: unknown, at: string) => unknown): unknown =>
    isRecord(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, level(v, keys, `${where}.${k}`, inner)])) : value;
  return level(raw, FILE_KEYS.top, 'models', (k, v, at) => {
    if (k === 'roles') return each(v, at, FILE_KEYS.role);
    if (k === 'providers') return each(v, at, FILE_KEYS.provider);
    if (k === 'pricing') return each(v, at, FILE_KEYS.price, (pk, pv, pat) => (pk === 'long_context' ? level(pv, FILE_KEYS.longContext, pat) : pv));
    if (k === 'retry') return level(v, FILE_KEYS.retry, at);
    return v;
  });
}

/** An error text from the models config schema with its key names in the file's snake_case spelling. */
export function fileSpelling(text: string): string {
  return text.replace(/\b(timeoutMs|reasoningEffort|maxOutputTokens|baseUrl|headersEnv|apiKeyEnv|promptCache|structuredOutputs|jsonTool|cachedInput|cacheWrite|longContext|aboveInputTokens|maxAttempts|baseDelayMs|maxDelayMs)\b/g, snake);
}
