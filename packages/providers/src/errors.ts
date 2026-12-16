import type { Usage } from './types.js';

/** Machine-readable reason, so callers (agent, runner) can mark a step as error without string matching. */
export type LlmErrorCode =
  | 'timeout'
  | 'aborted'
  | 'provider'
  | 'invalid-output'
  | 'budget'
  | 'config';

export class LlmError extends Error {
  readonly code: LlmErrorCode;
  /**
   * Usage of the requests of the same call that were answered and charged before it failed (a
   * structured call whose repair retry failed, timed out, was aborted or hit the budget; an empty
   * reply asked again; or every attempt of an invalid structured output). Undefined when nothing
   * was charged.
   */
  usage?: Usage;
  constructor(code: LlmErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LlmError';
    this.code = code;
  }
}

/** The call did not finish within its timeout. */
export class LlmTimeoutError extends LlmError {
  readonly timeoutMs: number;
  constructor(timeoutMs: number, what: string) {
    super('timeout', `${what} timed out after ${timeoutMs} ms`);
    this.name = 'LlmTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

/** The caller's AbortSignal fired (test aborted, run cancelled). */
export class LlmAbortedError extends LlmError {
  constructor(reason: unknown) {
    super('aborted', `LLM call aborted${reason instanceof Error ? `: ${reason.message}` : ''}`, { cause: reason });
    this.name = 'AbortError';
  }
}

/** The provider failed (after retries for transient errors, or immediately for permanent ones). */
export class LlmProviderError extends LlmError {
  readonly statusCode?: number;
  readonly attempts: number;
  readonly transient: boolean;
  constructor(message: string, opts: { cause?: unknown; statusCode?: number; attempts: number; transient: boolean; usage?: Usage }) {
    super('provider', message, { cause: opts.cause });
    this.name = 'LlmProviderError';
    this.statusCode = opts.statusCode;
    this.attempts = opts.attempts;
    this.transient = opts.transient;
    if (opts.usage) this.usage = opts.usage;
  }
}

/** The model's structured output failed schema validation, including after the repair retry. */
export class StructuredOutputError extends LlmError {
  /** Validation error text for each attempt. */
  readonly validationErrors: string[];
  /** Raw text of the last attempt. */
  readonly lastText: string;
  // `usage` (on LlmError) holds every attempt: the replies were paid for even though they were invalid.
  constructor(validationErrors: string[], lastText: string, usage?: Usage) {
    super('invalid-output', `Model output failed schema validation after ${validationErrors.length} attempt(s): ${validationErrors.at(-1) ?? ''}`);
    this.name = 'StructuredOutputError';
    this.validationErrors = validationErrors;
    this.lastText = lastText;
    if (usage) this.usage = usage;
  }
}

export type BudgetScope = 'run' | 'test';

/** A cost or token limit was reached. Thrown by the cost meter. */
export class BudgetExceeded extends LlmError {
  readonly scope: BudgetScope;
  readonly limitUsd?: number;
  readonly spentUsd: number;
  constructor(scope: BudgetScope, spentUsd: number, limit: { usd?: number; tokens?: number; spentTokens?: number }) {
    const what = limit.usd !== undefined
      ? `$${spentUsd.toFixed(4)} spent, limit $${limit.usd.toFixed(4)}`
      : `${limit.spentTokens ?? 0} tokens used, limit ${limit.tokens ?? 0}`;
    super('budget', `${scope} budget exceeded: ${what}`);
    this.name = 'BudgetExceeded';
    this.scope = scope;
    this.limitUsd = limit.usd;
    this.spentUsd = spentUsd;
  }
}

export class ConfigError extends LlmError {
  constructor(message: string) {
    super('config', message);
    this.name = 'ConfigError';
  }
}
