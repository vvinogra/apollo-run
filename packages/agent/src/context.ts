// Bounded prompt context (spec: Bounded context): every planner and verifier prompt is estimated before it is
// sent and, when it would exceed the budget, made smaller in a fixed order. Older planner turns are summarised
// deterministically, never by a model.
import type { z } from 'zod';
import { estimateTokens, toProviderJsonSchema, IMAGE_TOKENS, type MessagePart } from '@appolo/providers';
import type { ObservationLimits } from './observation.js';
import { PlannerDecision, plannerMessage, plannerSystemPrompt, type PlanInput } from './planner.js';
import { VerifierVerdict, verifierMessage, verifierSystemPrompt, type VerifyInput } from './verifier.js';

/**
 * Prompt budget when neither the step nor the model config sets one. No role config in providers
 * carries a context limit yet, so this is the default for every model: far below any current
 * model's window, and small enough to keep per-turn cost and latency down.
 */
export const DEFAULT_MAX_PROMPT_TOKENS = 32_000;
/** Planner turns kept verbatim when the history is first compacted. */
export const DEFAULT_KEEP_RECENT = 10;
/** Compaction never keeps fewer verbatim turns than this (or than `keepRecent`, when smaller). */
export const MIN_KEEP_RECENT = 2;
/** Element lists are never trimmed below this many elements. */
export const MIN_ELEMENTS = 10;
/** The planner's and verifier's element defaults (see formatObservation). */
const PLANNER_ELEMENTS = 80;
const VERIFIER_ELEMENTS = 200;
const DEFAULT_MAX_CHARS = 12_000;

export interface ContextOptions {
  /**
   * Most estimated input tokens in one planner or verifier prompt (system prompt, JSON schema,
   * goal, history, element lists and screenshots). Default DEFAULT_MAX_PROMPT_TOKENS.
   */
  maxPromptTokens?: number;
  /** Planner turns kept verbatim when the history must be compacted. Default DEFAULT_KEEP_RECENT. */
  keepRecent?: number;
  /** Tokens counted per screenshot. Default IMAGE_TOKENS (providers). */
  imageTokens?: number;
}

/** Throws a RangeError for an invalid option, like an invalid `maxActions`. */
export function checkContextOptions(ctx: ContextOptions | undefined): void {
  for (const key of ['maxPromptTokens', 'keepRecent', 'imageTokens'] as const) {
    const v = ctx?.[key];
    if (v !== undefined && (!Number.isInteger(v) || v < (key === 'imageTokens' ? 0 : 1))) {
      throw new RangeError(`context.${key} must be a ${key === 'imageTokens' ? 'non-negative' : 'positive'} integer, got ${v}`);
    }
  }
}

/** One entry of the planner's history, with what compaction counts. */
export interface HistoryTurn {
  /** The verbatim history line. */
  line: string;
  /** `note`: a loop message that is not an action (e.g. the step started outside the app). */
  outcome: 'ok' | 'failed' | 'unchanged' | 'note';
  /** Fingerprint of the screen after the turn, to count distinct screens. */
  screen?: string;
  /** Foreground app after the turn. */
  app?: string;
}

export interface CompactedHistory {
  /** The line standing for the collapsed turns, when any were collapsed. */
  summary?: string;
  /** The latest turns, verbatim. */
  recent: string[];
  /** The number of the first recent line (1-based, as the planner numbers history). */
  start: number;
}

/** App ids only: the foreground app is device-reported text, so anything else is left out of the summary. */
const APP_ID = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * Keep the last `keep` turns verbatim and collapse the older ones into one line such as
 * `Earlier (actions 1-23, details not shown): 23 actions: 18 ok, 3 failed, 2 screen unchanged; 7
 * distinct screens; apps: com.example.app.`
 *
 * Deterministic on purpose, not a model summary: it costs no extra call, adds no latency, and
 * nothing the model or the screen wrote (target descriptions, typed text, error messages) is
 * carried into it, so a hostile screen cannot plant instructions in a summary that outlives it.
 */
export function compactHistory(turns: readonly HistoryTurn[], keep: number): CompactedHistory {
  if (keep >= turns.length) return { recent: turns.map((t) => t.line), start: 1 };
  const older = turns.slice(0, turns.length - keep);
  const count = (o: HistoryTurn['outcome']) => older.filter((t) => t.outcome === o).length;
  const actions = older.length - count('note');
  const screens = new Set(older.flatMap((t) => (t.screen ? [t.screen] : []))).size;
  const apps = [...new Set(older.flatMap((t) => (t.app && APP_ID.test(t.app) ? [t.app] : [])))];
  const parts = [
    `${actions} action${actions === 1 ? '' : 's'}: ${count('ok')} ok, ${count('failed')} failed, ${count('unchanged')} screen unchanged`,
    ...(count('note') ? [`${count('note')} loop note${count('note') === 1 ? '' : 's'}`] : []),
    ...(screens ? [`${screens} distinct screen${screens === 1 ? '' : 's'}`] : []),
    ...(apps.length ? [`apps: ${apps.join(', ')}`] : []),
  ];
  return {
    summary: `Earlier (entries 1-${older.length}, details not shown): ${parts.join('; ')}.`,
    recent: turns.slice(older.length).map((t) => t.line),
    start: older.length + 1,
  };
}

const schemaText = new Map<z.ZodType, string>();

/**
 * Estimated input tokens of one structured call (see estimateTokens: an estimate with a margin, not
 * a count). The JSON schema is counted too: providers without native structured output append it to
 * the system prompt.
 */
export function estimatePrompt(system: string, parts: readonly MessagePart[], schema: z.ZodType, imageTokens = IMAGE_TOKENS): number {
  let json = schemaText.get(schema);
  if (json === undefined) {
    json = JSON.stringify(toProviderJsonSchema(schema));
    schemaText.set(schema, json);
  }
  return estimateTokens(`${system}\n${json}`, [{ role: 'user', content: [...parts] }], { imageTokens });
}

/** Element limits halved from `base` down to MIN_ELEMENTS, characters scaled with them. */
function trimmedLimits(base: ObservationLimits | undefined, defaultElements: number): ObservationLimits[] {
  const elements = base?.maxElements ?? defaultElements;
  const chars = base?.maxChars ?? DEFAULT_MAX_CHARS;
  const out: ObservationLimits[] = [];
  for (let e = elements; e > MIN_ELEMENTS;) {
    e = Math.max(MIN_ELEMENTS, Math.floor(e / 2));
    out.push({ ...base, maxElements: e, maxChars: Math.max(1, Math.round((chars * e) / elements)) });
  }
  return out;
}

/** What the budget changed, for the `context` event. */
export interface ContextReduction {
  /** Estimated tokens of the prompt that is sent. */
  tokens: number;
  budget: number;
  /** Planner: turns collapsed into the summary line, and turns kept verbatim. */
  summarised?: number;
  kept?: number;
  /** The element cap used, when the element lists were trimmed. */
  maxElements?: number;
  /** The previous screenshot (planner) or the finished screenshot (verifier) was left out. */
  droppedScreenshot?: boolean;
}

export type Fit<T> =
  | { ok: true; value: T; tokens: number; reduced?: ContextReduction }
  | { ok: false; tokens: number; budget: number; reason: string };

const budgetOf = (ctx: ContextOptions | undefined): number => ctx?.maxPromptTokens ?? DEFAULT_MAX_PROMPT_TOKENS;

export type PlannerPromptInput = Omit<PlanInput, 'llm' | 'signal' | 'history' | 'historyStart' | 'historySummary'>;
export type PlannerFitted = Pick<PlanInput, 'history' | 'historyStart' | 'historySummary' | 'limits' | 'previousObservation'>;

/**
 * Fit a planner prompt to the budget. Tries, in order, until the estimate fits: the whole history;
 * the history compacted to `keepRecent` turns, then fewer (halving, down to MIN_KEEP_RECENT); the
 * element list trimmed (halving down to MIN_ELEMENTS); the previous screenshot left out. When even
 * that does not fit, returns `ok: false` and the caller must not send the prompt.
 */
export function fitPlannerPrompt(input: PlannerPromptInput, turns: readonly HistoryTurn[], ctx?: ContextOptions): Fit<PlannerFitted> {
  const budget = budgetOf(ctx);
  const system = plannerSystemPrompt(input.platform);
  const keepRecent = ctx?.keepRecent ?? DEFAULT_KEEP_RECENT;
  const floor = Math.min(MIN_KEEP_RECENT, keepRecent);
  const keeps: number[] = [turns.length];
  for (let k = keepRecent; ; k = Math.max(floor, Math.floor(k / 2))) {
    if (k < turns.length) keeps.push(k);
    if (k <= floor) break;
  }
  const smallest = keeps[keeps.length - 1]!;
  type Candidate = { keep: number; limits: ObservationLimits | undefined; previous: boolean };
  const candidates: Candidate[] = keeps.map((keep) => ({ keep, limits: input.limits, previous: true }));
  const trims = trimmedLimits(input.limits, PLANNER_ELEMENTS);
  for (const limits of trims) candidates.push({ keep: smallest, limits, previous: true });
  const leanest = trims[trims.length - 1] ?? input.limits;
  if (input.previousObservation) candidates.push({ keep: smallest, limits: leanest, previous: false });
  let tokens = 0;
  for (const [i, c] of candidates.entries()) {
    const h = compactHistory(turns, c.keep);
    const value: PlannerFitted = {
      history: h.recent,
      historyStart: h.start,
      ...(h.summary ? { historySummary: h.summary } : {}),
      ...(c.limits ? { limits: c.limits } : {}),
      ...(c.previous && input.previousObservation ? { previousObservation: input.previousObservation } : {}),
    };
    const message: PlannerPromptInput = { ...input, ...value };
    if (!value.previousObservation) delete message.previousObservation;
    tokens = estimatePrompt(system, plannerMessage(message), PlannerDecision, ctx?.imageTokens);
    if (tokens <= budget) {
      if (i === 0) return { ok: true, value, tokens };
      const reduced: ContextReduction = {
        tokens,
        budget,
        summarised: turns.length - h.recent.length,
        kept: h.recent.length,
        ...(c.limits !== input.limits && c.limits?.maxElements !== undefined ? { maxElements: c.limits.maxElements } : {}),
        ...(input.previousObservation && !c.previous ? { droppedScreenshot: true } : {}),
      };
      return { ok: true, value, tokens, reduced };
    }
  }
  return { ok: false, tokens, budget, reason: `planner prompt is over the context budget: about ${tokens} tokens after compacting history, trimming elements and dropping the previous screenshot, budget ${budget}` };
}

export type VerifierPromptInput = Omit<VerifyInput, 'llm' | 'signal' | 'finishedScreenshot'>;
export type VerifierFitted = Pick<VerifyInput, 'limits' | 'finishedScreenshot'>;

/**
 * Fit a verifier prompt to the budget. Its history is already capped (VERIFIER_HISTORY_LINES), so
 * only the element lists are trimmed, then the finished screenshot is left out (its element list
 * stays). When even that does not fit, returns `ok: false`.
 */
export function fitVerifierPrompt(input: VerifierPromptInput, ctx?: ContextOptions): Fit<VerifierFitted> {
  const budget = budgetOf(ctx);
  const system = verifierSystemPrompt(input.platform);
  const trims = trimmedLimits(input.limits, VERIFIER_ELEMENTS);
  const candidates: { limits: ObservationLimits | undefined; shot: boolean }[] = [{ limits: input.limits, shot: true }, ...trims.map((limits) => ({ limits, shot: true }))];
  if (input.finished) candidates.push({ limits: trims[trims.length - 1] ?? input.limits, shot: false });
  let tokens = 0;
  for (const [i, c] of candidates.entries()) {
    const value: VerifierFitted = { ...(c.limits ? { limits: c.limits } : {}), ...(c.shot ? {} : { finishedScreenshot: false }) };
    tokens = estimatePrompt(system, verifierMessage({ ...input, ...value }), VerifierVerdict, ctx?.imageTokens);
    if (tokens <= budget) {
      if (i === 0) return { ok: true, value, tokens };
      return {
        ok: true,
        value,
        tokens,
        reduced: {
          tokens,
          budget,
          ...(c.limits?.maxElements !== undefined && c.limits !== input.limits ? { maxElements: c.limits.maxElements } : {}),
          ...(c.shot ? {} : { droppedScreenshot: true }),
        },
      };
    }
  }
  return { ok: false, tokens, budget, reason: `verifier prompt is over the context budget: about ${tokens} tokens after trimming elements and dropping the finished screenshot, budget ${budget}` };
}
