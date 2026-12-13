/** Roles let each part of the agent use its own model and effort. */
export type Role = 'planner' | 'grounder' | 'verifier' | 'summarizer';

export interface ModelRef {
  /** e.g. `anthropic/claude-sonnet-5-5`, `openai/gpt-5`, `openai-compatible/my-gateway/model`. */
  id: string;
  baseUrl?: string;
  headers?: Record<string, string>;
  reasoningEffort?: 'low' | 'medium' | 'high';
  timeoutMs: number;
}

export interface Usage { inputTokens: number; outputTokens: number; cachedInputTokens: number; costUsd: number }

export interface ModelRouter {
  model(role: Role): ModelRef;
  /** Throws BudgetExceeded once the run or test cost limit is reached. */
  charge(usage: Usage): void;
  total(): Usage;
}
