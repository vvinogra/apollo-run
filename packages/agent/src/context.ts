// Bounded prompt context (spec: Bounded context): every planner and verifier prompt is estimated before it is
// sent and, when it would exceed the budget, made smaller in a fixed order. Older planner turns are summarised
// deterministically, never by a model.
import type { z } from 'zod';
import type { Observation } from '@apollo-run/devices';
import { estimateTokens, jsonInstruction, toProviderJsonSchema, CHARS_PER_TOKEN, IMAGE_TOKENS, REPAIR_MAX_CHARS, type MessagePart } from '@apollo-run/providers';
import { GrounderReply, grounderMessage, grounderSystemPrompt, type GroundInput } from './grounder.js';
import type { ObservationLimits, Scrub } from './observation.js';
import { EARLIER_KEPT_MAX_CHARS, EARLIER_STEPS_MAX_CHARS, NOTES_MAX_CHARS, PLAN_MAX_CHARS, plannerMessage, plannerSchema, plannerSystemPrompt, trimEarlier, type EarlierSteps, type PlanInput } from './planner.js';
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
const GROUNDER_ELEMENTS = 200;
const DEFAULT_MAX_CHARS = 12_000;
/**
 * Characters per token assumed for the user message (element lists, observation text, goal and
 * history). Element lists are dense with short words, digits, brackets and ids, which tokenize at
 * well under the ~4 characters a token of English prose; 2.5 keeps the estimate on the safe side.
 * The system prompt and the JSON instruction are prose and use CHARS_PER_TOKEN (3.5).
 */
export const MESSAGE_CHARS_PER_TOKEN = 2.5;
/**
 * Tokens kept free under `maxPromptTokens` for the providers' one repair retry, which resends the
 * prompt with the rejected reply and the error text (at most REPAIR_MAX_CHARS characters: a reply
 * capped at 2000, an error capped at 400, and their wording). So the retry fits the budget too.
 */
export const REPAIR_RESERVE = Math.ceil(REPAIR_MAX_CHARS / MESSAGE_CHARS_PER_TOKEN);
/** A history line's action or result longer than this is cut, as a last resort (see fitPlannerPrompt). */
export const HISTORY_TEXT_MAX_CHARS = 500;
/** The lengths the planner's notes are cut to, in turn, when the prompt is still over the budget (see fitPlannerPrompt). */
export const NOTES_CUTS: readonly number[] = [2_000, 1_000, HISTORY_TEXT_MAX_CHARS];

export interface ContextOptions {
  /**
   * Most estimated input tokens in one planner, grounder or verifier prompt (system prompt, JSON
   * instruction, goal, history, element lists and screenshots), the repair retry included: the
   * first prompt is fitted to `maxPromptTokens - REPAIR_RESERVE`. Must be more than REPAIR_RESERVE.
   * Default DEFAULT_MAX_PROMPT_TOKENS.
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
  const max = ctx?.maxPromptTokens;
  if (max !== undefined && max <= REPAIR_RESERVE) {
    throw new RangeError(`context.maxPromptTokens must be more than ${REPAIR_RESERVE} (kept for a repair retry), got ${max}`);
  }
}

/** One entry of the planner's history, with what compaction counts. */
export interface HistoryTurn {
  /** The verbatim history line (without `hint`). */
  line: string;
  /**
   * Loop guidance appended to the line (the stuck or outside-app rule the next turn must follow).
   * Never shortened: when long lines are cut as a last resort, only `line` is.
   */
  hint?: string;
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

/** The text the planner sees for one turn: its line, then its hint. */
const lineOf = (t: HistoryTurn): string => (t.hint ? `${t.line}; ${t.hint}` : t.line);

/** `text` cut to `max` characters, with a marker giving its full length. */
const cutText = (text: string, max = HISTORY_TEXT_MAX_CHARS): string => (text.length <= max ? text : `${text.slice(0, max)}…(${text.length} chars)`);

/**
 * A turn whose long text is cut: the action part (before the last ` -> `) and the result part
 * are each cut to HISTORY_TEXT_MAX_CHARS characters with a `…(N chars)` marker. The hint is kept.
 * Each part is scrubbed before it is cut (pass the step's scrub): cutting first could leave part of
 * a secret that no longer matches the scrub. A turn with nothing to cut is returned unchanged.
 */
export function shortenTurn(turn: HistoryTurn, scrub: Scrub = (t) => t): HistoryTurn {
  const at = turn.line.lastIndexOf(' -> ');
  const parts = at < 0 ? [turn.line] : [turn.line.slice(0, at), turn.line.slice(at + 4)];
  if (parts.every((p) => p.length <= HISTORY_TEXT_MAX_CHARS)) return turn;
  const line = parts.map((p) => cutText(scrub(p))).join(' -> ');
  return line === turn.line ? turn : { ...turn, line };
}

/** App ids only: the foreground app is device-reported text, so anything else is left out of the summary. */
const APP_ID = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * Keep the last `keep` turns verbatim and collapse the older ones into one line such as
 * `Earlier (entries 1-23, details not shown): 23 actions: 18 ok, 3 failed, 2 screen unchanged; 7
 * distinct screens; apps: com.example.app.`
 *
 * Deterministic on purpose, not a model summary: it costs no extra call, adds no latency, and
 * nothing the model or the screen wrote (target descriptions, typed text, error messages) is
 * carried into it, so a hostile screen cannot plant instructions in a summary that outlives it.
 */
export function compactHistory(turns: readonly HistoryTurn[], keep: number): CompactedHistory {
  if (keep >= turns.length) return { recent: turns.map(lineOf), start: 1 };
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
    recent: turns.slice(older.length).map(lineOf),
    start: older.length + 1,
  };
}

const instructionText = new Map<z.ZodType, string>();

/**
 * Estimated input tokens of one structured call (see estimateTokens: an estimate with a margin, not
 * a count). The system prompt and the full JSON instruction (jsonInstruction: wording and schema)
 * are counted at CHARS_PER_TOKEN; providers without native structured output append that
 * instruction to the system prompt, and it is always counted because the agent cannot tell which
 * path a provider takes. The user message is counted at MESSAGE_CHARS_PER_TOKEN, plus `imageTokens`
 * per image.
 */
export function estimatePrompt(system: string, parts: readonly MessagePart[], schema: z.ZodType, imageTokens = IMAGE_TOKENS): number {
  let instruction = instructionText.get(schema);
  if (instruction === undefined) {
    instruction = jsonInstruction(toProviderJsonSchema(schema) as never);
    instructionText.set(schema, instruction);
  }
  return (
    estimateTokens(`${system}\n\n${instruction}`, [], { charsPerToken: CHARS_PER_TOKEN }) +
    estimateTokens('', [{ role: 'user', content: [...parts] }], { charsPerToken: MESSAGE_CHARS_PER_TOKEN, imageTokens })
  );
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
  /** Planner: verbatim history lines whose long text was cut (last resort). */
  shortened?: number;
  /** Planner: its last plan was left out. */
  droppedPlan?: boolean;
  /** Planner: its notes were cut to this many characters (one of NOTES_CUTS). */
  notesCutTo?: number;
  /** Planner: its notes were left out (the very last resort). */
  droppedNotes?: boolean;
  /** Planner and verifier: the earlier steps' text was left out. */
  droppedEarlierSteps?: boolean;
  /** Planner and verifier: how many screens seen while waiting were left out, the oldest first. */
  droppedWaitScreens?: number;
  /** Planner and verifier: what earlier steps kept was left out. */
  droppedEarlierKept?: boolean;
  /** Planner and verifier: what earlier steps kept was cut to this many characters. */
  earlierKeptCutTo?: number;
}

export type Fit<T> =
  | { ok: true; value: T; tokens: number; reduced?: ContextReduction }
  | { ok: false; tokens: number; budget: number; reason: string };

/** The budget the first prompt is fitted to: `maxPromptTokens` less REPAIR_RESERVE for the repair retry. */
const budgetOf = (ctx: ContextOptions | undefined): number => (ctx?.maxPromptTokens ?? DEFAULT_MAX_PROMPT_TOKENS) - REPAIR_RESERVE;
const budgetNote = (budget: number): string => `budget ${budget} (maxPromptTokens less ${REPAIR_RESERVE} kept for a repair retry)`;

export type PlannerPromptInput = Omit<PlanInput, 'llm' | 'signal' | 'history' | 'historyStart' | 'historySummary'>;
export type PlannerFitted = Pick<PlanInput, 'history' | 'historyStart' | 'historySummary' | 'limits' | 'previousObservation' | 'lastPlan' | 'notes' | 'earlier' | 'ended' | 'endedScreenshot' | 'firstScreenshot' | 'stayed'>;

/**
 * Fit a planner prompt to the budget (`maxPromptTokens` less REPAIR_RESERVE). Tries, in order,
 * until the estimate fits: the whole history; the history compacted to `keepRecent` turns, then
 * fewer (halving, down to MIN_KEEP_RECENT); the planner's last plan left out (it is rewritten every
 * turn and mostly repeats the history); the element list trimmed (halving down to MIN_ELEMENTS); the
 * previous screenshot left out; the long text in the kept history lines cut to HISTORY_TEXT_MAX_CHARS
 * characters (shortenTurn, after `input.scrub`; loop hints are kept whole); the earlier steps' text left
 * out; then the planner's notes cut to each of NOTES_CUTS in turn, and left out; then, last, what the earlier
 * steps kept, the same way. The plan and notes are scrubbed, then cut (PLAN_MAX_CHARS, NOTES_MAX_CHARS,
 * trimEarlier) on every call, so the cut follows what the scrub knows now. The leanest candidate carries
 * no plan, no notes and nothing of earlier steps, so a prompt that fits without them fits with them. The goal
 * is never cut: when the goal alone is over the budget, or nothing fits, returns `ok: false` and
 * the caller must not send the prompt.
 */
export function fitPlannerPrompt(input: PlannerPromptInput, turns: readonly HistoryTurn[], ctx?: ContextOptions): Fit<PlannerFitted> {
  const budget = budgetOf(ctx);
  const system = plannerSystemPrompt(input.platform, input.maxBatch, input.unsupported);
  const schema = plannerSchema(input.maxBatch, input.unsupported);
  const goalOnly = estimatePrompt(system, [{ type: 'text', text: input.goal }], schema, ctx?.imageTokens);
  if (goalOnly > budget) {
    return { ok: false, tokens: goalOnly, budget, reason: `planner prompt is over the context budget: the system prompt and the goal alone are about ${goalOnly} tokens (the goal is never cut), ${budgetNote(budget)}` };
  }
  const keepRecent = ctx?.keepRecent ?? DEFAULT_KEEP_RECENT;
  const floor = Math.min(MIN_KEEP_RECENT, keepRecent);
  const keeps: number[] = [turns.length];
  for (let k = keepRecent; ; k = Math.max(floor, Math.floor(k / 2))) {
    if (k < turns.length) keeps.push(k);
    if (k <= floor) break;
  }
  const smallest = keeps[keeps.length - 1]!;
  /** `notes`: the most characters of the notes shown, 0 when they are left out. */
  type Candidate = { keep: number; limits: ObservationLimits | undefined; previous: boolean; cut?: boolean; plan: boolean; notes: number; earlierSteps?: number; earlierKept?: number; endedShot?: boolean; firstShot?: boolean; ended?: boolean; waits?: number; drawn?: boolean };
  const scrub = input.scrub ?? ((t: string) => t);
  const lastPlan = input.lastPlan ? cutText(scrub(input.lastPlan), PLAN_MAX_CHARS) : undefined;
  const notes = input.notes ? scrub(input.notes) : undefined;
  const whole = NOTES_MAX_CHARS;
  const candidates: Candidate[] = keeps.map((keep) => ({ keep, limits: input.limits, previous: true, plan: true, notes: whole }));
  if (lastPlan) candidates.push({ keep: smallest, limits: input.limits, previous: true, plan: false, notes: whole });
  const trims = trimmedLimits(input.limits, PLANNER_ELEMENTS);
  for (const limits of trims) candidates.push({ keep: smallest, limits, previous: true, plan: false, notes: whole });
  const leanest = trims[trims.length - 1] ?? input.limits;
  if (input.previousObservation) candidates.push({ keep: smallest, limits: leanest, previous: false, plan: false, notes: whole });
  const shortTurns = turns.map((t) => shortenTurn(t, input.scrub));
  const tail = Math.max(0, turns.length - smallest);
  const shortened = shortTurns.filter((t, i) => i >= tail && t !== turns[i]).length;
  if (shortened) candidates.push({ keep: smallest, limits: leanest, previous: false, cut: true, plan: false, notes: whole });
  /** The leanest prompt so far, which the candidates below narrow further. */
  const lean: Candidate = { keep: smallest, limits: leanest, previous: false, cut: true, plan: false, notes: whole };
  if (input.ended) {
    // The screen after a check's own first wait, kept besides the end screen, loses its screenshot before both.
    if (input.ended.first) {
      lean.firstShot = false;
      candidates.push({ ...lean });
    }
    lean.endedShot = false;
    candidates.push({ ...lean });
  }
  // Older screens seen while waiting go before what earlier steps were told or kept.
  const waits = input.ended?.waits?.length ?? 0;
  if (waits > 1) {
    lean.waits = 1;
    candidates.push({ ...lean });
  }
  if (input.earlier?.steps.length) {
    lean.earlierSteps = 0;
    candidates.push({ ...lean });
  }
  // The notes go last: without them, what the planner read on earlier screens is gone.
  if (notes) {
    for (const max of NOTES_CUTS) if (notes.length > max) candidates.push({ ...lean, notes: max });
    lean.notes = 0;
    candidates.push({ ...lean });
  }
  const earlierKept = input.earlier ? input.earlier.kept.reduce((n, e) => n + scrub(e.text).length + 1, 0) : 0;
  if (earlierKept) {
    for (const max of NOTES_CUTS) if (earlierKept > max) candidates.push({ ...lean, earlierKept: max });
    candidates.push({ ...lean, earlierKept: 0 });
  }
  // Then the newest of them; last of all the rest: a check then judges the current screen, as a step
  // without them does.
  if (waits) candidates.push({ ...candidates[candidates.length - 1]!, waits: 0 });
  if (input.ended) candidates.push({ ...candidates[candidates.length - 1]!, ended: false });
  // Screenshots that may only show an animation (see ActionScreens.drawn) go before anything else does.
  if (input.ended?.drawn?.length) candidates.splice(1, candidates.length, ...candidates.map((c) => ({ ...c, drawn: false })));
  let tokens = 0;
  /** Screenshots in the first message tried, which has all there is to show. */
  let full = 0;
  for (const [i, c] of candidates.entries()) {
    const h = compactHistory(c.cut ? shortTurns : turns, c.keep);
    const earlier: EarlierSteps | undefined = input.earlier
      ? trimEarlier(input.earlier, scrub, c.earlierSteps ?? EARLIER_STEPS_MAX_CHARS, c.earlierKept ?? EARLIER_KEPT_MAX_CHARS)
      : undefined;
    const value: PlannerFitted = {
      history: h.recent,
      historyStart: h.start,
      ...(h.summary ? { historySummary: h.summary } : {}),
      ...(c.limits ? { limits: c.limits } : {}),
      ...(c.previous && input.previousObservation ? { previousObservation: input.previousObservation } : {}),
      ...(input.ended && c.ended !== false ? {
        ended: { ...input.ended, ...(c.waits === undefined ? {} : { waits: newest(input.ended.waits, c.waits) }), ...(c.drawn === false ? { drawn: [] } : {}) },
        ...(c.endedShot === false ? { endedScreenshot: false } : {}),
        ...(c.firstShot === false ? { firstScreenshot: false } : {}),
      } : {}),
      ...(c.plan && lastPlan ? { lastPlan } : {}),
      ...(notes && c.notes ? { notes: cutText(notes, c.notes) } : {}),
      ...(earlier && (earlier.steps.length || earlier.kept.length) ? { earlier } : {}),
    };
    const message: PlannerPromptInput = { ...input, ...value };
    if (!value.previousObservation) delete message.previousObservation;
    if (!value.lastPlan) delete message.lastPlan;
    if (!value.notes) delete message.notes;
    if (!value.earlier) delete message.earlier;
    if (!value.ended) delete message.ended;
    delete message.stayed;
    const parts = plannerMessage(message);
    const shots = parts.filter((p) => p.type === 'image').length;
    if (i === 0) full = shots;
    tokens = estimatePrompt(system, parts, schema, ctx?.imageTokens);
    if (tokens <= budget) {
      // The list of a screen still on display, which the current screenshot shows, takes only room that
      // is left: nothing else goes for it.
      if (input.stayed) {
        const fuller = estimatePrompt(system, plannerMessage({ ...message, stayed: true }), schema, ctx?.imageTokens);
        if (fuller <= budget) {
          value.stayed = true;
          tokens = fuller;
        }
      }
      if (i === 0) return { ok: true, value, tokens };
      const reduced: ContextReduction = {
        tokens,
        budget,
        summarised: turns.length - h.recent.length,
        kept: h.recent.length,
        ...(c.limits !== input.limits && c.limits?.maxElements !== undefined ? { maxElements: c.limits.maxElements } : {}),
        // Counted, not told from what went: a previous screenshot said on another's heading takes none with it.
        ...(shots < full ? { droppedScreenshot: true } : {}),
        ...(c.cut && shortened ? { shortened } : {}),
        ...(lastPlan && !c.plan ? { droppedPlan: true } : {}),
        ...(notes && !c.notes ? { droppedNotes: true } : notes && c.notes < whole && notes.length > c.notes ? { notesCutTo: c.notes } : {}),
        ...(c.earlierSteps === 0 ? { droppedEarlierSteps: true } : {}),
        ...(c.earlierKept === 0 ? { droppedEarlierKept: true } : c.earlierKept !== undefined ? { earlierKeptCutTo: c.earlierKept } : {}),
        ...(c.ended === false && waits ? { droppedWaitScreens: waits } : c.waits !== undefined ? { droppedWaitScreens: waits - c.waits } : {}),
      };
      return { ok: true, value, tokens, reduced };
    }
  }
  const steps = [
    'compacting history',
    ...(lastPlan ? ['leaving out the planner\'s plan'] : []),
    'trimming elements',
    'dropping the previous screenshot',
    'cutting long history lines',
    ...(notes ? ['leaving out the planner\'s notes'] : []),
  ];
  return {
    ok: false,
    tokens,
    budget,
    reason: `planner prompt is over the context budget: about ${tokens} tokens after ${steps.slice(0, -1).join(', ')} and ${steps[steps.length - 1]}, ${budgetNote(budget)}`,
  };
}

export type GrounderPromptInput = Omit<GroundInput, 'llm' | 'signal'>;
export type GrounderFitted = Pick<GroundInput, 'limits'>;

/**
 * Fit a grounder prompt to the budget: its element list trimmed (halving down to MIN_ELEMENTS)
 * until the estimate fits. The screenshot is kept (visual grounding needs it). When even the
 * smallest list does not fit, returns `ok: false` and the caller must not send the prompt.
 */
export function fitGrounderPrompt(input: GrounderPromptInput, ctx?: ContextOptions): Fit<GrounderFitted> {
  const budget = budgetOf(ctx);
  const system = grounderSystemPrompt(input.platform);
  const candidates = [input.limits, ...trimmedLimits(input.limits, GROUNDER_ELEMENTS)];
  let tokens = 0;
  for (const [i, limits] of candidates.entries()) {
    const value: GrounderFitted = limits ? { limits } : {};
    // The refined per-call schema has the same JSON schema as GrounderReply.
    tokens = estimatePrompt(system, grounderMessage({ ...input, ...value }).content, GrounderReply, ctx?.imageTokens);
    if (tokens <= budget) {
      if (i === 0) return { ok: true, value, tokens };
      return { ok: true, value, tokens, reduced: { tokens, budget, ...(limits?.maxElements !== undefined ? { maxElements: limits.maxElements } : {}) } };
    }
  }
  return { ok: false, tokens, budget, reason: `grounder prompt is over the context budget: about ${tokens} tokens after trimming elements, ${budgetNote(budget)}` };
}

/** The newest `max` of the screens. */
const newest = (screens: readonly Observation[] | undefined, max: number): Observation[] => (max ? (screens ?? []).slice(-max) : []);

export type VerifierPromptInput = Omit<VerifyInput, 'llm' | 'signal' | 'finishedScreenshot' | 'firstScreenshot' | 'waitScreenshot' | 'beforeScreenshot'> & {
  /** The one of `drawn` that is the screen the action ended on: it keeps its screenshot as `finished` does. */
  drawnEnd?: Observation;
};
export type VerifierFitted = Pick<VerifyInput, 'limits' | 'finishedScreenshot' | 'firstScreenshot' | 'earlier' | 'waits' | 'waitScreenshot' | 'drawn' | 'beforeScreenshot'>;

/**
 * Fit a verifier prompt to the budget. Its history is already capped (VERIFIER_HISTORY_LINES), so
 * only the element lists are trimmed, then the finished screenshot is left out (its element list
 * stays), then the earlier steps' text, then what they kept (cut to each of NOTES_CUTS, then left out).
 * `earlier` is always in the value when the input has it, so spreading the value over the input
 * replaces it. When even that does not fit, returns `ok: false`.
 */
export function fitVerifierPrompt(input: VerifierPromptInput, ctx?: ContextOptions): Fit<VerifierFitted> {
  const budget = budgetOf(ctx);
  const system = verifierSystemPrompt(input.platform);
  const trims = trimmedLimits(input.limits, VERIFIER_ELEMENTS);
  type Candidate = { limits: ObservationLimits | undefined; shot: boolean; earlierSteps?: number; earlierKept?: number; waits?: number; waitShot?: boolean; firstShot?: boolean; drawn?: boolean };
  const candidates: Candidate[] = [{ limits: input.limits, shot: true }, ...trims.map((limits) => ({ limits, shot: true }))];
  // The screen after a check's own first wait loses its screenshot first, then the newest one seen while
  // waiting, both before the screen the action ended on does.
  const waits = input.waits?.length ?? 0;
  const least: Candidate = { limits: trims[trims.length - 1] ?? input.limits, shot: true, ...(input.first ? { firstShot: false } : {}) };
  if (input.first) candidates.push({ ...least });
  const tight: Candidate = { ...least, ...(waits ? { waitShot: false } : {}) };
  if (waits) candidates.push({ ...tight });
  const end = input.drawnEnd && input.drawn?.includes(input.drawnEnd) ? input.drawnEnd : undefined;
  if (input.finished || end) candidates.push({ ...tight, shot: false });
  const scrub = input.scrub ?? ((t: string) => t);
  const lean: Candidate = { ...candidates[candidates.length - 1]! };
  // Older screens seen while waiting go before what earlier steps were told or kept.
  if (waits > 1) {
    lean.waits = 1;
    candidates.push({ ...lean });
  }
  if (input.earlier?.steps.length) {
    lean.earlierSteps = 0;
    candidates.push({ ...lean });
  }
  const earlierKept = input.earlier ? input.earlier.kept.reduce((n, e) => n + scrub(e.text).length + 1, 0) : 0;
  if (earlierKept) {
    for (const max of NOTES_CUTS) if (earlierKept > max) candidates.push({ ...lean, earlierKept: max });
    candidates.push({ ...lean, earlierKept: 0 });
  }
  // Last of all the newest of them goes, rather than the check ending as an error.
  if (waits) candidates.push({ ...candidates[candidates.length - 1]!, waits: 0 });
  // Screenshots that may only show an animation (see VerifyInput.drawn) go before anything else does.
  if (input.drawn?.length) candidates.splice(1, candidates.length, ...candidates.map((c) => ({ ...c, drawn: false })));
  let tokens = 0;
  for (const [i, c] of candidates.entries()) {
    const value: VerifierFitted = {
      ...(c.waits !== undefined ? { waits: newest(input.waits, c.waits) } : {}),
      ...(c.limits ? { limits: c.limits } : {}),
      ...(c.shot ? {} : { finishedScreenshot: false }),
      ...(c.waitShot === false ? { waitScreenshot: false } : {}),
      ...(c.firstShot === false ? { firstScreenshot: false } : {}),
      // Of the drawn screenshots the end screen's stays; the one from before, only there to compare, goes too.
      ...(c.drawn === false ? (end && c.shot ? { drawn: [end], beforeScreenshot: false } : { drawn: [] }) : {}),
      ...(input.earlier ? { earlier: trimEarlier(input.earlier, scrub, c.earlierSteps ?? EARLIER_STEPS_MAX_CHARS, c.earlierKept ?? EARLIER_KEPT_MAX_CHARS) } : {}),
    };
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
          ...(c.shot && c.waitShot !== false && c.firstShot !== false && c.drawn !== false ? {} : { droppedScreenshot: true }),
          ...(c.waits !== undefined ? { droppedWaitScreens: waits - c.waits } : {}),
          ...(c.earlierSteps === 0 ? { droppedEarlierSteps: true } : {}),
          ...(c.earlierKept === 0 ? { droppedEarlierKept: true } : c.earlierKept !== undefined ? { earlierKeptCutTo: c.earlierKept } : {}),
        },
      };
    }
  }
  return { ok: false, tokens, budget, reason: `verifier prompt is over the context budget: about ${tokens} tokens after trimming elements and dropping the finished screenshot, ${budgetNote(budget)}` };
}
