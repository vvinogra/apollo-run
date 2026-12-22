/**
 * Runs answered by the agent that started them, with no model provider and no API key. The runner
 * asks its model client for every planner, grounder and verifier reply; here that client is
 * `HostModel`: each call becomes a question the agent reads from `run_tests`, `get_run` or
 * `answer_run` and answers with `answer_run`. Everything else of the run is the same: setup, app
 * install, the action policy, secrets typed from their placeholders, `assert:` steps, retries,
 * teardown, the replay cache and the reports.
 *
 * - An answer is checked against the schema the model's reply is checked against. One that does not
 *   match is refused with the validation error and the question stays open.
 * - The test's timeout clock is paused while a question waits (`LlmHooks.pauseTimeout`): how fast
 *   the agent answers is not what the test measures.
 * - A question nobody answers for `idleMs` ends the run (`onIdle`), so a forgotten run does not
 *   keep its device.
 * - Text reaches a question scrubbed, as it reaches a model provider. A screenshot is held back when
 *   the screen it shows held a secret value: pixels cannot be masked, and host mode never sends
 *   such a screen either. The question then lists the screen's texts instead.
 */
import { createHash } from 'node:crypto';
import type { StructuredLlm } from '@apollo-run/agent';
import type { Observation } from '@apollo-run/devices';
import { emptyUsage, extractJson, jsonInstruction, LlmAbortedError, toProviderJsonSchema, type MessagePart, type Role, type StructuredCallOptions, type StructuredResult } from '@apollo-run/providers';
import type { LlmHooks } from '@apollo-run/runner';
import { z } from 'zod';
import { ToolError } from './errors.js';
import { imageSize, imageType } from './image-size.js';
import { MAX_TOOL_IMAGE_BYTES, MAX_TOOL_IMAGES, type ToolImage } from './registry.js';

/** The model id of an agent's answer in events and reports. */
export const HOST_MODEL_ID = 'host/agent';
/** How long a question waits for its answer before the run is stopped. */
export const HOST_ANSWER_IDLE_MS = 10 * 60_000;
/** Teardown's time limit in a run the agent answers: its timer cannot be paused (default 30 s, meant for a model's pace). */
export const HOST_TEARDOWN_TIMEOUT_MS = 5 * 60_000;
/** Most characters of on-screen text listed in place of a screenshot that is held back. */
export const MAX_SCREEN_TEXT_CHARS = 4_000;

/** The question a run waits on, as a tool result carries it. */
export const RunQuestion = z.object({
  id: z.string(),
  test: z.string(),
  step: z.string().nullable(),
  role: z.string(),
  /** The role's rules and the JSON schema of the answer; null when this run already sent the same ones. */
  instructions: z.string().nullable(),
  /** `[image N]` stands for the Nth image after the result. */
  prompt: z.string(),
});
export type RunQuestion = z.infer<typeof RunQuestion>;

interface Pending {
  id: string;
  testId: string;
  step: string | null;
  role: Role;
  instructions: string;
  parts: MessagePart[];
  answer(text: string): void;
}

/** What is known of a screen a test observed, by its screenshot's hash. */
interface Seen {
  secret: boolean;
  texts: string;
}

export interface HostModelOptions {
  idleMs: number;
  /** A question was not answered for `idleMs`. */
  onIdle(): void;
  /** The questions changed: one was asked, answered or dropped. */
  onChange(): void;
}

const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
/** How a vault writes a secret it masked. */
const SECRET_PLACEHOLDER = '${secrets.';

function textsOf(obs: Observation): string {
  const texts = new Set<string>();
  for (const n of obs.hierarchy) for (const text of [n.text, n.label, n.hint]) if (text?.trim()) texts.add(JSON.stringify(text));
  const all = [...texts].join(', ');
  return all.length > MAX_SCREEN_TEXT_CHARS ? `${all.slice(0, MAX_SCREEN_TEXT_CHARS)}...` : all;
}

type Issue = z.core.$ZodIssue;

/**
 * What is wrong with an answer, one line per field. A decision is a union of unions (its status,
 * then the action's type), which zod reports as one "Invalid input" for the whole: here the variant
 * the answer names is looked into, so a missing field is named, and an unknown variant gets the
 * list of the known ones.
 */
export function answerProblems(issues: readonly Issue[], at: readonly PropertyKey[] = []): string[] {
  return issues.flatMap((issue) => {
    const path = [...at, ...issue.path];
    const line = (message: string, where: readonly PropertyKey[] = path): string => `${where.map(String).join('.') || 'the answer'}: ${message}`;
    if (issue.code !== 'invalid_union' || issue.errors.length === 0) return [line(issue.message)];
    // A variant is named by a literal field (`status`, `type`): one that does not match is another variant.
    const otherName = (variant: readonly Issue[]) => variant.find((i) => i.code === 'invalid_value' && i.values.length === 1);
    const named = issue.errors.filter((variant) => !otherName(variant));
    if (named.length > 0) return answerProblems(named.reduce((best, v) => (v.length < best.length ? v : best)), path);
    const names = issue.errors.map((variant) => otherName(variant)!);
    const known = names.flatMap((i) => (i.code === 'invalid_value' ? i.values.map(String) : []));
    return [line(`must be one of ${known.join(', ')}`, [...path, ...names[0]!.path])];
  });
}

/** `text` as the value `schema` describes, or an `invalid` error that says what to fix. */
function checkedAnswer<T>(schema: z.ZodType<T>, text: string, id: string): T {
  const refuse = (problem: string): never => {
    throw new ToolError('invalid', `the answer to ${id} was not taken, so the question is still open. ${problem}`);
  };
  let value: unknown;
  try {
    value = extractJson(text);
  } catch (err) {
    return refuse(`It is not valid JSON (${err instanceof Error ? err.message : String(err)}).`);
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : refuse(`It does not match the schema:\n${answerProblems(parsed.error.issues).join('\n')}`);
}

/** One run's questions. */
export class HostModel {
  readonly #options: HostModelOptions;
  readonly #pending: Pending[] = [];
  /** Per test: its observed screens. */
  readonly #seen = new Map<string, Map<string, Seen>>();
  readonly #sentInstructions = new Set<string>();
  /** The images already sent, and the question each went with. */
  readonly #sentImages = new Map<string, string>();
  /** The run's env has secrets: a screenshot of a screen that was not observed is then held back too. */
  #hasSecrets = false;
  #asked = 0;
  #idle: NodeJS.Timeout | undefined;

  constructor(options: HostModelOptions) {
    this.#options = options;
  }

  /** Whether a question waits for its answer. */
  get waiting(): boolean {
    return this.#pending.length > 0;
  }

  planned(hasSecrets: boolean): void {
    this.#hasSecrets = hasSecrets;
  }

  /** A screen of `testId`, scrubbed (the runner's observation event). */
  observed(testId: string, obs: Observation): void {
    let seen = this.#seen.get(testId);
    if (!seen) this.#seen.set(testId, (seen = new Map<string, Seen>()));
    const key = hash(obs.screenshot);
    // The same pixels with and without a masked value: the secret one counts.
    const secret = seen.get(key)?.secret === true || JSON.stringify(obs.hierarchy).includes(SECRET_PLACEHOLDER);
    seen.set(key, { secret, texts: textsOf(obs) });
  }

  /** The test has its result: its screens are not asked about again. */
  finished(testId: string): void {
    this.#seen.delete(testId);
  }

  /** The model client of one test. */
  client(testId: string, hooks: LlmHooks): StructuredLlm {
    return { generateStructured: (opts) => this.#ask(testId, opts, hooks) };
  }

  /** Answer question `id`. Throws ToolError when it is not open, or the answer does not match its schema. */
  answer(id: string, answer: string | Record<string, unknown>): void {
    const question = this.#pending.find((q) => q.id === id);
    if (!question) {
      const open = this.#pending[0];
      throw new ToolError('not_found', `question ${id} is not open${open ? `; the run waits for the answer to ${open.id}` : ' (it was answered, or its test ended)'}: get_run shows where the run is`);
    }
    question.answer(typeof answer === 'string' ? answer : JSON.stringify(answer));
  }

  /**
   * The oldest open question, or null. With `repeat` it carries the instructions and every image
   * again, whatever was sent before (get_run: the agent may have lost them); else what this run
   * already sent is only referred to.
   */
  question(attachImage: (image: ToolImage) => void, repeat: boolean): RunQuestion | null {
    const q = this.#pending[0];
    if (!q) return null;
    this.#restartIdle();
    const known = this.#sentInstructions.has(q.instructions);
    this.#sentInstructions.add(q.instructions);
    let images = 0;
    const prompt = q.parts.map((part) => {
      if (part.type === 'text') return part.text;
      if (!(part.image instanceof Uint8Array)) return '[image not sent]';
      const key = hash(part.image);
      const seen = this.#seen.get(q.testId)?.get(key);
      const instead = (why: string): string => `[image not sent: ${why}${seen?.texts ? `. Every text on that screen: ${seen.texts}` : ''}]`;
      if (seen ? seen.secret : this.#hasSecrets) return instead('the screen shows a secret value');
      const mimeType = imageType(part.image);
      if (!mimeType) return instead('it is not a PNG or JPEG');
      if (part.image.byteLength > MAX_TOOL_IMAGE_BYTES || images >= MAX_TOOL_IMAGES) return instead('it is too big');
      const before = this.#sentImages.get(key);
      if (before !== undefined && before !== q.id && !repeat) return `[the same image as in question ${before}]`;
      attachImage({ data: part.image, mimeType });
      this.#sentImages.set(key, q.id);
      const size = imageSize(part.image);
      return `[image ${++images}${size ? `, ${size.width}x${size.height} pixels` : ''}]`;
    });
    return { id: q.id, test: q.testId, step: q.step, role: q.role, instructions: known && !repeat ? null : q.instructions, prompt: prompt.join('\n') };
  }

  #ask<T>(testId: string, opts: StructuredCallOptions<T>, hooks: LlmHooks): Promise<StructuredResult<T>> {
    const { signal } = opts;
    if (signal.aborted) return Promise.reject(new LlmAbortedError(signal.reason));
    return new Promise<StructuredResult<T>>((resolve, reject) => {
      const resume = hooks.pauseTimeout?.();
      const close = (): void => {
        signal.removeEventListener('abort', onAbort);
        this.#pending.splice(this.#pending.indexOf(question), 1);
        resume?.();
        this.#restartIdle();
      };
      const onAbort = (): void => {
        close();
        reject(new LlmAbortedError(signal.reason));
        this.#options.onChange();
      };
      const question: Pending = {
        id: `q${++this.#asked}`,
        testId,
        step: opts.step ?? null,
        role: opts.role,
        instructions: [opts.system, jsonInstruction(toProviderJsonSchema(opts.schema) as never)].filter(Boolean).join('\n\n'),
        parts: opts.messages.flatMap((m): MessagePart[] => (typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content)),
        answer: (text) => {
          this.#restartIdle();
          const value = checkedAnswer(opts.schema, text, question.id);
          close();
          resolve({ value, text, modelId: HOST_MODEL_ID, finishReason: 'stop', usage: emptyUsage(), calls: [], attempts: 1 });
          this.#options.onChange();
        },
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.#pending.push(question);
      this.#restartIdle();
      this.#options.onChange();
    });
  }

  #restartIdle(): void {
    clearTimeout(this.#idle);
    this.#idle = this.waiting ? setTimeout(() => this.#options.onIdle(), this.#options.idleMs) : undefined;
  }
}
