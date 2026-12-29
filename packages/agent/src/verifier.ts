// Independent verifier for the pro profile: a separate model call, on role `verifier`, judges from the screens
// alone whether the step's goal (and expected outcome) holds. It never sees the planner's reasoning, verdict or
// any planner-written text, only the goal, a structured action history and the screens, so a planner that wrongly
// claims success is caught.
import { z } from 'zod';
import type { MessagePart, Usage } from '@apollo-run/providers';
import type { Observation, Platform } from '@apollo-run/devices';
import type { ActionIntentType } from './intents.js';
import { DEFAULT_PLANNER_EDITABLE_CHARS, formatObservation, shortRole, type ObservationLimits, type Scrub } from './observation.js';
import { earlierSections, type EarlierSteps, type StructuredLlm, screenNotes } from './planner.js';
import { renderPrompt } from './prompts.js';

const nonEmpty = z.string().refine((v) => v.trim().length > 0, 'must not be empty');

/** Evidence first, so the verdict is written after the model has described the screen. */
export const VerifierVerdict = z.object({
  evidence: z.string().describe('What the screens show that bears on the goal and expected outcome, and on which screen.'),
  verdict: z.enum(['pass', 'fail']).describe('pass only when the screen clearly shows the goal achieved.'),
  reason: nonEmpty.describe('Expected: ... Actual: ... (one or two sentences).'),
});
export type VerifierVerdict = z.infer<typeof VerifierVerdict>;

/** Most history lines shown to the verifier: the latest ones. */
export const VERIFIER_HISTORY_LINES = 10;

/**
 * One action of the step as the verifier sees it, built by the loop from what it did, never from
 * planner-written text: no target description, no typed text, no loop-control hints.
 * `FAILED`: the action could not be located, validated or performed. `screen unchanged`: it ran and
 * the screen did not change.
 */
export interface VerifierAction {
  type: ActionIntentType;
  /**
   * The grounded element the action was performed on, when there was one. Its role only: an element
   * index refers to the screen the action was grounded on, not to any screen the verifier is shown.
   */
  target?: { role: string };
  outcome: 'ok' | 'FAILED' | 'screen unchanged';
}

/**
 * A device role reduced to a short class-like name: the app controls it, so nothing but name characters.
 * Stripped and cut first, then scrubbed: stripping after the scrub could put a secret back together
 * (`ab cd` -> `abcd`), and cutting after it could leave half a placeholder or half a secret.
 */
const safeRole = (role: string, scrub: Scrub): string => scrub(shortRole(role).replace(/[^\w.$-]/g, '').slice(0, 40)) || 'element';

/** `tap on a Button -> ok`. */
export function verifierActionLine(a: VerifierAction, scrub: Scrub = (t) => t): string {
  const on = a.target ? ` on a ${safeRole(a.target.role, scrub)}` : '';
  return scrub(`${a.type}${on} -> ${a.outcome}`);
}

export interface VerifyInput {
  llm: StructuredLlm;
  /** The step text. */
  goal: string;
  /** The outcome the test expects after the step, when it states one apart from the goal. */
  expected?: string;
  /** What the earlier steps of the test were told to do and kept (never anything of this step's planner). */
  earlier?: EarlierSteps;
  /** The screen now: the final screen, observed again after stabilisation. */
  observation: Observation;
  /**
   * The screen the step's last device action produced, given only when that action changed the screen
   * and this screen differs from the screen now. A short-lived message (a toast, a snackbar) may be
   * visible there and gone from the screen now.
   */
  finished?: Observation;
  /**
   * Whether `finished` is shown with its screenshot (default true). False: its element list only,
   * which the context budget falls back to when the prompt would not fit otherwise.
   */
  finishedScreenshot?: boolean;
  /**
   * The screen just before the step's last device action, when an action ran. Sent as an element list
   * only (no screenshot), so the verifier can tell which messages are new: a toast already there before
   * the action is no evidence that the action worked.
   */
  before?: Observation;
  /**
   * Screens seen while waiting since the last device action, oldest first, that say what neither `before`,
   * `finished` nor the screen now does. In a step that only checks, that action is the step before's.
   */
  waits?: readonly Observation[];
  /** Whether the newest of `waits` is shown with its screenshot (default true); the others are lists only. */
  waitScreenshot?: boolean;
  /**
   * Screens from after the last action that list no new element and differ only in pixels, sent as screenshots;
   * `before` is then sent with its screenshot too, so a message drawn on both is known to be old.
   */
  drawn?: readonly Observation[];
  /** Whether `before` is sent with its screenshot when `drawn` is given (default true). */
  beforeScreenshot?: boolean;
  /** The screen after a check's own first wait, when an earlier step's waits came before it (ActionScreens.first). */
  first?: Observation;
  /** With `first`: how many of `waits`, the newest ones, were seen after it (ActionScreens.sinceFirst). */
  sinceFirst?: number;
  /** Screens above that the app came back to after ones listed below them (ActionScreens.again). */
  again?: readonly Observation[];
  /** Whether `first` is shown with its screenshot (default true). */
  firstScreenshot?: boolean;
  /** What was done in this step, oldest first. Structured: never planner-written text. */
  history?: readonly VerifierAction[];
  platform?: Platform;
  signal: AbortSignal;
  /** Replaces secret values with their placeholders before anything reaches the prompt. */
  scrub?: Scrub;
  limits?: ObservationLimits;
  testId?: string;
  step?: string;
}

export interface VerifyResult {
  verdict: 'pass' | 'fail';
  /** Scrubbed with the input's scrub. */
  reason: string;
  /** Scrubbed with the input's scrub. */
  evidence: string;
  modelId: string;
  usage: Usage;
  attempts: number;
}

const systemPrompts = new Map<string, string>();

export function verifierSystemPrompt(platform?: Platform): string {
  const name = platform === 'ios' ? 'iOS' : platform === 'android' ? 'Android' : 'mobile';
  let prompt = systemPrompts.get(name);
  if (prompt === undefined) {
    // The JSON schema is not in the prompt: the providers send it (natively or appended to the system prompt).
    prompt = renderPrompt('verifier', { platform: name });
    systemPrompts.set(name, prompt);
  }
  return prompt;
}

/**
 * The user message: goal, expected outcome, the earlier steps and what they kept, the last actions and the screens: the one before the last
 * action (element list only, when given), the one that action produced (when given), those seen while
 * waiting since (element lists; the newest with its screenshot) and the screen now, in that order. The
 * element lists use the grounder's filter (every visible element with text), not the planner's
 * (interactive only), so a plain error or success message on screen is listed too.
 */
export function verifierMessage(input: Omit<VerifyInput, 'llm' | 'signal'>): MessagePart[] {
  const scrub = input.scrub ?? ((t: string) => t);
  const lines = input.history ?? [];
  const shown = lines.slice(-VERIFIER_HISTORY_LINES);
  const skipped = lines.length - shown.length;
  const history = shown.length
    ? [...(skipped > 0 ? [`(${skipped} earlier actions not shown)`] : []), ...shown.map((h, i) => scrub(`${skipped + i + 1}. ${verifierActionLine(h, scrub)}`))].join('\n')
    : '(none)';
  const expected = input.expected?.trim() ? scrub(input.expected) : '(none given: judge the goal itself, including any "verify" conditions in it)';
  // Every screen shows an editable field's whole text like the planner's list, so a note the
  // planner read there can be checked; the context fit trims all of them together.
  const format = (obs: Observation) => formatObservation(obs, {
    mode: 'grounder',
    scrub,
    limits: { ...input.limits, maxEditableChars: input.limits?.maxEditableChars ?? DEFAULT_PLANNER_EDITABLE_CHARS },
    ...(input.platform ? { platform: input.platform } : {}),
  });
  const noted = screenNotes(input.again ?? []);
  const now = format(input.observation);
  const before = input.before ? format(input.before) : undefined;
  const drawn = input.drawn ?? [];
  const compare = drawn.length > 0 && input.beforeScreenshot !== false;
  const earlier = earlierSections(input.earlier, scrub).map((section) => `\n\n${section}`).join('');
  const head = `Goal:\n${scrub(input.goal)}\n\nExpected outcome:\n${expected}${earlier}\n\nActions taken:\n${history}`;
  const parts: MessagePart[] = [];
  let text = head;
  const paragraph = (p: string): void => { text = text ? `${text}\n\n${p}` : p; };
  const picture = (image: MessagePart): void => { parts.push({ type: 'text', text }, image); text = ''; };
  if (before) {
    paragraph(`Screen before the last action${noted(input.before!, `element list only${compare ? '' : ', no screenshot'}`)}:\n${before.text}`);
    if (compare) {
      paragraph('Screenshot before the last action:');
      picture(before.image);
    }
  }
  const earlierScreen = (obs: Observation, when: string, shot: boolean): void => {
    const shown = format(obs);
    // As in the planner's message: a list that is the one from before is not said again.
    const list = shown.text === before?.text ? '(the same element list as the screen before the last action)' : shown.text;
    if (!shot) return paragraph(`Screen ${when}${noted(obs, 'element list only, no screenshot')}:\n${list}`);
    paragraph(`Screen ${when}${noted(obs)}:\n${list}\n\nScreenshot ${when}:`);
    picture(shown.image);
  };
  if (input.finished) earlierScreen(input.finished, 'when the agent finished', input.finishedScreenshot !== false);
  const ownFirst = (): void => {
    if (!input.first) return;
    const seen = format(input.first);
    const shot = input.firstScreenshot !== false;
    // Not said twice, as in the planner's message.
    const listsNew = ![input.before, input.finished, ...(input.waits ?? []), input.observation].some((o) => o && format(o).text === seen.text);
    if (listsNew) earlierScreen(input.first, 'after the first wait of this check', shot);
    else if (shot) {
      paragraph('Screenshot after the first wait of this check, which lists no new element:');
      picture(seen.image);
    }
  };
  const waits = input.waits ?? [];
  // Where it was seen: the screens read as oldest first.
  const firstAt = Math.max(0, waits.length - (input.sinceFirst ?? 0));
  waits.forEach((obs, i) => {
    if (i === firstAt) ownFirst();
    earlierScreen(obs, 'seen while waiting', input.waitScreenshot !== false && i === waits.length - 1);
  });
  if (firstAt === waits.length) ownFirst();
  for (const obs of drawn) {
    // Shown above with its element list.
    if (obs === input.finished || obs === input.first) continue;
    paragraph('Screenshot from after the last action, which lists no new element:');
    picture(format(obs).image);
  }
  paragraph(`Screen now:\n${now.text}\n\nScreenshot now:`);
  picture(now.image);
  return parts;
}

/**
 * Judge the screens against the goal with the `verifier` role. Invalid output throws (after the
 * providers repair retry), as does any provider error; an LlmError carries the usage already charged.
 * The returned reason and evidence went through `scrub`.
 */
export async function verify(input: VerifyInput): Promise<VerifyResult> {
  const res = await input.llm.generateStructured({
    role: 'verifier',
    system: verifierSystemPrompt(input.platform),
    messages: [{ role: 'user', content: verifierMessage(input) }],
    schema: VerifierVerdict,
    schemaName: 'verifier_verdict',
    signal: input.signal,
    ...(input.testId !== undefined ? { testId: input.testId } : {}),
    ...(input.step !== undefined ? { step: input.step } : {}),
  });
  const v = res.value;
  const scrub = input.scrub ?? ((t: string) => t);
  return { verdict: v.verdict, reason: scrub(v.reason), evidence: scrub(v.evidence), modelId: res.modelId, usage: res.usage, attempts: res.attempts };
}
