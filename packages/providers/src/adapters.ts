import type { LanguageModel } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createVertex } from '@ai-sdk/google-vertex';
import { createVertexAnthropic } from '@ai-sdk/google-vertex/anthropic';
import { createAmazonBedrock } from '@ai-sdk/amazon-bedrock';
import { ConfigError } from './errors.js';
import type { Env, ProviderSettings } from './config.js';
import type { ModelRef, ProviderKind } from './types.js';

/**
 * This file is the only place in appolo-run that knows vendor SDKs.
 * Everything else talks to `LlmClient` with a role.
 */

/** How a provider wants a cache breakpoint expressed on a message. */
export type CacheStyle = 'anthropic' | 'bedrock' | 'none';

export interface ProviderCapabilities {
  /** Provider enforces a JSON schema natively. When false we also put the schema in the instructions. */
  structuredOutputs: boolean;
  cacheStyle: CacheStyle;
}

export interface ResolvedModel {
  model: LanguageModel;
  capabilities: ProviderCapabilities;
}

/** Builds a language model for a resolved ref. Inject a fake in tests. */
export type ModelFactory = (ref: ModelRef, settings: ProviderSettings, env: Env) => ResolvedModel;

function apiKey(settings: ProviderSettings, env: Env, ...fallbacks: string[]): string | undefined {
  const names = settings.apiKeyEnv ? [settings.apiKeyEnv] : fallbacks;
  for (const n of names) {
    const v = env[n];
    if (v) return v;
  }
  return undefined;
}

function requireKey(kind: string, settings: ProviderSettings, env: Env, ...names: string[]): string {
  const key = apiKey(settings, env, ...names);
  if (!key) throw new ConfigError(`${kind}: missing API key; set ${settings.apiKeyEnv ?? names.join(' or ')}`);
  return key;
}

export function capabilitiesFor(kind: ProviderKind, ref: ModelRef, settings: ProviderSettings): ProviderCapabilities {
  const cacheOn = settings.promptCache !== false;
  const isClaude = /claude|anthropic/i.test(ref.model);
  let cacheStyle: CacheStyle = 'none';
  if (cacheOn && kind === 'anthropic') cacheStyle = 'anthropic';
  if (cacheOn && kind === 'google-vertex' && isClaude) cacheStyle = 'anthropic';
  if (cacheOn && kind === 'amazon-bedrock') cacheStyle = 'bedrock';
  const nativeDefault = kind !== 'openai-compatible' && kind !== 'ollama';
  return { structuredOutputs: settings.structuredOutputs ?? nativeDefault, cacheStyle };
}

/** Default factory: real vendor clients from the AI SDK. */
export const defaultModelFactory: ModelFactory = (ref, settings, env) => {
  const capabilities = capabilitiesFor(ref.kind, ref, settings);
  const headers = ref.headers;
  const baseURL = ref.baseUrl;
  let model: LanguageModel;
  switch (ref.kind) {
    case 'anthropic':
      model = createAnthropic({ apiKey: requireKey('anthropic', settings, env, 'ANTHROPIC_API_KEY'), baseURL, headers })(ref.model);
      break;
    case 'openai': {
      const p = createOpenAI({ apiKey: requireKey('openai', settings, env, 'OPENAI_API_KEY'), baseURL, headers });
      const api = settings.api ?? (baseURL ? 'chat' : 'responses');
      model = api === 'chat' ? p.chat(ref.model) : p.responses(ref.model);
      break;
    }
    case 'openai-compatible':
    case 'ollama': {
      if (!baseURL) throw new ConfigError(`${ref.provider}: baseUrl is required`);
      // Local servers (Ollama, vLLM) need no key; a key is sent only when one is configured.
      const key = ref.kind === 'ollama'
        ? apiKey(settings, env, 'OLLAMA_API_KEY')
        : apiKey(settings, env, 'OPENAI_COMPATIBLE_API_KEY', 'OPENAI_API_KEY');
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
        apiKey: requireKey('google', settings, env, 'GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY'),
        baseURL,
        headers,
      })(ref.model);
      break;
    case 'google-vertex': {
      // Application Default Credentials via google-auth-library (gcloud auth application-default login,
      // GOOGLE_APPLICATION_CREDENTIALS, or the metadata server). Never an API key (artemis #227/#228).
      const project = settings.project ?? env.GOOGLE_VERTEX_PROJECT ?? env.GOOGLE_CLOUD_PROJECT;
      const location = settings.location ?? env.GOOGLE_VERTEX_LOCATION ?? env.GOOGLE_CLOUD_LOCATION ?? 'global';
      if (!project) throw new ConfigError('google-vertex: set models.providers.google-vertex.project or GOOGLE_VERTEX_PROJECT');
      const common = { project, location, baseURL, headers, googleAuthOptions: {} };
      model = /claude/i.test(ref.model) ? createVertexAnthropic(common)(ref.model) : createVertex(common)(ref.model);
      break;
    }
    case 'amazon-bedrock': {
      const region = settings.region ?? env.AWS_REGION ?? env.AWS_DEFAULT_REGION;
      if (!region) throw new ConfigError('amazon-bedrock: set models.providers.amazon-bedrock.region or AWS_REGION');
      // Credentials: AWS_BEARER_TOKEN_BEDROCK or AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY[/AWS_SESSION_TOKEN].
      model = createAmazonBedrock({ region, baseURL, headers })(ref.model);
      break;
    }
    default: {
      const never: never = ref.kind;
      throw new ConfigError(`Unsupported provider kind ${String(never)}`);
    }
  }
  return { model, capabilities };
};
