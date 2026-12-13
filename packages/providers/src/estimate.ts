import type { ChatMessage } from './types.js';

/**
 * Characters per token assumed by `estimateTokens`. Real tokenizers average about 4 characters per
 * token on English text and fewer on JSON, ids and non-Latin text; 3.5 over-counts ordinary prompts
 * by roughly 15%, which is the safety margin a context budget wants.
 */
export const CHARS_PER_TOKEN = 3.5;
/**
 * Tokens counted for one image. A phone screenshot downscaled by the provider costs about
 * 1 100 to 1 600 tokens on current Anthropic, OpenAI and Gemini models; the top of that range is used.
 */
export const IMAGE_TOKENS = 1600;

export interface TokenEstimateOptions {
  /** Default CHARS_PER_TOKEN. */
  charsPerToken?: number;
  /** Default IMAGE_TOKENS. */
  imageTokens?: number;
}

/**
 * A cheap, deterministic estimate of a prompt's input tokens: text length divided by
 * `charsPerToken`, plus a fixed cost per image. It is an estimate, not a count: no tokenizer is
 * loaded, so it can be off either way for unusual text, and callers keep a margin below hard limits.
 */
export function estimateTokens(system: string, messages: readonly ChatMessage[], opts: TokenEstimateOptions = {}): number {
  const charsPerToken = opts.charsPerToken ?? CHARS_PER_TOKEN;
  const imageTokens = opts.imageTokens ?? IMAGE_TOKENS;
  let chars = system.length;
  let images = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') chars += m.content.length;
    else for (const p of m.content) {
      if (p.type === 'text') chars += p.text.length;
      else images++;
    }
  }
  return Math.ceil(chars / charsPerToken) + images * imageTokens;
}
