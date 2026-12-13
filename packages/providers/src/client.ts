import {
  generateText as sdkGenerateText,
  jsonSchema,
  NoObjectGeneratedError,
  Output,
  type LanguageModelUsage,
  type ModelMessage,
  type SystemModelMessage,
} from 'ai';
import type { z } from 'zod';
import { CostMeter, type CallRecord } from './budget.js';
import { loadProvidersConfig, resolveProvider, resolveRoleModel, type Env, type ProvidersConfig, type ProvidersConfigInput } from './config.js';
import { defaultModelFactory, type CacheStyle, type ModelFactory, type ResolvedModel } from './adapters.js';
import { createDeadline } from './deadline.js';
import { LlmError, LlmProviderError, StructuredOutputError } from './errors.js';
import { lookupPrice, toUsage, type PriceLookup } from './pricing.js';
import { backoffDelay, classifyError, sleep } from './retry.js';
import { jsonInstruction, toProviderJsonSchema, validateOutput } from './schema.js';
import { addUsage, emptyUsage, type ChatMessage, type ModelRef, type ModelRouter, type Role, type Usage } from './types.js';

export interface CallOptions {
  role: Role;
  messages: ChatMessage[];
  /** System prompt. Cached (where supported) unless `cacheSystem` is false, since it is the stable prefix. */
  system?: string;
  cacheSystem?: boolean;
  /** Cancels the call (and any backoff) when the test or run is aborted. Required by convention. */
  signal: AbortSignal;
  /** For cost attribution in reports. */
  testId?: string;
  step?: string;
  /** Override the role's timeout for this call. */
  timeoutMs?: number;
  maxOutputTokens?: number;
}

export interface StructuredCallOptions<T> extends CallOptions {
  schema: z.ZodType<T>;
  schemaName?: string;
  schemaDescription?: string;
}

export interface TextResult {
  text: string;
  modelId: string;
  finishReason: string;
  /** Sum over every request made for this call. */
  usage: Usage;
  calls: CallRecord[];
}

export interface StructuredResult<T> extends TextResult {
  value: T;
  /** 1, or 2 when the repair retry was needed. */
  attempts: number;
}

/** Hooks so tests can make backoff instant and deterministic. */
export interface ClientRuntime {
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

export interface LlmClientOptions {
  config?: ProvidersConfig | ProvidersConfigInput;
  env?: Env;
  /** Shared across the run; defaults to a new meter with no limits. */
  meter?: CostMeter;
  /** Inject a fake model here in tests. */
  modelFactory?: ModelFactory;
  runtime?: ClientRuntime;
}

interface RawOutcome {
  text: string;
  finishReason: string;
  usage: LanguageModelUsage | undefined;
}

function cacheOptions(style: CacheStyle): Record<string, Record<string, unknown>> | undefined {
  if (style === 'anthropic') return { anthropic: { cacheControl: { type: 'ephemeral' } } };
  if (style === 'bedrock') return { bedrock: { cachePoint: { type: 'default' } } };
  return undefined;
}

function toModelMessages(messages: ChatMessage[], style: CacheStyle): ModelMessage[] {
  return messages.map((m): ModelMessage => {
    const providerOptions = m.cache ? cacheOptions(style) : undefined;
    const extra = providerOptions ? { providerOptions: providerOptions as never } : {};
    if (m.role === 'assistant') {
      const text = typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
      return { role: 'assistant', content: text, ...extra };
    }
    if (typeof m.content === 'string') return { role: 'user', content: m.content, ...extra };
    return {
      role: 'user',
      content: m.content.map((p) =>
        p.type === 'text'
          ? { type: 'text' as const, text: p.text }
          : { type: 'image' as const, image: p.image, ...(p.mediaType ? { mediaType: p.mediaType } : {}) },
      ),
      ...extra,
    };
  });
}

/**
 * The one way appolo-run talks to a model. Every call is routed by role, bounded by a
 * timeout and the caller's AbortSignal, retried on transient errors, priced and charged
 * to the cost meter.
 */
export class LlmClient implements ModelRouter {
  readonly config: ProvidersConfig;
  readonly meter: CostMeter;
  private readonly env: Env;
  private readonly factory: ModelFactory;
  private readonly runtime: Required<ClientRuntime>;
  private readonly resolved = new Map<Role, { ref: ModelRef; model: ResolvedModel; price: PriceLookup }>();

  constructor(opts: LlmClientOptions = {}) {
    this.env = opts.env ?? process.env;
    this.config = loadProvidersConfig(opts.config ?? {}, this.env);
    this.meter = opts.meter ?? new CostMeter();
    this.factory = opts.modelFactory ?? defaultModelFactory;
    this.runtime = {
      sleep: opts.runtime?.sleep ?? sleep,
      random: opts.runtime?.random ?? Math.random,
      now: opts.runtime?.now ?? Date.now,
    };
  }

  /** Resolved model for a role (role config, then default). */
  model(role: Role): ModelRef {
    return this.resolve(role).ref;
  }

  /** Charge usage made outside this client (e.g. a host agent) to the run. */
  charge(usage: Usage, meta: { role?: Role; modelId?: string; testId?: string; step?: string } = {}): void {
    this.meter.charge({
      role: meta.role ?? 'planner',
      modelId: meta.modelId ?? 'external',
      ...(meta.testId !== undefined ? { testId: meta.testId } : {}),
      ...(meta.step !== undefined ? { step: meta.step } : {}),
      attempt: 1,
      usage,
      priceSource: 'override',
      durationMs: 0,
      startedAt: new Date(this.runtime.now()).toISOString(),
    });
  }

  total(): Usage {
    return this.meter.total();
  }

  private resolve(role: Role): { ref: ModelRef; model: ResolvedModel; price: PriceLookup } {
    let r = this.resolved.get(role);
    if (!r) {
      const ref = resolveRoleModel(role, this.config, this.env);
      const { settings } = resolveProvider(ref.provider, this.config, this.env);
      const model = this.factory(ref, settings, this.env);
      r = { ref, model, price: lookupPrice(ref.id, ref.kind, this.config.pricing) };
      this.resolved.set(role, r);
    }
    return r;
  }

  async generateText(opts: CallOptions): Promise<TextResult> {
    const calls: CallRecord[] = [];
    const { ref } = this.resolve(opts.role);
    const out = await this.request(opts, opts.messages, undefined, 1, calls);
    return { text: out.text, modelId: ref.id, finishReason: out.finishReason, usage: sum(calls), calls };
  }

  /**
   * Structured output on every provider: native JSON-schema mode where the provider has it,
   * schema-in-prompt otherwise, and always validated with the Zod schema. An invalid or
   * truncated reply gets exactly one repair retry that includes the validation error text.
   */
  async generateStructured<T>(opts: StructuredCallOptions<T>): Promise<StructuredResult<T>> {
    const calls: CallRecord[] = [];
    const { ref } = this.resolve(opts.role);
    const providerSchema = toProviderJsonSchema(opts.schema);
    const output = Output.object({
      schema: jsonSchema(providerSchema as never),
      ...(opts.schemaName ? { name: opts.schemaName } : {}),
      ...(opts.schemaDescription ? { description: opts.schemaDescription } : {}),
    });
    const errors: string[] = [];
    let messages = opts.messages;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const out = await this.request(opts, messages, { output, providerSchema }, attempt, calls);
      const result = validateOutput(opts.schema, out.text);
      if (result.ok) {
        return { value: result.value, text: out.text, modelId: ref.id, finishReason: out.finishReason, usage: sum(calls), calls, attempts: attempt };
      }
      const truncated = out.finishReason === 'length';
      const error = truncated ? `${result.error}\nThe reply was cut off at the output token limit; answer more concisely.` : result.error;
      errors.push(error);
      if (attempt === 2) throw new StructuredOutputError(errors, out.text);
      messages = [
        ...opts.messages,
        { role: 'assistant', content: out.text || '(empty reply)' },
        { role: 'user', content: `Your previous reply was rejected.\n${error}\nReply again with only the corrected JSON.` },
      ];
    }
    throw new LlmError('invalid-output', 'unreachable');
  }

  /** One model request with its own deadline, transient-error retries and cost charging. */
  private async request(
    opts: CallOptions,
    messages: ChatMessage[],
    structured: { output: ReturnType<typeof Output.object>; providerSchema: Record<string, unknown> } | undefined,
    attempt: number,
    calls: CallRecord[],
  ): Promise<RawOutcome> {
    this.meter.check(opts.testId);
    const { ref, model, price } = this.resolve(opts.role);
    const { capabilities } = model;
    const timeoutMs = opts.timeoutMs ?? ref.timeoutMs;
    const deadline = createDeadline(timeoutMs, opts.signal, `${opts.role} call to ${ref.id}`);

    let system = opts.system ?? '';
    if (structured && !capabilities.structuredOutputs) {
      system = [system, jsonInstruction(structured.providerSchema as never)].filter(Boolean).join('\n\n');
    }
    const sysCache = opts.cacheSystem !== false ? cacheOptions(capabilities.cacheStyle) : undefined;
    const instructions: SystemModelMessage[] | undefined = system
      ? [{ role: 'system', content: system, ...(sysCache ? { providerOptions: sysCache as never } : {}) }]
      : undefined;
    const providerOptions: Record<string, Record<string, unknown>> = {};
    // We validate with Zod ourselves; OpenAI strict mode would reject optional fields.
    if (ref.kind === 'openai') providerOptions.openai = { strictJsonSchema: false };

    const maxAttempts = this.config.retry.maxAttempts;
    try {
      for (let tryNo = 1; ; tryNo++) {
        const started = this.runtime.now();
        try {
          const raw = await deadline.run(async (signal) => {
            try {
              const res = await sdkGenerateText({
                model: model.model,
                ...(instructions ? { instructions } : {}),
                messages: toModelMessages(messages, capabilities.cacheStyle),
                abortSignal: signal,
                maxRetries: 0,
                ...(ref.reasoningEffort ? { reasoning: ref.reasoningEffort } : {}),
                ...((opts.maxOutputTokens ?? ref.maxOutputTokens) ? { maxOutputTokens: opts.maxOutputTokens ?? ref.maxOutputTokens } : {}),
                ...(ref.temperature !== undefined ? { temperature: ref.temperature } : {}),
                ...(Object.keys(providerOptions).length ? { providerOptions: providerOptions as never } : {}),
                ...(structured ? { output: structured.output } : {}),
              });
              return { text: res.text, finishReason: res.finishReason, usage: res.usage } satisfies RawOutcome;
            } catch (e) {
              // Output parsing failed inside the SDK (e.g. truncated JSON): keep the text for our own repair.
              if (structured && NoObjectGeneratedError.isInstance(e)) {
                return { text: e.text ?? '', finishReason: e.finishReason ?? 'other', usage: e.usage } satisfies RawOutcome;
              }
              throw e;
            }
          });
          calls.push(this.chargeCall(opts, ref.id, price, raw.usage, attempt, started));
          return raw;
        } catch (err) {
          if (err instanceof LlmError) throw err;
          const info = classifyError(err);
          if (!info.transient || tryNo >= maxAttempts) {
            throw new LlmProviderError(`${ref.id} failed${info.statusCode ? ` (HTTP ${info.statusCode})` : ''}: ${(err as Error)?.message ?? String(err)}`, {
              cause: err,
              ...(info.statusCode !== undefined ? { statusCode: info.statusCode } : {}),
              attempts: tryNo,
              transient: info.transient,
            });
          }
          const delay = backoffDelay(tryNo, this.config.retry, info.retryAfterMs, this.runtime.random);
          try {
            await this.runtime.sleep(delay, deadline.signal);
          } catch (e) {
            throw deadline.translate(e) ?? e;
          }
        }
      }
    } finally {
      deadline.dispose();
    }
  }

  private chargeCall(opts: CallOptions, modelId: string, price: PriceLookup, u: LanguageModelUsage | undefined, attempt: number, started: number): CallRecord {
    const cachedInputTokens = u?.inputTokenDetails?.cacheReadTokens ?? 0;
    const cacheWriteTokens = u?.inputTokenDetails?.cacheWriteTokens ?? 0;
    const usage = toUsage({ inputTokens: u?.inputTokens ?? 0, outputTokens: u?.outputTokens ?? 0, cachedInputTokens, cacheWriteTokens }, price.price);
    const record: Omit<CallRecord, 'seq'> = {
      role: opts.role,
      modelId,
      ...(opts.testId !== undefined ? { testId: opts.testId } : {}),
      ...(opts.step !== undefined ? { step: opts.step } : {}),
      attempt,
      usage,
      priceSource: price.source,
      durationMs: this.runtime.now() - started,
      startedAt: new Date(started).toISOString(),
    };
    // Records the call even when it takes the budget over, then throws BudgetExceeded.
    return this.meter.charge(record);
  }
}

function sum(calls: CallRecord[]): Usage {
  return calls.reduce((acc, c) => addUsage(acc, c.usage), emptyUsage());
}

/** Build a client from the `models:` config section and the environment. */
export function createLlmClient(opts: LlmClientOptions = {}): LlmClient {
  return new LlmClient(opts);
}
