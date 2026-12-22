import type { ModelPrice } from './config.js';
import type { Usage } from './types.js';

/**
 * Built-in list prices, USD per 1M tokens, keyed by model name (without the provider prefix).
 * Prices change: override any entry under `models.pricing` in apollo.config.yaml.
 * Anthropic prices checked 2026-12; OpenAI and Google entries are best-known list prices — verify for billing.
 * cacheWrite defaults to input * 1.25 for Anthropic-style caching, else input.
 */
export const DEFAULT_PRICING: Readonly<Record<string, ModelPrice>> = {
  // Anthropic (also served through Vertex and Bedrock; partner pricing may differ, override if so).
  'claude-fable-5-2': { input: 8, output: 40, cachedInput: 0.2, cacheWrite: 10 },
  'claude-fable-5-1': { input: 10, output: 50, cachedInput: 1, cacheWrite: 12.5 },
  'claude-fable-5': { input: 10, output: 50, cachedInput: 1, cacheWrite: 12.5 },
  'claude-opus-5-6': { input: 4, output: 20, cachedInput: 0.2, cacheWrite: 5 },
  'claude-opus-5-5': { input: 4, output: 20, cachedInput: 0.2, cacheWrite: 5 },
  'claude-opus-5': { input: 5, output: 25, cachedInput: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-8': { input: 5, output: 25, cachedInput: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-7': { input: 5, output: 25, cachedInput: 0.5, cacheWrite: 6.25 },
  'claude-opus-4-6': { input: 5, output: 25, cachedInput: 0.5, cacheWrite: 6.25 },
  'claude-sonnet-5-6': { input: 2, output: 10, cachedInput: 0.1, cacheWrite: 2.5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cachedInput: 0.1, cacheWrite: 2.5 },
  'claude-sonnet-5': { input: 2, output: 10, cachedInput: 0.2, cacheWrite: 2.5 },
  'claude-sonnet-4-6': { input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75 },
  // Two rate cards split at a 100K-token prompt; cache reads 0.1x input, 5-min cache writes 1.25x
  // (verified against the Claude API model reference, 2026-12).
  'claude-haiku-5-5': {
    input: 0.1, output: 0.5, cachedInput: 0.01, cacheWrite: 0.125,
    longContext: { aboveInputTokens: 100_000, input: 0.5, output: 2.5, cachedInput: 0.05, cacheWrite: 0.625 },
  },
  'claude-haiku-4-5': { input: 1, output: 5, cachedInput: 0.1, cacheWrite: 1.25 },
  // OpenAI
  'gpt-5': { input: 1.25, output: 10, cachedInput: 0.125 },
  'gpt-5-mini': { input: 0.25, output: 2, cachedInput: 0.025 },
  'gpt-5-nano': { input: 0.05, output: 0.4, cachedInput: 0.005 },
  'gpt-4.1': { input: 2, output: 8, cachedInput: 0.5 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cachedInput: 0.1 },
  'gpt-4o': { input: 2.5, output: 10, cachedInput: 1.25 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cachedInput: 0.075 },
  // Google
  // Prompts above 200K tokens bill at the higher card. Unverified best-known list prices.
  'gemini-2.5-pro': {
    input: 1.25, output: 10, cachedInput: 0.31,
    longContext: { aboveInputTokens: 200_000, input: 2.5, output: 15, cachedInput: 0.625 },
  },
  'gemini-2.5-flash': { input: 0.3, output: 2.5, cachedInput: 0.075 },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4, cachedInput: 0.025 },
};

/** Providers that run on your own hardware cost nothing per token. */
const FREE_PROVIDER_KINDS = new Set(['ollama']);

export interface PriceLookup {
  price?: ModelPrice;
  /** Where the price came from; `unknown` means cost is reported as 0 and flagged. */
  source: 'override' | 'builtin' | 'free' | 'unknown';
}

/** Strip vendor prefixes and version suffixes that gateways add (`anthropic.claude-…`, `…@20250101`, `…-v1:0`). */
function candidates(model: string): string[] {
  const last = model.split('/').at(-1) ?? model;
  const out = [model, last];
  const noVendor = last.replace(/^(?:global\.|us\.|eu\.|apac\.)?(?:anthropic|openai|google)\./, '');
  out.push(noVendor);
  out.push(noVendor.replace(/@.*$/, '').replace(/-v\d+(?::\d+)?$/, '').replace(/-\d{8}$/, ''));
  return [...new Set(out)];
}

export function lookupPrice(id: string, kind: string, overrides: Record<string, ModelPrice> = {}): PriceLookup {
  if (overrides[id]) return { price: overrides[id], source: 'override' };
  const slash = id.indexOf('/');
  const model = slash >= 0 ? id.slice(slash + 1) : id;
  for (const c of candidates(model)) {
    if (overrides[c]) return { price: overrides[c], source: 'override' };
  }
  if (FREE_PROVIDER_KINDS.has(kind)) return { price: { input: 0, output: 0, cachedInput: 0 }, source: 'free' };
  for (const c of candidates(model)) {
    const p = DEFAULT_PRICING[c];
    if (p) return { price: p, source: 'builtin' };
  }
  return { source: 'unknown' };
}

export interface TokenCounts {
  /** Total input tokens, including cached reads and cache writes. */
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheWriteTokens: number;
}

/** Dollar cost of one call. Cached reads and cache writes are billed at their own rates. */
export function costOf(tokens: TokenCounts, modelPrice: ModelPrice | undefined): number {
  if (!modelPrice) return 0;
  const long = modelPrice.longContext;
  const price = long && tokens.inputTokens > long.aboveInputTokens ? long : modelPrice;
  const cached = Math.min(tokens.cachedInputTokens, tokens.inputTokens);
  const writes = Math.min(tokens.cacheWriteTokens, tokens.inputTokens - cached);
  const plain = tokens.inputTokens - cached - writes;
  const usd =
    plain * price.input +
    cached * (price.cachedInput ?? price.input) +
    writes * (price.cacheWrite ?? price.input) +
    tokens.outputTokens * price.output;
  return usd / 1_000_000;
}

export function toUsage(tokens: TokenCounts, price: ModelPrice | undefined): Usage {
  return { ...tokens, costUsd: costOf(tokens, price) };
}
