/** Roles let each part of the agent use its own model and effort. */
export const ROLES = ['planner', 'grounder', 'verifier', 'summarizer'] as const;
export type Role = (typeof ROLES)[number];

/** Portable reasoning effort. Mapped by each provider; ignored (with a warning) where unsupported. */
export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

/** Built-in provider kinds. A named endpoint in config maps to one of these. */
export const PROVIDER_KINDS = [
  'anthropic',
  'openai',
  'openai-compatible',
  'google',
  'google-vertex',
  'amazon-bedrock',
  'ollama',
] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

/** A fully resolved model for one role. */
export interface ModelRef {
  /** `provider/model`, e.g. `anthropic/claude-sonnet-5-5`, `openai/gpt-5`, `openrouter/anthropic/claude-sonnet-5-5`. */
  id: string;
  /** Provider (or named endpoint) part of the id. */
  provider: string;
  /** Provider kind used to build the client (a named endpoint resolves to its `type`). */
  kind: ProviderKind;
  /** Model part of the id, as the provider expects it. */
  model: string;
  baseUrl?: string;
  /**
   * Whether the built-in key env vars (`OPENAI_API_KEY`, ...) and ambient credentials may be
   * sent for this model. `resolveRoleModel` sets it to false when an untrusted (workspace)
   * config points a built-in provider at a base URL that is not the vendor's own.
   * Treated as false when absent.
   */
  ambientCredentials?: boolean;
  headers?: Record<string, string>;
  reasoningEffort?: ReasoningEffort;
  timeoutMs: number;
  maxOutputTokens?: number;
  temperature?: number;
}

/** Token usage of one call, or a total, with its dollar cost. */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Input tokens served from the provider's prompt cache. */
  cachedInputTokens: number;
  /** Input tokens written to the provider's prompt cache (billed at a premium on some providers). */
  cacheWriteTokens?: number;
  costUsd: number;
}

export interface ModelRouter {
  model(role: Role): ModelRef;
  /** Throws BudgetExceeded once the run or test cost limit is reached. */
  charge(usage: Usage): void;
  total(): Usage;
}

/** One part of a user message. Images are base64 strings, bytes or URLs. */
export type MessagePart =
  | { type: 'text'; text: string }
  | { type: 'image'; image: string | Uint8Array | URL; mediaType?: string };

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string | MessagePart[];
  /**
   * Mark this message as the end of a stable prefix that the provider may cache
   * (Anthropic cache control, Bedrock cache points). Ignored where unsupported;
   * OpenAI and Gemini cache automatically.
   */
  cache?: boolean;
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
}

export function addUsage(a: Usage, b: Usage): Usage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cachedInputTokens: a.cachedInputTokens + b.cachedInputTokens,
    cacheWriteTokens: (a.cacheWriteTokens ?? 0) + (b.cacheWriteTokens ?? 0),
    costUsd: a.costUsd + b.costUsd,
  };
}
