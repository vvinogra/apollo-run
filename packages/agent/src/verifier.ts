// Independent verifier for the pro profile: a separate model call, on role `verifier`, judges from the final
// screen alone whether the step's goal (and expected outcome) holds. It never sees the planner's reasoning or
// verdict, only the goal, a short scrubbed action history and the final observation, so a planner that wrongly
// claims success is caught (the "verifier model" idea of google/artemis, Apache-2.0, re-implemented here;
// no code copied). Modified by appolo-run.
import { z } from 'zod';
import type { MessagePart, Usage } from '@appolo/providers';
import type { Observation, Platform } from '@appolo/devices';
import { formatObservation, type ObservationLimits, type Scrub } from './observation.js';
import type { StructuredLlm } from './planner.js';
import { renderPrompt } from './prompts.js';

const nonEmpty = z.string().refine((v) => v.trim().length > 0, 'must not be empty');

/** Evidence first, so the verdict is written after the model has described the screen. */
export const VerifierVerdict = z.object({
  evidence: z.string().describe('What the final screen shows that bears on the goal and expected outcome.'),
  verdict: z.enum(['pass', 'fail']).describe('pass only when the screen clearly shows the goal achieved.'),
  reason: nonEmpty.describe('Expected: ... Actual: ... (one or two sentences).'),
});
export type VerifierVerdict = z.infer<typeof VerifierVerdict>;

/** Most history lines shown to the verifier: the latest ones. */
export const VERIFIER_HISTORY_LINES = 10;

export interface VerifyInput {
  llm: StructuredLlm;
  /** The step text. */
  goal: string;
  /** The outcome the test expects after the step, when it states one apart from the goal. */
  expected?: string;
  /** The final screen, after stabilisation. */
  observation: Observation;
  /** What was done in this step (one line per action), oldest first. Never the planner's reasoning. */
  history?: readonly string[];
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
  reason: string;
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
 * The user message: goal, expected outcome, the last actions and the final screen. The element list
 * uses the grounder's filter (every visible element with text), not the planner's (interactive only),
 * so a plain error message on screen is listed too.
 */
export function verifierMessage(input: Omit<VerifyInput, 'llm' | 'signal'>): MessagePart[] {
  const scrub = input.scrub ?? ((t: string) => t);
  const lines = input.history ?? [];
  const shown = lines.slice(-VERIFIER_HISTORY_LINES);
  const skipped = lines.length - shown.length;
  const history = shown.length
    ? [...(skipped > 0 ? [`(${skipped} earlier actions not shown)`] : []), ...shown.map((h, i) => `${skipped + i + 1}. ${scrub(h)}`)].join('\n')
    : '(none)';
  const expected = input.expected?.trim() ? scrub(input.expected) : '(none given: judge the goal itself, including any "verify" conditions in it)';
  const screen = formatObservation(input.observation, {
    mode: 'grounder',
    scrub,
    ...(input.limits ? { limits: input.limits } : {}),
    ...(input.platform ? { platform: input.platform } : {}),
  });
  return [
    { type: 'text', text: `Goal:\n${scrub(input.goal)}\n\nExpected outcome:\n${expected}\n\nActions taken:\n${history}\n\nFinal screen:\n${screen.text}\n\nFinal screenshot:` },
    screen.image,
  ];
}

/**
 * Judge the final screen against the goal with the `verifier` role. Invalid output throws (after the
 * providers repair retry), as does any provider error; an LlmError carries the usage already charged.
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
  return { verdict: v.verdict, reason: v.reason, evidence: v.evidence, modelId: res.modelId, usage: res.usage, attempts: res.attempts };
}
