/**
 * Per-model request constraints the provider SDKs do not handle for us. A setting a model
 * rejects (HTTP 400) is dropped with a warning instead of being sent.
 *
 * Source: Anthropic model docs (checked 2026-12). Claude Opus and Sonnet 5.5 and 5.6 and the
 * Fable / Mythos 5.x models reject disabled thinking; current Claude models from Opus 4.7 on
 * reject non-default sampling parameters (temperature, top_p, top_k).
 */
export interface ModelQuirks {
  /** `temperature` (and other sampling params) must not be sent. */
  rejectsSampling: boolean;
  /** Thinking cannot be turned off, so `reasoningEffort: none` must not be sent. */
  rejectsDisabledReasoning: boolean;
}

const REJECTS_SAMPLING = /claude-(?:fable|mythos)-5|claude-opus-5|claude-opus-4-[78]|claude-sonnet-5|claude-haiku-5/i;
const REJECTS_DISABLED_REASONING = /claude-(?:fable|mythos)-5|claude-(?:opus|sonnet)-5-[56]/i;

/** Quirks for a model name as the provider sees it (gateway prefixes such as `us.anthropic.` are fine). */
export function modelQuirks(model: string): ModelQuirks {
  return {
    rejectsSampling: REJECTS_SAMPLING.test(model),
    rejectsDisabledReasoning: REJECTS_DISABLED_REASONING.test(model),
  };
}
