import type { LanguageModel } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createVertex } from '@ai-sdk/google-vertex';
import { createVertexAnthropic } from '@ai-sdk/google-vertex/anthropic';
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { ConfigError } from './errors.js';
import { shownBaseUrl, type Env, type ProviderSettings } from './config.js';
import type { ModelRef, ProviderKind } from './types.js';

/**
 * This file is the only place in apollo-run that knows vendor SDKs.
 * Everything else talks to `LlmClient` with a role.
 */

/** How a provider wants a cache breakpoint expressed on a message. */
export type CacheStyle = 'anthropic' | 'bedrock' | 'none';

export interface ProviderCapabilities {
  /** Provider enforces a JSON schema natively. When false we also put the schema in the instructions. */
  structuredOutputs: boolean;
  /**
   * Without native structured output: ask for the reply as the input of a single tool (Anthropic), so it
   * arrives as parsed JSON rather than text the model may wrap in prose or tool-call markup.
   */
  jsonTool?: boolean;
  cacheStyle: CacheStyle;
}

export interface ResolvedModel {
  model: LanguageModel;
  capabilities: ProviderCapabilities;
}

/** Builds a language model for a resolved ref. Inject a fake in tests. */
export type ModelFactory = (ref: ModelRef, settings: ProviderSettings, env: Env, warn?: AdapterWarn) => ResolvedModel;

/**
 * Read the API key for a provider. `apiKeyEnv` always wins. The built-in env var names
 * (`fallbacks`) are used only for the built-in provider itself (`openai/...`), never for a
 * named endpoint (`my-gateway/...`), so a key is only sent to the host it belongs to.
 */
function apiKey(ref: ModelRef, settings: ProviderSettings, env: Env, ...fallbacks: string[]): string | undefined {
  const builtIn = usesBuiltInKeys(ref);
  const names = settings.apiKeyEnv ? [settings.apiKeyEnv] : builtIn ? fallbacks : [];
  for (const n of names) {
    const v = env[n];
    if (v) return v;
  }
  return undefined;
}

/**
 * Built-in key env vars are read only for the built-in provider itself, and only when its base
 * URL is trusted (the vendor's own, or set via env / trusted config): `ref.ambientCredentials`.
 */
function usesBuiltInKeys(ref: ModelRef): boolean {
  return ref.provider === ref.kind && ref.ambientCredentials === true;
}

function requireKey(ref: ModelRef, settings: ProviderSettings, env: Env, ...names: string[]): string {
  const key = apiKey(ref, settings, env, ...names);
  if (!key) {
    const hint = settings.apiKeyEnv ?? (usesBuiltInKeys(ref) ? names.join(' or ') : `models.providers.${ref.provider}.apiKeyEnv`);
    throw new ConfigError(`${ref.provider}: missing API key; set ${hint}`);
  }
  return key;
}

/** Called once per model when a setting is ignored (e.g. GOOGLE_VERTEX_API_KEY). */
export type AdapterWarn = (message: string) => void;

const defaultWarn: AdapterWarn = (m) => process.emitWarning(m, 'ApolloProviderWarning');

export function capabilitiesFor(kind: ProviderKind, ref: ModelRef, settings: ProviderSettings): ProviderCapabilities {
  const cacheOn = settings.promptCache !== false;
  const isClaude = /claude|anthropic/i.test(ref.model);
  let cacheStyle: CacheStyle = 'none';
  if (cacheOn && kind === 'anthropic') cacheStyle = 'anthropic';
  if (cacheOn && kind === 'google-vertex' && isClaude) cacheStyle = 'anthropic';
  if (cacheOn && kind === 'amazon-bedrock') cacheStyle = 'bedrock';
  // Anthropic compiles the JSON schema into a grammar and rejects the agent's planner schema with
  // HTTP 400 "The compiled grammar is too large": put the schema in the prompt there by default.
  const nativeDefault = kind !== 'openai-compatible' && kind !== 'ollama' && kind !== 'anthropic';
  const structuredOutputs = settings.structuredOutputs ?? nativeDefault;
  // Measured on the planner (Sonnet, schema in the prompt): 26% to 41% of first replies were tool-call
  // markup or prose instead of JSON, each costing a repair call. A tool's input comes back as JSON.
  const jsonTool = kind === 'anthropic' && !structuredOutputs && settings.jsonTool !== false;
  return { structuredOutputs, ...(jsonTool ? { jsonTool } : {}), cacheStyle };
}

/** Default factory: real vendor clients from the AI SDK. */
export const defaultModelFactory: ModelFactory = (ref, settings, env, warn = defaultWarn) => {
  const capabilities = capabilitiesFor(ref.kind, ref, settings);
  const headers = ref.headers;
  const baseURL = ref.baseUrl;
  if (baseURL && ref.ambientCredentials !== true && (ref.kind === 'google-vertex' || ref.kind === 'amazon-bedrock')) {
    // These authenticate with ambient credentials (ADC, AWS keys) that must not reach an untrusted endpoint.
    throw new ConfigError(`${ref.provider}: refusing to send ${ref.kind} credentials to an untrusted baseUrl (${shownBaseUrl(baseURL)})`);
  }
  let model: LanguageModel;
  switch (ref.kind) {
    case 'anthropic':
      model = createAnthropic({ apiKey: requireKey(ref, settings, env, 'ANTHROPIC_API_KEY'), baseURL, headers })(ref.model);
      break;
    case 'openai': {
      const p = createOpenAI({ apiKey: requireKey(ref, settings, env, 'OPENAI_API_KEY'), baseURL, headers });
      const api = settings.api ?? (baseURL ? 'chat' : 'responses');
      model = api === 'chat' ? p.chat(ref.model) : p.responses(ref.model);
      break;
    }
    case 'openai-compatible':
    case 'ollama': {
      if (!baseURL) throw new ConfigError(`${ref.provider}: baseUrl is required`);
      // Local servers (Ollama, vLLM) need no key; a key is sent only when one is configured.
      // Never OPENAI_API_KEY: that key belongs to api.openai.com (or the proxy in OPENAI_BASE_URL
      // used by `openai/...`), not to whatever gateway this base URL points at.
      const key = ref.kind === 'ollama'
        ? apiKey(ref, settings, env, 'OLLAMA_API_KEY')
        : apiKey(ref, settings, env, 'OPENAI_COMPATIBLE_API_KEY');
      model = createOpenAICompatible({
        name: ref.provider,
        baseURL,
        ...(key ? { apiKey: key } : {}),
        headers,
        includeUsage: true,
        supportsStructuredOutputs: capabilities.structuredOutputs,
      })(ref.model);
      break;
    }
    case 'google':
      model = createGoogleGenerativeAI({
        apiKey: requireKey(ref, settings, env, 'GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY'),
        baseURL,
        headers,
      })(ref.model);
      break;
    case 'google-vertex': {
      // Application Default Credentials via google-auth-library (gcloud auth application-default login,
      // GOOGLE_APPLICATION_CREDENTIALS, or the metadata server). Never an API key.
      const project = settings.project ?? env.GOOGLE_VERTEX_PROJECT ?? env.GOOGLE_CLOUD_PROJECT;
      const location = settings.location ?? env.GOOGLE_VERTEX_LOCATION ?? env.GOOGLE_CLOUD_LOCATION ?? 'global';
      if (!project) throw new ConfigError('google-vertex: set models.providers.google-vertex.project or GOOGLE_VERTEX_PROJECT');
      if (env.GOOGLE_VERTEX_API_KEY) {
        warn('google-vertex: GOOGLE_VERTEX_API_KEY is ignored; apollo-run uses Application Default Credentials for Vertex AI (express-mode API keys are not supported).');
      }
      const keyFilename = env.GOOGLE_APPLICATION_CREDENTIALS;
      const googleAuthOptions = keyFilename ? { keyFilename } : {};
      const common = { project, location, baseURL, headers, googleAuthOptions };
      // apiKey: '' stops the SDK from reading GOOGLE_VERTEX_API_KEY from process.env and switching to express mode.
      model = /claude/i.test(ref.model) ? createVertexAnthropic(common)(ref.model) : createVertex({ ...common, apiKey: '' })(ref.model);
      break;
    }
    case 'amazon-bedrock': {
      const region = settings.region ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
      if (!region) throw new ConfigError('amazon-bedrock: set models.providers.amazon-bedrock.region or AWS_REGION');
      // Credentials: AWS_BEARER_TOKEN_BEDROCK or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY[/AWS_SESSION_TOKEN],
      // read from the injected env (not process.env) and passed explicitly.
      const bearer = apiKey(ref, settings, env, 'AWS_BEARER_TOKEN_BEDROCK');
      const accessKeyId = env.AWS_ACCESS_KEY_ID;
      const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;
      const sessionToken = env.AWS_SESSION_TOKEN;
      const endpoint = baseURL ?? (env.AWS_ENDPOINT_URL_BEDROCK_RUNTIME || env.AWS_ENDPOINT_URL || undefined);
      model = createAmazonBedrock({
        region,
        ...(endpoint ? { baseURL: endpoint } : {}),
        headers,
        // '' (not undefined) so the SDK does not read AWS_BEARER_TOKEN_BEDROCK from process.env.
        apiKey: bearer ?? '',
        credentialProvider: async () => {
          if (!accessKeyId || !secretAccessKey) {
            throw new Error('set AWS_BEARER_TOKEN_BEDROCK, or AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY');
          }
          return { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
        },
      })(ref.model);
      break;
    }
    default: {
      const never: never = ref.kind;
      throw new ConfigError(`Unsupported provider kind ${String(never)}`);
    }
  }
  return { model, capabilities };
};
