import { MockLanguageModelV4 } from 'ai/test';
import type { ModelFactory, ProviderCapabilities } from '../adapters.js';
import type { ModelRef } from '../types.js';

export interface FakeReply {
  text: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheRead?: number;
  cacheWrite?: number;
  finish?: 'stop' | 'length';
  /** Provider-selected structured output text, when it differs from the text content. */
  structuredText?: string;
  /** A tool call to return after the text: the tool's name and its input (sent as JSON text). */
  toolCall?: { name: string; input: unknown };
}

export type FakeStep = FakeReply | Error | 'hang' | 'hang-ignoring-signal';

export interface FakeCall {
  modelId: string;
  options: Parameters<MockLanguageModelV4['doGenerate']>[0];
}

function result(r: FakeReply) {
  const input = r.inputTokens ?? 100;
  const output = r.outputTokens ?? 20;
  return {
    content: [
      ...(r.text ? [{ type: 'text' as const, text: r.text }] : []),
      ...(r.toolCall ? [{ type: 'tool-call' as const, toolCallId: 'call-1', toolName: r.toolCall.name, input: JSON.stringify(r.toolCall.input) }] : []),
    ],
    ...(r.structuredText !== undefined ? { structuredOutputText: r.structuredText } : {}),
    finishReason: { unified: r.finish ?? (r.toolCall ? ('tool-calls' as const) : ('stop' as const)), raw: r.finish ?? 'stop' },
    usage: {
      inputTokens: { total: input, noCache: input - (r.cacheRead ?? 0) - (r.cacheWrite ?? 0), cacheRead: r.cacheRead ?? 0, cacheWrite: r.cacheWrite ?? 0 },
      outputTokens: { total: output, text: output, reasoning: 0 },
    },
    warnings: [],
  };
}

/**
 * A model factory whose models answer from a script, per model id.
 * Records every request so tests can inspect prompts, signals and options.
 */
export function fakeFactory(script: Record<string, FakeStep[]>, caps: Partial<ProviderCapabilities> = {}) {
  const calls: FakeCall[] = [];
  const refs: ModelRef[] = [];
  const factory: ModelFactory = (ref) => {
    refs.push(ref);
    const model = new MockLanguageModelV4({
      provider: ref.provider,
      modelId: ref.model,
      doGenerate: async (options) => {
        calls.push({ modelId: ref.id, options });
        const queue = script[ref.id];
        const step = queue?.shift();
        if (step === undefined) throw new Error(`fake: no scripted reply left for ${ref.id}`);
        if (step instanceof Error) throw step;
        if (step === 'hang-ignoring-signal') return new Promise<never>(() => {});
        if (step === 'hang') {
          return new Promise<never>((_, reject) => {
            options.abortSignal?.addEventListener('abort', () => reject(options.abortSignal?.reason), { once: true });
          });
        }
        return result(step);
      },
    });
    return { model, capabilities: { structuredOutputs: true, cacheStyle: 'none', ...caps } };
  };
  return { factory, calls, refs };
}

/** Text of the system prompt and all messages of a recorded request, for assertions. */
export function promptText(call: FakeCall): string {
  return JSON.stringify(call.options.prompt);
}
