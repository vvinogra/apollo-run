// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by apollo-run.
// Source: packages/goal-executor/src/ai/AIAgent.ts (grounder and visual grounder calls) and src/ai/schemas.ts.
// Changes: one call returns either an element index or a normalised 0-1000 point (google/artemis style),
// validated by one Zod schema whose JSON schema the providers send; LlmClient role `grounder`.
import { z } from 'zod';
import type { MessagePart, Usage } from '@apollo-run/providers';
import type { Observation, Platform, Point, UiNode } from '@apollo-run/devices';
import type { ActionIntentType, TargetRef } from './intents.js';
import { formatObservation, MIN_TARGET_SIZE, screenSize, visibleCentre, visibleSize, type ObservationLimits, type Scrub } from './observation.js';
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

/** Most listed indices named in the error for an unlisted index (the ones nearest to it). */
export const NEARBY_INDICES = 20;

/**
 * GrounderReply restricted to the indices listed in this call. An unlisted index then fails
 * validation, so the providers repair retry gets a chance to fix it before it becomes an error.
 * The error names how many indices were listed and up to NEARBY_INDICES of them nearest to the
 * rejected one, never the whole list: the repair retry caps the error text (REPAIR_ERROR_MAX_CHARS).
 * The refinement is not part of the JSON schema, which stays the same for every call.
 */
export function grounderReplyFor(listed: ReadonlyMap<number, UiNode>) {
  const indices = [...listed.keys()].sort((a, b) => a - b);
  return GrounderReply.superRefine((r, ctx) => {
    if (r.result.status !== 'index' || listed.has(r.result.index)) return;
    const wrong = r.result.index;
    const nearby = indices
      .map((i) => ({ i, d: Math.abs(i - wrong) }))
      .sort((a, b) => a.d - b.d || a.i - b.i)
      .slice(0, NEARBY_INDICES)
      .map(({ i }) => i)
      .sort((a, b) => a - b);
    ctx.addIssue({
      code: 'custom',
      path: ['result', 'index'],
      message: indices.length
        ? `result.index must be one of the ${indices.length} indices listed in the Elements list (nearest listed: ${nearby.join(', ')})`
        : 'no elements are listed: answer with a point or not_found',
    });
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
 * Turn a validated reply into a device point. An index must be one that was listed to the model.
 * When the screen size is known, the element's bounds are clipped to the screen and the point is
 * the center of the visible part, so a partly visible element is still tapped on screen; an element
 * with no visible part, or less than MIN_TARGET_SIZE of it in either direction (of its bounds when the
 * screen size is unknown), is a GroundingError (`off-screen`): replay's re-find (`actionable`) refuses
 * the same nodes. A visual answer is scaled with the observation's screen size.
 */
export function toGrounding(reply: GrounderReply, observation: Observation, listed: ReadonlyMap<number, UiNode>): Grounding {
  const r = reply.result;
  if (r.status === 'not_found') return { kind: 'not_found', reason: reply.reason };
  if (r.status === 'index') {
    const node = resolveIndex(r.index, listed);
    let point = centerOf(node);
    const screen = screenSize(observation);
    if (screen) {
      // Center of the visible part, kept within the last pixel row and column.
      const visible = visibleCentre(node, screen);
      if (!visible) {
        const b = node.bounds;
        throw new GroundingError(
          'off-screen',
          `element [${node.index}] bounds (${b.x},${b.y},${b.width}x${b.height}) are outside the ${screen.width}x${screen.height} screen`,
        );
      }
      point = visible;
    }
    // A sliver is no tap target (MIN_TARGET_SIZE, as `actionable` for the validator and replay).
    const shown = visibleSize(node, screen);
    if (shown.width < MIN_TARGET_SIZE || shown.height < MIN_TARGET_SIZE) {
      throw new GroundingError(
        'off-screen',
        `element [${node.index}] shows only ${shown.width}x${shown.height} on the screen; a tap target needs at least ${MIN_TARGET_SIZE}x${MIN_TARGET_SIZE}: swipe to bring it fully into view`,
      );
    }
    return { kind: 'element', point, index: node.index, node, reason: reply.reason };
  }
  const screen = screenSize(observation);
  if (!screen) throw new GroundingError('no-screen-size', 'visual grounding needs the screen size and the observation has none');
  return { kind: 'point', point: normalizedToPoint(r, screen), normalized: { x: r.x, y: r.y }, reason: reply.reason };
}

/** The grounder's user message and the elements it lists (the indices a reply may name). */
export function grounderMessage(input: Omit<GroundInput, 'llm' | 'signal'>): { content: MessagePart[]; listed: ReadonlyMap<number, UiNode> } {
  const scrub = input.scrub ?? ((t: string) => t);
  const obs = formatObservation(input.observation, {
    mode: 'grounder',
    scrub,
    ...(input.limits ? { limits: input.limits } : {}),
    ...(input.platform ? { platform: input.platform } : {}),
    // The planner's index guess is always listed, so a trimmed list cannot hide the planner's target.
    ...(input.intent.index != null ? { pin: [input.intent.index] } : {}),
  });
  const target = [
    `Target: ${scrub(input.intent.description)}`,
    input.intent.action ? `For action: ${input.intent.action}` : undefined,
    // A guess the grounder cannot see in its own list would only mislead it.
    input.intent.index != null && obs.listed.has(input.intent.index) ? `Planner's index guess: ${input.intent.index}` : undefined,
  ].filter(Boolean).join('\n');
  return { content: [{ type: 'text', text: `${target}\n\n${obs.text}\n\nScreenshot:` }, obs.image], listed: obs.listed };
}

/** Locate the target: element index first, normalised visual point when it is not listed. */
export async function ground(input: GroundInput): Promise<GroundResult> {
  const { content, listed } = grounderMessage(input);
  const res = await input.llm.generateStructured({
    role: 'grounder',
    system: grounderSystemPrompt(input.platform),
    messages: [{ role: 'user', content }],
    schema: grounderReplyFor(listed),
    schemaName: 'grounder_reply',
    signal: input.signal,
    ...(input.testId !== undefined ? { testId: input.testId } : {}),
    ...(input.step !== undefined ? { step: input.step } : {}),
  });
  let grounding: Grounding;
  try {
    grounding = toGrounding(res.value, input.observation, listed);
  } catch (err) {
    // The call was made and charged: keep its usage with the error so the step still reports it.
    if (err instanceof GroundingError && !err.usage) throw new GroundingError(err.code, err.message, res.usage);
    throw err;
  }
  return { ...grounding, modelId: res.modelId, usage: res.usage, attempts: res.attempts };
}
