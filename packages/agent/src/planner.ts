// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by appolo-run.
// Source: packages/goal-executor/src/ai/AIAgent.ts (planner call) and src/ai/schemas.ts (PLANNER_SCHEMA).
// Changes: one Zod schema produces both the validator and the JSON schema in the prompt (finalrun kept the
// prompt and schema in sync by hand); calls go through LlmClient with role `planner` and an AbortSignal.
import { z } from 'zod';
import { toProviderJsonSchema, type LlmClient, type MessagePart, type Usage } from '@appolo/providers';
import type { Observation, Platform } from '@appolo/devices';
import { ActionIntent, actionCatalog } from './intents.js';
import { formatObservation, type ObservationLimits, type Scrub } from './observation.js';
import { renderPrompt } from './prompts.js';

/** The one structured-call method the planner and grounder need; a fake can implement it. */
export type StructuredLlm = Pick<LlmClient, 'generateStructured'>;

const reason = z.string().refine((v) => v.trim().length > 0, 'reason must not be empty');

export const PlannerDecision = z.object({
  plan: z.string().describe('Progress through the goal: [✓ done] [→ current] [○ upcoming].'),
  think: z.string().describe('Reasoning for this turn, including "Attempt N of M on <element>" when retrying.'),
  decision: z.union([
    z.object({ status: z.literal('act'), action: ActionIntent }).describe('Perform one action.'),
    z.object({ status: z.literal('done'), reason: reason.describe('Visual evidence that the whole goal is achieved.') }).describe('Goal achieved.'),
    z
      .object({
        status: z.literal('failed'),
        reason: reason.describe('Expected: ... Actual: ...'),
        severity: z.enum(['critical', 'major', 'minor']).optional(),
      })
      .describe('Goal cannot be achieved, or a bug was found.'),
  ]),
});
export type PlannerDecision = z.infer<typeof PlannerDecision>;

export interface PlanInput {
  llm: StructuredLlm;
  goal: string;
  /** One line per earlier action of this step, oldest first, including any error. */
  history?: readonly string[];
  observation: Observation;
  /** The screen before the last action, so the model can judge whether it registered. */
  previousObservation?: Observation;
  platform?: Platform;
  signal: AbortSignal;
  /** Replaces secret values with their placeholders before anything reaches the prompt. */
  scrub?: Scrub;
  limits?: ObservationLimits;
  testId?: string;
  step?: string;
}

export interface PlanResult {
  decision: PlannerDecision;
  modelId: string;
  usage: Usage;
  attempts: number;
}

const systemPrompts = new Map<string, string>();

/** System prompt: the ported planner prompt with the action catalog and JSON schema generated from Zod. */
export function plannerSystemPrompt(platform?: Platform): string {
  const name = platform === 'ios' ? 'iOS' : platform === 'android' ? 'Android' : 'mobile';
  let prompt = systemPrompts.get(name);
  if (prompt === undefined) {
    prompt = renderPrompt('planner', {
      platform: name,
      actions: actionCatalog(),
      output_schema: JSON.stringify(toProviderJsonSchema(PlannerDecision)),
    });
    systemPrompts.set(name, prompt);
  }
  return prompt;
}

/** The user message: goal, history, previous and current screens. */
export function plannerMessage(input: Omit<PlanInput, 'llm' | 'signal'>): MessagePart[] {
  const scrub = input.scrub ?? ((t: string) => t);
  const history = input.history?.length ? input.history.map((h, i) => `${i + 1}. ${scrub(h)}`).join('\n') : '(none: this is the first turn)';
  const current = formatObservation(input.observation, {
    mode: 'planner',
    ...(input.scrub ? { scrub: input.scrub } : {}),
    ...(input.limits ? { limits: input.limits } : {}),
    ...(input.platform ? { platform: input.platform } : {}),
  });
  const parts: MessagePart[] = [{ type: 'text', text: `Goal:\n${scrub(input.goal)}\n\nHistory:\n${history}` }];
  if (input.previousObservation) {
    parts.push({ type: 'text', text: 'Previous screenshot (before your last action):' });
    parts.push(formatObservation(input.previousObservation, { mode: 'planner' }).image);
  }
  parts.push({ type: 'text', text: `Current screen:\n${current.text}\n\nCurrent screenshot:` });
  parts.push(current.image);
  return parts;
}

/** Ask the planner for the next action, or a done/failed verdict. Invalid output throws (after the providers repair retry). */
export async function plan(input: PlanInput): Promise<PlanResult> {
  const res = await input.llm.generateStructured({
    role: 'planner',
    system: plannerSystemPrompt(input.platform),
    messages: [{ role: 'user', content: plannerMessage(input) }],
    schema: PlannerDecision,
    schemaName: 'planner_decision',
    signal: input.signal,
    ...(input.testId !== undefined ? { testId: input.testId } : {}),
    ...(input.step !== undefined ? { step: input.step } : {}),
  });
  return { decision: res.value, modelId: res.modelId, usage: res.usage, attempts: res.attempts };
}
