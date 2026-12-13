// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by appolo-run.
// Source: packages/goal-executor/src/ai/AIAgent.ts (grounder and visual grounder calls) and src/ai/schemas.ts.
// Changes: one call returns either an element index or a normalised 0-1000 point (google/artemis style),
// validated by one Zod schema whose JSON schema the providers send; LlmClient role `grounder`.
import { z } from 'zod';
import type { MessagePart, Usage } from '@appolo/providers';
import type { Observation, Platform, Point, UiNode } from '@appolo/devices';
import type { ActionIntentType, TargetRef } from './intents.js';
import { formatObservation, onScreen, screenSize, type ObservationLimits, type Scrub } from './observation.js';
import { centerOf, GroundingError, NORMALIZED_MAX, normalizedToPoint, resolveIndex } from './grounding-converter.js';
import type { StructuredLlm } from './planner.js';
import { renderPrompt } from './prompts.js';

const normalized = (axis: string) =>
  z.number().refine((v) => Number.isFinite(v) && v >= 0 && v <= NORMALIZED_MAX, `${axis} must be between 0 and ${NORMALIZED_MAX}`);

export const GrounderReply = z.object({
  reason: z.string().describe('Why this is the described element, or why it was not found.'),
  result: z.union([
    z.object({ status: z.literal('index'), index: z.number().describe('Index of a listed element.') }).describe('Element found in the list.'),
    z
      .object({ status: z.literal('point'), x: normalized('x').describe('0-1000, left to right'), y: normalized('y').describe('0-1000, top to bottom') })
      .describe('Visible in the screenshot but not listed: its center, normalised to 0-1000.'),
    z.object({ status: z.literal('not_found') }).describe('Not visible on screen.'),
  ]),
});
export type GrounderReply = z.infer<typeof GrounderReply>;

/**
 * GrounderReply restricted to the indices listed in this call. An unlisted index then fails
 * validation, so the providers repair retry gets a chance to fix it before it becomes an error.
 * The refinement is not part of the JSON schema, which stays the same for every call.
 */
export function grounderReplyFor(listed: ReadonlyMap<number, UiNode>) {
  return GrounderReply.refine((r) => r.result.status !== 'index' || listed.has(r.result.index), {
    message: listed.size
      ? `result.index must be one of the listed element indices: ${[...listed.keys()].join(', ')}`
      : 'no elements are listed: answer with a point or not_found',
    path: ['result', 'index'],
  });
}

export interface GroundingIntent extends Omit<TargetRef, 'index'> {
  /** The planner's index guess; passed on only when the grounder lists that index too. */
  index?: number | null;
  /** The action the target is for, as context for the model. */
  action?: ActionIntentType;
}

export type Grounding =
  | { kind: 'element'; point: Point; index: number; node: UiNode; reason: string }
  | { kind: 'point'; point: Point; normalized: { x: number; y: number }; reason: string }
  | { kind: 'not_found'; reason: string };

export interface GroundInput {
  llm: StructuredLlm;
  intent: GroundingIntent;
  observation: Observation;
  platform?: Platform;
  signal: AbortSignal;
  scrub?: Scrub;
  limits?: ObservationLimits;
  testId?: string;
  step?: string;
}

export type GroundResult = Grounding & { modelId: string; usage: Usage; attempts: number };

const systemPrompts = new Map<string, string>();

export function grounderSystemPrompt(platform?: Platform): string {
  const name = platform === 'ios' ? 'iOS' : platform === 'android' ? 'Android' : 'mobile';
  let prompt = systemPrompts.get(name);
  if (prompt === undefined) {
    // The JSON schema is not in the prompt: the providers send it (natively or appended to the system prompt).
    prompt = renderPrompt('grounder', { platform: name });
    systemPrompts.set(name, prompt);
  }
  return prompt;
}

/**
 * Turn a validated reply into a device point. An index must be one that was listed to the model,
 * and its center must lie on the screen when the screen size is known; a visual answer is scaled
 * with the observation's screen size.
 */
export function toGrounding(reply: GrounderReply, observation: Observation, listed: ReadonlyMap<number, UiNode>): Grounding {
  const r = reply.result;
  if (r.status === 'not_found') return { kind: 'not_found', reason: reply.reason };
  if (r.status === 'index') {
    const node = resolveIndex(r.index, listed);
    const point = centerOf(node);
    const screen = screenSize(observation);
    if (screen && !onScreen({ ...node, bounds: { ...point, width: 1, height: 1 } }, screen)) {
      throw new GroundingError('off-screen', `element [${node.index}] center (${point.x},${point.y}) is outside the ${screen.width}x${screen.height} screen`);
    }
    return { kind: 'element', point, index: node.index, node, reason: reply.reason };
  }
  const screen = screenSize(observation);
  if (!screen) throw new GroundingError('no-screen-size', 'visual grounding needs the screen size and the observation has none');
  return { kind: 'point', point: normalizedToPoint(r, screen), normalized: { x: r.x, y: r.y }, reason: reply.reason };
}

/** Locate the target: element index first, normalised visual point when it is not listed. */
export async function ground(input: GroundInput): Promise<GroundResult> {
  const scrub = input.scrub ?? ((t: string) => t);
  const obs = formatObservation(input.observation, {
    mode: 'grounder',
    scrub,
    ...(input.limits ? { limits: input.limits } : {}),
    ...(input.platform ? { platform: input.platform } : {}),
  });
  const target = [
    `Target: ${scrub(input.intent.description)}`,
    input.intent.action ? `For action: ${input.intent.action}` : undefined,
    // A guess the grounder cannot see in its own list would only mislead it.
    input.intent.index != null && obs.listed.has(input.intent.index) ? `Planner's index guess: ${input.intent.index}` : undefined,
  ].filter(Boolean).join('\n');
  const content: MessagePart[] = [{ type: 'text', text: `${target}\n\n${obs.text}\n\nScreenshot:` }, obs.image];
  const res = await input.llm.generateStructured({
    role: 'grounder',
    system: grounderSystemPrompt(input.platform),
    messages: [{ role: 'user', content }],
    schema: grounderReplyFor(obs.listed),
    schemaName: 'grounder_reply',
    signal: input.signal,
    ...(input.testId !== undefined ? { testId: input.testId } : {}),
    ...(input.step !== undefined ? { step: input.step } : {}),
  });
  return { ...toGrounding(res.value, input.observation, obs.listed), modelId: res.modelId, usage: res.usage, attempts: res.attempts };
}
