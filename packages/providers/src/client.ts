import {
  generateText as sdkGenerateText,
  jsonSchema,
  tool,
  NoObjectGeneratedError,
  Output,
  type LanguageModelUsage,
  type ModelMessage,
  type SystemModelMessage,
} from 'ai';
import type { z } from 'zod';
import { CostMeter, type CallOutcome, type CallRecord, type Reservation, type SpendEstimate } from './budget.js';
import { MAX_TIMEOUT_MS, configTrust, loadProvidersConfig, resolveProvider, resolveRoleModel, type ConfigTrustOptions, type Env, type ProvidersConfig, type ProvidersConfigInput, withoutPathKeys } from './config.js';
import { defaultModelFactory, type AdapterWarn, type CacheStyle, type ModelFactory, type ResolvedModel } from './adapters.js';
import { createDeadline } from './deadline.js';
import { estimateTokens } from './estimate.js';
import { ConfigError, LlmAbortedError, LlmError, LlmProviderError, LlmTimeoutError, StructuredOutputError, type BudgetExceeded } from './errors.js';
import { modelQuirks } from './models.js';
import { costOf, lookupPrice, toUsage, type PriceLookup } from './pricing.js';
import { backoffDelay, classifyError, sleep } from './retry.js';
import { jsonInstruction, toProviderJsonSchema, validateOutput } from './schema.js';
import { addUsage, emptyUsage, type ChatMessage, type ModelRef, type ModelRouter, type ReasoningEffort, type Role, type Usage } from './types.js';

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
  /**
   * Set when this call took the test or run over its budget. The reply was paid for, so it is
   * returned; the next call for the same test or run throws BudgetExceeded before spending.
   */
  budgetExceeded?: BudgetExceeded;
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
  /** Receives warnings about settings that were dropped (default: process.emitWarning). */
  warn?: (message: string) => void;
}

export interface LlmClientOptions {
  config?: ProvidersConfig | ProvidersConfigInput;
  /**
   * Trust for `config` (see `ConfigTrustOptions` and SECURITY.md). Defaults to untrusted, like a
   * workspace `apollo.config.yaml`; a config already loaded with `loadProvidersConfig` keeps the
   * trust it was given unless this is set.
   */
  trust?: ConfigTrustOptions;
  env?: Env;
  /** Shared across the run; defaults to a new meter with no limits. */
  meter?: CostMeter;
  /** Inject a fake model here in tests. */
  modelFactory?: ModelFactory;
  runtime?: ClientRuntime;
}

interface RawOutcome {
  text: string;
  /** For structured calls: the JSON text the SDK parsed (its structured output), when it differs from `text`. */
  structuredText?: string;
  finishReason: string;
  usage: LanguageModelUsage | undefined;
  budgetExceeded?: BudgetExceeded;
}

/** Settings actually sent for a role, after dropping what the model rejects. */
interface SendSettings {
  reasoningEffort?: ReasoningEffort;
  temperature?: number;
}

/** Output tokens assumed for the budget estimate when no maxOutputTokens is set. */
const DEFAULT_OUTPUT_ESTIMATE = 1024;

/** Most characters of the rejected reply echoed back in the repair retry. */
export const REPAIR_REPLY_MAX_CHARS = 2000;
/** Most characters of the validation error text in the repair retry. */
export const REPAIR_ERROR_MAX_CHARS = 400;
/**
 * Most characters the repair retry adds on top of the original messages: the echoed reply and the
 * error text at their caps, their cut markers, and the fixed wording around them. A caller that
 * budgets its prompt keeps room for this (see the agent's context budget).
 */
export const REPAIR_MAX_CHARS = REPAIR_REPLY_MAX_CHARS + REPAIR_ERROR_MAX_CHARS + 200;

/** `text` cut to `max` characters, with a marker giving its full length. */
export function capText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…(${text.length} chars)`;
}

const TRUNCATED_NOTE = '\nThe reply was cut off at the output token limit; answer more concisely.';

/**
 * The two messages of the repair retry: the rejected reply (capped at REPAIR_REPLY_MAX_CHARS, so a
 * runaway reply cannot blow the context) and the validation error (capped at REPAIR_ERROR_MAX_CHARS,
 * the truncation note included). Together at most REPAIR_MAX_CHARS characters.
 */
export function repairTurn(reply: string, error: string, truncated: boolean, viaTool = false): ChatMessage[] {
  const note = truncated ? TRUNCATED_NOTE : '';
  const shown = capText(error, REPAIR_ERROR_MAX_CHARS - note.length) + note;
  const again = viaTool ? `Call the ${REPLY_TOOL} tool again with the corrected reply as its input.` : 'Reply again with only the corrected JSON.';
  return [
    { role: 'assistant', content: reply ? capText(reply, REPAIR_REPLY_MAX_CHARS) : '(empty reply)' },
    { role: 'user', content: `Your previous reply was rejected.\n${shown}\n${again}` },
  ];
}

/** The tool a structured reply is asked for as, when the provider has no native structured output (ProviderCapabilities.jsonTool). */
export const REPLY_TOOL = 'reply';
/** The system prompt line that goes with REPLY_TOOL, in place of the schema text. */
export const REPLY_TOOL_INSTRUCTION =
  `Give your answer only by calling the \`${REPLY_TOOL}\` tool once, with the whole answer as its input (it must match the tool's input schema). Write no other text.`;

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
 * The one way apollo-run talks to a model. Every call is routed by role, bounded by a
 * timeout and the caller's AbortSignal, retried on transient errors, priced and charged
 * to the cost meter.
 */
export class LlmClient implements ModelRouter {
  readonly config: ProvidersConfig;
  readonly meter: CostMeter;
  private readonly env: Env;
  private readonly factory: ModelFactory;
  private readonly runtime: Required<ClientRuntime>;
  private readonly resolved = new Map<Role, { ref: ModelRef; model: ResolvedModel; price: PriceLookup; send: SendSettings }>();

  constructor(opts: LlmClientOptions = {}) {
    this.env = opts.env ?? process.env;
    this.config = loadProvidersConfig(opts.config ?? {}, this.env, opts.trust ?? inheritedTrust(opts.config, this.env));
    this.meter = opts.meter ?? new CostMeter();
    this.factory = opts.modelFactory ?? defaultModelFactory;
    this.runtime = {
      sleep: opts.runtime?.sleep ?? sleep,
      random: opts.runtime?.random ?? Math.random,
      now: opts.runtime?.now ?? Date.now,
      warn: opts.runtime?.warn ?? ((m: string) => process.emitWarning(m, 'ApolloProviderWarning')),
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

  private resolve(role: Role): { ref: ModelRef; model: ResolvedModel; price: PriceLookup; send: SendSettings } {
    let r = this.resolved.get(role);
    if (!r) {
      const ref = resolveRoleModel(role, this.config, this.env);
      const { settings } = resolveProvider(ref.provider, this.config, this.env);
      const warn: AdapterWarn = this.runtime.warn;
      const model = this.factory(ref, settings, this.env, warn);
      const quirks = modelQuirks(ref.model);
      const send: SendSettings = {};
      if (ref.reasoningEffort === 'none' && quirks.rejectsDisabledReasoning) {
        warn(`${ref.id}: reasoningEffort "none" is not supported (thinking cannot be disabled on this model); using the model default for role ${role}. Use "low" instead.`);
      } else if (ref.reasoningEffort) {
        send.reasoningEffort = ref.reasoningEffort;
      }
      if (ref.temperature !== undefined && quirks.rejectsSampling) {
        warn(`${ref.id}: temperature is not supported on this model and is not sent (role ${role}).`);
      } else if (ref.temperature !== undefined) {
        send.temperature = ref.temperature;
      }
      r = { ref, model, price: lookupPrice(ref.id, ref.kind, this.config.pricing), send };
      this.resolved.set(role, r);
    }
    return r;
  }

  async generateText(opts: CallOptions): Promise<TextResult> {
    const calls: CallRecord[] = [];
    const { ref } = this.resolve(opts.role);
    let out: RawOutcome;
    try {
      out = await this.request(opts, opts.messages, undefined, 1, calls);
    } catch (err) {
      // An empty reply was paid for before the try that failed.
      if (err instanceof LlmError && calls.length > 0 && !err.usage) err.usage = sum(calls);
      throw err;
    }
    return { text: out.text, modelId: ref.id, finishReason: out.finishReason, usage: sum(calls), calls, ...flag(out) };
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
      let out: RawOutcome;
      try {
        out = await this.request(opts, messages, { output, providerSchema }, attempt, calls);
      } catch (err) {
        // The repair retry failed (provider error, timeout, abort, budget): the first reply was
        // still paid for; report it with the error.
        if (err instanceof LlmError && calls.length > 0 && !err.usage) err.usage = sum(calls);
        throw err;
      }
      // Prefer the SDK's structured output text (the final answer) over all text parts, which
      // may include commentary or drafts with braces in them.
      const jsonText = out.structuredText ?? out.text;
      const result = validateOutput(opts.schema, jsonText);
      if (result.ok) {
        return { value: result.value, text: out.text, modelId: ref.id, finishReason: out.finishReason, usage: sum(calls), calls, attempts: attempt, ...flag(out) };
      }
      const truncated = out.finishReason === 'length';
      const error = truncated ? `${result.error}${TRUNCATED_NOTE}` : result.error;
      errors.push(error);
      if (attempt === 2) throw new StructuredOutputError(errors, out.text, sum(calls));
      messages = [...opts.messages, ...repairTurn(jsonText, result.error, truncated, this.resolve(opts.role).model.capabilities.jsonTool === true)];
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
    const { ref, model, price, send } = this.resolve(opts.role);
    const { capabilities } = model;
    const timeoutMs = opts.timeoutMs ?? ref.timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new ConfigError(`timeoutMs must be a positive integer of at most ${MAX_TIMEOUT_MS} ms (30 min), got ${timeoutMs}`);
    }
    const maxOutputTokens = opts.maxOutputTokens ?? ref.maxOutputTokens;

    let system = opts.system ?? '';
    const viaTool = structured !== undefined && capabilities.jsonTool === true;
    if (structured && !capabilities.structuredOutputs) {
      system = [system, viaTool ? REPLY_TOOL_INSTRUCTION : jsonInstruction(structured.providerSchema as never)].filter(Boolean).join('\n\n');
    }
    // The one tool, with `auto` choice and the instruction to call it. Not forced: a forced choice the reply
    // does not follow makes the SDK throw without the call's usage (and the model's thinking setting may
    // not allow forcing at all), while a plain text reply is still validated below like any other.
    const replyTool = viaTool
      ? { tools: { [REPLY_TOOL]: tool({ description: 'Your answer, as the input of this tool.', inputSchema: jsonSchema(structured.providerSchema as never) }) }, toolChoice: 'auto' as const }
      : {};
    const sysCache = opts.cacheSystem !== false ? cacheOptions(capabilities.cacheStyle) : undefined;
    const instructions: SystemModelMessage[] | undefined = system
      ? [{ role: 'system', content: system, ...(sysCache ? { providerOptions: sysCache as never } : {}) }]
      : undefined;
    const providerOptions: Record<string, Record<string, unknown>> = {};
    // We validate with Zod ourselves; strict JSON-schema mode would reject optional fields.
    if (ref.kind === 'openai') providerOptions.openai = { strictJsonSchema: false };
    // @ai-sdk/openai-compatible reads `openaiCompatible` for every endpoint name.
    if (ref.kind === 'openai-compatible' || ref.kind === 'ollama') providerOptions.openaiCompatible = { strictJsonSchema: false };

    // Hold the estimated cost while the call is in flight, so parallel calls cannot overspend.
    // chars/4 (not the context budget's safer 3.5): this estimate only reserves spend.
    const inputTokens = estimateTokens(system, messages, { charsPerToken: 4 });
    const outputTokens = maxOutputTokens ?? DEFAULT_OUTPUT_ESTIMATE;
    const estimate: SpendEstimate = {
      tokens: inputTokens + outputTokens,
      costUsd: costOf({ inputTokens, outputTokens, cachedInputTokens: 0, cacheWriteTokens: 0 }, price.price),
    };
    let reservation = await this.meter.reserve(opts.testId, estimate, opts.signal);
    let deadline = createDeadline(timeoutMs, opts.signal, `${opts.role} call to ${ref.id}`);
    let settled = false;
    let timeouts = 0;

    const maxAttempts = this.config.retry.maxAttempts;
    try {
      for (let tryNo = 1; ; tryNo++) {
        const started = this.runtime.now();
        let requested = false;
        try {
          const raw: RawOutcome = await deadline.run(async (signal) => {
            requested = true;
            try {
              const sendOutput = structured !== undefined && (capabilities.structuredOutputs || ref.kind !== 'anthropic');
              const res = await sdkGenerateText({
                model: model.model,
                ...(instructions ? { instructions } : {}),
                messages: toModelMessages(messages, capabilities.cacheStyle),
                abortSignal: signal,
                maxRetries: 0,
                ...(send.reasoningEffort ? { reasoning: send.reasoningEffort } : {}),
                ...(maxOutputTokens ? { maxOutputTokens } : {}),
                ...(send.temperature !== undefined ? { temperature: send.temperature } : {}),
                ...(Object.keys(providerOptions).length ? { providerOptions: providerOptions as never } : {}),
                // @ai-sdk/anthropic always sends `output` as a native output_format grammar, which the
                // API rejects for large schemas. With structuredOutputs off, leave it out there: the
                // schema is in the system prompt (above) and the reply is validated with Zod.
                ...(sendOutput ? { output: structured.output } : {}),
                // The tools' types depend on the literal tool name; this call reads only toolCalls' names and inputs.
                ...(replyTool as Record<string, never>),
              });
              let structuredText: string | undefined;
              if (viaTool) {
                const call = res.toolCalls.find((c) => c.toolName === REPLY_TOOL);
                if (call) structuredText = JSON.stringify(call.input);
              }
              // Without an output spec, res.output is the reply text itself: validate res.text instead.
              if (sendOutput) {
                // ai@7 parses `output` from the provider's structured output text when there is one,
                // falling back to the concatenated text. Use what it parsed.
                try {
                  const parsed: unknown = res.output;
                  if (parsed !== undefined) structuredText = JSON.stringify(parsed);
                } catch { /* no output parsed: validate res.text below */ }
              }
              return { text: res.text, ...(structuredText !== undefined ? { structuredText } : {}), finishReason: res.finishReason, usage: res.usage } satisfies RawOutcome;
            } catch (e) {
              // Output parsing failed inside the SDK (e.g. truncated JSON): keep the text for our own repair.
              if (structured && NoObjectGeneratedError.isInstance(e)) {
                return { text: e.text ?? '', finishReason: e.finishReason ?? 'other', usage: e.usage } satisfies RawOutcome;
              }
              throw e;
            }
          });
          settled = true;
          const { record, exceeded } = this.chargeCall(opts, ref.id, price, raw.usage, attempt, started, reservation);
          calls.push(record);
          if (exceeded) return { ...raw, budgetExceeded: exceeded };
          // An empty reply that the token limit or a content filter did not cause is a provider
          // hiccup: ask again (it was paid for, and is recorded) rather than spend the repair retry on it.
          if (!isEmptyReply(raw) || tryNo >= maxAttempts) return raw;
        } catch (err) {
          if (requested && !settled && (err instanceof LlmTimeoutError || err instanceof LlmAbortedError)) {
            // The request was cut off: record it so reports show the attempt (no usage is known).
            settled = true;
            this.chargeCall(opts, ref.id, price, undefined, attempt, started, reservation, err instanceof LlmTimeoutError ? 'timeout' : 'aborted');
          }
          // A call that timed out once gets one more try with a fresh timeout: a slow reply now and
          // then ended a whole test. Not more: each try can take the full timeout.
          const retryTimeout = err instanceof LlmTimeoutError && !opts.signal?.aborted && ++timeouts === 1 && tryNo < maxAttempts;
          if (!retryTimeout) {
            if (err instanceof LlmError) throw err;
            const info = classifyError(err);
            if (!info.transient || tryNo >= maxAttempts) {
              throw new LlmProviderError(`${ref.id} failed${info.statusCode ? ` (HTTP ${info.statusCode})` : ''}: ${withoutPathKeys(withoutUrlCredentials((err as Error)?.message ?? String(err)), ref.baseUrl)}`, {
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
            continue;
          }
        }
        // Another try after an empty reply or a timeout: the last try's time and reservation are
        // spent, so it gets its own of each (the reservation also checks the budget again).
        deadline.dispose();
        reservation.release();
        reservation = await this.meter.reserve(opts.testId, estimate, opts.signal);
        deadline = createDeadline(timeoutMs, opts.signal, `${opts.role} call to ${ref.id}`);
        settled = false;
      }
    } finally {
      deadline.dispose();
      reservation.release();
    }
  }

  private chargeCall(
    opts: CallOptions,
    modelId: string,
    price: PriceLookup,
    u: LanguageModelUsage | undefined,
    attempt: number,
    started: number,
    reservation: Reservation,
    outcome?: CallOutcome,
  ): { record: CallRecord; exceeded?: BudgetExceeded } {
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
      ...(outcome ? { outcome } : {}),
    };
    // Never throws: a reply that was paid for is returned, and the next call is refused.
    return this.meter.settle(reservation, record);
  }
}

/** No text at all, and not because of the output token limit or a content filter. */
/** `text` without the user, password and query values of any URL in it: fetch quotes the whole URL in its errors. */
function withoutUrlCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*@/gi, '$1').replace(/([?&][\w.~-]+=)[^\s&"']+/g, '$1***');
}

function isEmptyReply(raw: RawOutcome): boolean {
  return raw.text.trim() === '' && raw.structuredText === undefined && raw.finishReason !== 'length' && raw.finishReason !== 'content-filter';
}

function flag(out: RawOutcome): { budgetExceeded?: BudgetExceeded } {
  return out.budgetExceeded ? { budgetExceeded: out.budgetExceeded } : {};
}

function sum(calls: CallRecord[]): Usage {
  return calls.reduce((acc, c) => addUsage(acc, c.usage), emptyUsage());
}

/** The trust `loadProvidersConfig` recorded for an already-loaded config, if any. */
function inheritedTrust(config: LlmClientOptions['config'], env: Env): ConfigTrustOptions {
  if (!config) return {};
  const t = configTrust(config as ProvidersConfig, env);
  return { trusted: t.trusted, trustedCredentialEnvs: [...t.credentialEnvs] };
}

/** Build a client from the `models:` config section and the environment. */
export function createLlmClient(opts: LlmClientOptions = {}): LlmClient {
  return new LlmClient(opts);
}
