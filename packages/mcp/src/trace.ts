/**
 * One test attempt's trace, for inspect_trace. The run's artifacts are parsed by the report
 * viewer's own model (`@appolo/report-web`: summary.json, a test's attempts, events.jsonl into a
 * step timeline with verdict sources, replay-cache and cost fields, remember steps' values hidden),
 * so an agent reads what the viewer shows. This module picks the attempt (by default the one the
 * summary's result comes from, as the viewer picks it) and the step, adds the screen the step last
 * saw (the agent's compact element list), masks values, and bounds the result.
 *
 * Masking comes first. Right after parsing, every string of summary.json and of the attempt's
 * records goes through the server's redactor (`TraceContext.redact`), and every remembered value
 * found (see `rememberedValues`) is replaced by `${memory.<key>}`, before anything cuts a text (the
 * model's own truncation, `clip`, the element list's field limit), so a cut never leaves a prefix
 * of a value. Pixels cannot be masked: a step whose records had a value masked, or an attempt with
 * a remembered value that could not be found, gets no inline screenshot.
 *
 * Files are read only below the run's directory: `artifacts/mcp/<run id>` (runs this or an earlier
 * server started) or, for the run id `cli`, `artifacts` (the last `appolo run` started from the
 * workspace root with the default `--artifacts`; `appolo run` does not clear it, so a summary.json
 * older than the test's events is another run's and is ignored). That directory must be a real
 * directory (not a symlink) that stays inside the workspace once resolved. Every file below it is
 * opened with `openInside` (no `..`, no symlink out of the directory, O_NOFOLLOW on the last
 * component), non-blocking, and read bounded: summary.json up to MAX_SUMMARY_BYTES, the first
 * MAX_EVENTS_BYTES of an events.jsonl, a screenshot only when it is at most
 * MAX_INLINE_SCREENSHOT_BYTES. At most MAX_CONCURRENT_TRACES calls read at once.
 */
import { constants as fsConstants } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { formatObservation, screenSize } from '@appolo/agent';
import { findNodes, readText } from '@appolo/assertions';
import type { Observation, UiNode } from '@appolo/devices';
import {
  attemptDir,
  buildTimeline,
  defaultStep,
  EVENTS_FILE,
  findReportedAttempt,
  isSafeSegment,
  MAX_ATTEMPTS,
  MAX_SUMMARY_BYTES,
  parseJsonl,
  parseSummary,
  STEP_STATUSES,
  SUMMARY_FILE,
  testAttempts,
  testVerdict,
  VERDICT_SOURCES,
  type Attempt,
  type RunSummary,
  type SummaryTest,
  type TestTimeline,
  type TimelineStep,
  type Verdict,
} from '@appolo/report-web';
import { openInside, PathEscapeError, safeJoin, secretForms } from '@appolo/security';
import { z } from 'zod';
import { RUN_ID, RUNS_DIR } from './runs.js';

/** The run id that names the last `appolo run` started from the workspace root (CLI_ARTIFACTS_DIR). */
export const CLI_RUN_ID = 'cli';
/** `appolo run`'s default `--artifacts`, relative to the workspace root. */
export const CLI_ARTIFACTS_DIR = 'artifacts';
/** What inspect_trace takes as a run id: an MCP run's (RUN_ID) or CLI_RUN_ID. */
export const TRACE_RUN_ID = new RegExp(`^(?:${RUN_ID.source.replace(/^\^|\$$/g, '')}|${CLI_RUN_ID})$`);
/** The part of an events.jsonl that is read; a longer file is read up to here (`truncated`). */
export const MAX_EVENTS_BYTES = 32 * 1024 * 1024;
/** Largest screenshot sent inline as an image (1.5 MiB); a larger one is given by path only. */
export const MAX_INLINE_SCREENSHOT_BYTES = 1.5 * 1024 * 1024;
/** Largest result, as JSON text (64 KiB); the step list is cut to fit (`omittedSteps`). */
export const MAX_TRACE_OUTPUT_BYTES = 64 * 1024;
/** Most steps listed, whatever their size. */
export const MAX_STEPS_LISTED = 500;
/** Most actions, assertions and screen elements given for the selected step. */
export const MAX_STEP_ACTIONS = 40;
export const MAX_STEP_ASSERTIONS = 10;
export const MAX_SCREEN_ELEMENTS = 60;
/** Characters of the element list, and nodes of a recorded hierarchy read. */
const MAX_ELEMENT_CHARS = 6_000;
const MAX_HIERARCHY_NODES = 5_000;
/** Longest text per field (code points); a cut text ends in `…`. */
const TEXT = { name: 200, stepText: 200, reason: 500, message: 2_000, action: 200, summary: 300, reasoning: 1_000, node: 200 } as const;
/** Room kept under MAX_TRACE_OUTPUT_BYTES, besides measuring the result redacted, for the registry's own pass. */
const OUTPUT_MARGIN_BYTES = 1024;
/**
 * inspect_trace calls that read at once, in this process; more wait for a slot. Each holds up to an
 * events.jsonl (MAX_EVENTS_BYTES) and what is parsed from it.
 */
export const MAX_CONCURRENT_TRACES = 2;
/** Remembered values shorter than this are not masked (as for secrets: `1` would mask every 1). */
export const MIN_MEMORY_VALUE_LENGTH = 3;
/** Passed remember steps read back per attempt; past it, a step's value counts as not found. */
const MAX_REMEMBER_STEPS = 64;
/** Distinct remembered values masked per call. */
const MAX_MEMORY_VALUES = 128;

/** Read-only and non-blocking: a FIFO planted in the run dir is refused by the isFile check instead of blocking. */
const READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);

const Verdict = z.object({
  /** What decided the status (the viewer's verdict source). */
  source: z.enum(VERDICT_SOURCES),
  /** Why, in a few words, when the source alone does not say. */
  cause: z.string().nullable(),
});
const StepStatus = z.enum([...STEP_STATUSES, 'unfinished']);

/** One step of the list. */
export const TraceStep = z.object({
  index: z.number().int(),
  /** `action`, `assert`, `remember`, ... */
  kind: z.string(),
  text: z.string(),
  /** The device role, in a multi-device test. */
  device: z.string().nullable(),
  status: StepStatus,
  verdict: Verdict.nullable(),
  /** `cached`: replayed from the replay cache; `live`: the agent ran it; null: no agent (assert, remember). */
  run: z.enum(['cached', 'live']).nullable(),
  actions: z.number().int(),
  cachedActions: z.number().int(),
  /** The first actions, one line each. */
  actionsSummary: z.string(),
  costUsd: z.number().nullable(),
  modelCalls: z.number().int(),
  durationMs: z.number().nullable(),
  /** Why the step did not pass; null when it passed or has not ended. */
  failureReason: z.string().nullable(),
  screenshots: z.number().int(),
});
export type TraceStep = z.infer<typeof TraceStep>;

/** The selected step, in detail. */
export const TraceStepDetail = z.object({
  index: z.number().int(),
  /** `requested` (the `step` argument), `not-passed` (the first step that did not pass) or `last`. */
  why: z.enum(['requested', 'not-passed', 'last']),
  text: z.string(),
  status: StepStatus,
  verdict: Verdict.nullable(),
  message: z.string(),
  /** The planner's last reasoning, when it says more than the step text. */
  reasoning: z.string().nullable(),
  /** The pro verifier's last verdict on the step. */
  verify: z.object({ verdict: z.enum(['pass', 'fail']), reason: z.string() }).nullable(),
  cache: z
    .object({ status: z.enum(['hit', 'miss', 'attempt']), actions: z.number().int(), reason: z.string().nullable(), healQueued: z.number().int().nullable() })
    .nullable(),
  cost: z.object({
    usd: z.number().nullable(),
    inputTokens: z.number().nullable(),
    outputTokens: z.number().nullable(),
    modelCalls: z.number().int(),
    models: z.array(z.string()),
  }),
  actions: z.array(z.object({ text: z.string(), cached: z.boolean() })),
  omittedActions: z.number().int(),
  assertions: z.array(z.object({ status: z.string(), text: z.string(), message: z.string() })),
  omittedAssertions: z.number().int(),
  /** The step's last recorded screen: its foreground app, size and elements (`[index] Role "text" id=... @(x,y,w,h) flags`). */
  observation: z
    .object({
      foregroundApp: z.string().nullable(),
      screen: z.object({ width: z.number(), height: z.number() }).nullable(),
      elements: z.array(z.string()),
      omittedElements: z.number().int(),
    })
    .nullable(),
  /** The step's last screenshot. */
  screenshot: z
    .object({
      /** Relative to the workspace root; null when the run left it out. */
      path: z.string().nullable(),
      /** The run left it out: a secret may have been on screen. */
      omitted: z.boolean(),
      /** Sent as an image content block after this result. */
      inline: z.boolean(),
      /** Its size, once read. */
      bytes: z.number().int().nullable(),
      /** Why it was not sent inline, when asked for. */
      note: z.string().nullable(),
    })
    .nullable(),
});
export type TraceStepDetail = z.infer<typeof TraceStepDetail>;

/** What inspect_trace returns. */
export const TraceResult = z.object({
  runId: z.string(),
  /** `mcp`: a run under artifacts/mcp; `cli`: the last `appolo run` under artifacts. */
  source: z.enum(['mcp', 'cli']),
  /**
   * `running` / `stopping`: a run of this server still going, so the trace is partial; `unfinished`:
   * no summary.json (or, for `cli`, one older than the test's events: a newer run's) and not running here.
   */
  runState: z.enum(['running', 'stopping', 'done', 'unfinished']),
  /** The run's directory, relative to the workspace root. */
  artifactsDir: z.string(),
  test: z.object({
    id: z.string(),
    name: z.string(),
    file: z.string().nullable(),
    /** From summary.json; `running` / `unfinished` before it is written. */
    status: z.enum(['passed', 'flaky', 'failed', 'error', 'skipped', 'running', 'unfinished']),
    verdict: Verdict.nullable(),
    /** Failure or error type, or why the test did not start. */
    type: z.string().nullable(),
    message: z.string().nullable(),
    durationMs: z.number().nullable(),
    /** Every attempt's spend, teardown included. */
    costUsd: z.number().nullable(),
    /** Attempts with a trace (1, 2, ...); the `attempt` argument picks one. */
    attempts: z.number().int(),
  }),
  /** The attempt shown (default: the one the summary's result comes from); null when the test has no trace (not started). */
  attempt: z
    .object({
      n: z.number().int(),
      /** From the attempt's final result line; null until it has one. */
      status: z.string().nullable(),
      verdict: Verdict.nullable(),
      message: z.string().nullable(),
      durationMs: z.number().nullable(),
      costUsd: z.number().nullable(),
      /** Its events.jsonl, relative to the workspace root. */
      events: z.string(),
      /** It has its final result line. */
      complete: z.boolean(),
      /** Lines that did not parse (a last line still being written is not counted). */
      badLines: z.number().int(),
      /** The file is over MAX_EVENTS_BYTES; only its start was read. */
      truncated: z.boolean(),
    })
    .nullable(),
  /** The attempt's steps, in order; a window around the selected step when they do not all fit. */
  steps: z.array(TraceStep),
  omittedSteps: z.number().int(),
  step: TraceStepDetail.nullable(),
  /** What to call next. */
  next: z.string(),
});
export type TraceResult = z.infer<typeof TraceResult>;

export interface TraceRequest {
  runId: string;
  testId: string;
  /** Default: the attempt the summary's result comes from (report-web findReportedAttempt), else the last. */
  attempt?: number | undefined;
  /** Default: the first step that did not pass, else the last. */
  step?: number | undefined;
  includeScreenshot?: boolean | undefined;
}

export interface TraceContext {
  /** The workspace root. */
  root: string;
  /** The run's state when this server runs or ran it; undefined otherwise. */
  runState?: 'running' | 'stopping' | 'done' | undefined;
  signal?: AbortSignal | undefined;
  /** Masks secret values (the server's redactor); applied to every string read, before anything is cut. Default: none. */
  redact?: ((text: string) => string) | undefined;
}

export interface TraceImage {
  data: Buffer;
  mimeType: 'image/png' | 'image/jpeg';
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** At most `max` code points; a cut text ends in `…`. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cps = Array.from(text.slice(0, max * 2));
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}…` : cps.join('');
}

/** A file that is not a regular file (a FIFO, a device, a directory): refused, never waited on. */
class NotAFileError extends Error {
  constructor() {
    super('it is not a regular file');
    this.name = 'NotAFileError';
  }
}

/** A short reason a file could not be read: fixed words or the errno code only, never a message (it can name an absolute path). */
function whyUnreadable(err: unknown): string {
  if (err instanceof PathEscapeError) return 'it leads outside the run directory (refused)';
  if (err instanceof NotAFileError) return err.message;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ELOOP' || code === 'EMLINK') return 'it is a symlink (refused)';
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'it does not exist';
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
  return typeof code === 'string' && /^E[A-Z0-9]{1,20}$/.test(code) ? `error ${code}` : 'it could not be read';
}

const isMissing = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/**
 * A regular file below `root`, through `openInside`. `head`: its first `maxBytes`. `whole`: all of
 * it, or no data when it is larger than `maxBytes` (`truncated`, nothing read).
 */
async function readInside(
  root: string,
  parts: readonly string[],
  maxBytes: number,
  mode: 'head' | 'whole',
): Promise<{ data: Buffer; size: number; truncated: boolean; mtimeMs: number }> {
  const fh = await openInside(root, parts, READ_FLAGS);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new NotAFileError();
    if (mode === 'whole' && st.size > maxBytes) return { data: Buffer.alloc(0), size: st.size, truncated: true, mtimeMs: st.mtimeMs };
    const want = Math.min(st.size, maxBytes);
    const data = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const { bytesRead } = await fh.read(data, got, want - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return { data: data.subarray(0, got), size: st.size, truncated: st.size > got, mtimeMs: st.mtimeMs };
  } finally {
    await fh.close();
  }
}

/** The status of a regular file below `root` (opened as readInside opens it), or undefined when there is none or it is refused. */
async function statInside(root: string, parts: readonly string[]): Promise<{ isFile: boolean; mtimeMs: number } | undefined> {
  let fh;
  try {
    fh = await openInside(root, parts, READ_FLAGS);
  } catch {
    return undefined;
  }
  try {
    const st = await fh.stat();
    return { isFile: st.isFile(), mtimeMs: st.mtimeMs };
  } catch {
    return undefined;
  } finally {
    await fh.close();
  }
}

/**
 * At most `size` tasks at once; the others wait in order and stop waiting (rejecting with the
 * signal's reason) when their signal aborts.
 */
export class Slots {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(size: number) {
    this.#free = size;
  }

  /** Tasks waiting for a slot. */
  get waiting(): number {
    return this.#waiting.length;
  }

  async run<T>(signal: AbortSignal | undefined, task: () => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    if (this.#free > 0) {
      this.#free--;
    } else {
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void => {
          const i = this.#waiting.indexOf(wake);
          if (i !== -1) this.#waiting.splice(i, 1);
          reject(signal!.reason);
        };
        const wake = (): void => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        this.#waiting.push(wake);
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    try {
      return await task();
    } finally {
      // The slot goes to the next waiter as it is, or back to the pool.
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free++;
    }
  }
}

/** The slots every readTrace call of this process shares. */
const traceSlots = new Slots(MAX_CONCURRENT_TRACES);

// ---- Masking: secrets and remembered values, before anything is cut ----

type Mask = (text: string) => string;

/**
 * Keys whose string values are fixed codes the runner writes, a device role or the sink's
 * screenshot name: remembered values are not masked in them, so a value that happens to be such a
 * word (`passed`) cannot break the parse. They never hold screen or step text.
 */
const CODE_KEYS: ReadonlySet<string> = new Set(['type', 'kind', 'status', 'source', 'cause', 'budgetScope', 'verdict', 'device', 'file']);
/** Deeper values are dropped (null): the runner's records are far shallower, and the walk stays bounded. */
const MAX_DEPTH = 32;

const stepIndex = (v: unknown): number | undefined => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined);

/** The step an events.jsonl record belongs to; undefined for the result line. */
function recordStep(r: Rec): number | undefined {
  if (r.type === 'step-end') return isRec(r.step) ? stepIndex(r.step.index) : undefined;
  if (r.type === 'assertion') return isRec(r.assertion) ? stepIndex(r.assertion.index) : undefined;
  return r.type === 'result' ? undefined : stepIndex(r.index);
}

/**
 * Parsed JSON with `mask` applied to every string value (not to keys; with `codes` false, not to
 * CODE_KEYS values). A step whose string changed is added to `touched`: `owner` is the step of the
 * record, and in a result line each record of its `steps` (and `teardown.steps`) owns its own.
 */
function maskTree(v: unknown, mask: Mask, codes: boolean, touched?: Set<number>, owner?: number, key?: string, inResult = false, depth = 0): unknown {
  if (typeof v === 'string') {
    if (!codes && key !== undefined && CODE_KEYS.has(key)) return v;
    const out = mask(v);
    if (out !== v && owner !== undefined) touched?.add(owner);
    return out;
  }
  if (depth >= MAX_DEPTH && typeof v === 'object' && v !== null) return null;
  if (Array.isArray(v)) {
    const stepList = inResult && key === 'steps';
    return v.map((item) => maskTree(item, mask, codes, touched, stepList && isRec(item) ? (stepIndex(item.index) ?? owner) : owner, key, inResult, depth + 1));
  }
  if (isRec(v)) {
    // fromEntries defines own properties, so a `__proto__` key stays data.
    return Object.fromEntries(Object.entries(v).map(([k, item]) => [k, maskTree(item, mask, codes, touched, owner, k, inResult, depth + 1)]));
  }
  return v;
}

/** events.jsonl records with `mask` applied (see maskTree); the steps it changed are added to `touched`. */
function maskRecords(records: readonly unknown[], mask: Mask, codes: boolean, touched: Set<number>): unknown[] {
  return records.map((r) => (isRec(r) ? maskTree(r, mask, codes, touched, recordStep(r), undefined, r.type === 'result') : maskTree(r, mask, codes)));
}

/** A value a `remember` step kept, under its memory key. */
interface MemoryValue {
  key: string;
  value: string;
}

/** Each value's forms (plain, URL, JSON, HTML, base64; `@appolo/security` secretForms) replaced by `${memory.<key>}`. */
function memoryMask(values: readonly MemoryValue[]): Mask | undefined {
  const byForm = new Map<string, string>();
  for (const { key, value } of values) {
    for (const form of secretForms([value])) if (!byForm.has(form)) byForm.set(form, `\${memory.${key}}`);
  }
  if (byForm.size === 0) return undefined;
  const ordered = [...byForm.keys()].sort((a, b) => b.length - a.length);
  return (text) => {
    let out = text;
    for (const form of ordered) if (out.includes(form)) out = out.split(form).join(byForm.get(form)!);
    return out;
  };
}

/** runTest's text for a remember step: `remember <as>: text of <selector>`, its `${memory.x}` still placeholders. */
const REMEMBER_STEP_TEXT = /^remember ([A-Za-z0-9_-]+): text of ([\s\S]+)$/;
/** runTest's message for a passed remember step: the value's length and the selector, filled in, as JSON. */
const REMEMBERED_MESSAGE = /^remembered ([A-Za-z0-9_-]+) \(([0-9]{1,9}) characters\) from (?=")/;
/** runTest's message for a failed one: the reader's words, which start with the filled-in selector as JSON. */
const REMEMBER_FAILED_MESSAGE = /^remember ([A-Za-z0-9_-]+): (?=")/;
const MEMORY_PLACEHOLDER = /\$\{memory\.([A-Za-z0-9_-]+)\}/;

/** The JSON string that starts at `from`, decoded, or undefined when none starts there. A loop, not a regex. */
function jsonStringAt(s: string, from: number): string | undefined {
  if (s.charCodeAt(from) !== 0x22) return undefined;
  for (let i = from + 1; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x5c) i++;
    else if (c === 0x22) {
      try {
        const v: unknown = JSON.parse(s.slice(from, i + 1));
        return typeof v === 'string' ? v : undefined;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * The values `template`'s `${memory.x}` placeholders have in `filled` (the same text with them
 * filled in): the text between the literals around each, the next literal taken at its first
 * occurrence. Placeholders with nothing between them give their joined values, under the first key.
 * Linear in the texts.
 */
function fillsOf(template: string, filled: string): MemoryValue[] {
  const parts = template.split(new RegExp(MEMORY_PLACEHOLDER.source));
  if (parts.length < 3) return [];
  const literals = parts.filter((_, i) => i % 2 === 0);
  const keys = parts.filter((_, i) => i % 2 === 1);
  const head = literals[0]!;
  const tail = literals.at(-1)!;
  if (!filled.startsWith(head) || !filled.endsWith(tail)) return [];
  const end = filled.length - tail.length;
  const out: MemoryValue[] = [];
  let at = head.length;
  for (let k = 0; k < keys.length; ) {
    let j = k;
    while (j < keys.length - 1 && literals[j + 1] === '') j++;
    const last = j === keys.length - 1;
    const next = last ? end : filled.indexOf(literals[j + 1]!, at);
    if (next === -1 || next < at || next > end) break;
    out.push({ key: keys[k]!, value: filled.slice(at, next) });
    at = last ? end : next + literals[j + 1]!.length;
    k = j + 1;
  }
  return out;
}

/** The recorded observation as a devices Observation (no screenshot bytes), its texts cut at `maxText` code points. */
function toObservation(obs: Rec, maxText: number): Observation {
  const screen = isRec(obs.screen) && finite(obs.screen.width) && finite(obs.screen.height) && obs.screen.width > 0 && obs.screen.height > 0
    ? { width: obs.screen.width, height: obs.screen.height }
    : undefined;
  return {
    screenshot: new Uint8Array(0),
    hierarchy: uiNodes(obs.hierarchy, maxText),
    foregroundApp: typeof obs.foregroundApp === 'string' ? clip(obs.foregroundApp, maxText) : '',
    takenAt: 0,
    ...(screen ? { screen } : {}),
  };
}

/**
 * The texts of `length` characters that `selector` reads on the recorded screens: the one element
 * the runner's reader (`@appolo/assertions` readText) finds, or else every element the selector
 * matches.
 */
function readBack(selector: string, length: number, observations: readonly Rec[]): string[] {
  const found = new Set<string>();
  for (const recorded of observations) {
    const observation = toObservation(recorded, Number.POSITIVE_INFINITY);
    try {
      const read = readText(selector, observation);
      if (read.value !== undefined && read.value.length === length) {
        found.add(read.value);
        continue;
      }
      for (const n of findNodes(observation.hierarchy, selector, observation.screen)) {
        for (const text of [n.text, n.label]) {
          const value = text?.normalize('NFC').trim();
          if (value !== undefined && value.length === length) found.add(value);
        }
      }
    } catch {
      // A selector the reader refuses: nothing read back.
    }
  }
  return [...found];
}

/**
 * The values the attempt's `remember` steps kept, as far as its records show them, and the passed
 * remember steps whose value was not found. The runner never writes the value itself: it is read
 * back from the screen the step read (the step's selector, filled in as its message quotes it, on
 * the last screen recorded on its device before it and the first after it, a text of the length its
 * message gives), and taken from the selectors of remember steps that fill `${memory.x}` in.
 */
function rememberedValues(records: readonly unknown[]): { values: MemoryValue[]; unfound: number[] } {
  const devices = new Map<number, string>();
  const starts = new Map<number, number>();
  const observations: { pos: number; index: number; observation: Rec }[] = [];
  const remembers = new Map<number, { index: number; pos: number; text: string; status: unknown; message: string }>();
  const noteStep = (s: Rec, pos: number): void => {
    const index = stepIndex(s.index);
    if (index === undefined) return;
    if (typeof s.device === 'string' && !devices.has(index)) devices.set(index, s.device);
    if (s.kind !== 'remember' || remembers.has(index) || typeof s.text !== 'string' || typeof s.message !== 'string') return;
    remembers.set(index, { index, pos, text: s.text, status: s.status, message: s.message });
  };
  records.forEach((r, pos) => {
    if (!isRec(r)) return;
    if (r.type === 'step-start') {
      const index = stepIndex(r.index);
      if (index === undefined) return;
      if (!starts.has(index)) starts.set(index, pos);
      if (typeof r.device === 'string' && !devices.has(index)) devices.set(index, r.device);
    } else if (r.type === 'agent' && isRec(r.event) && r.event.type === 'observe' && isRec(r.event.observation)) {
      const index = stepIndex(r.index);
      if (index !== undefined) observations.push({ pos, index, observation: r.event.observation });
    } else if (r.type === 'step-end' && isRec(r.step)) {
      noteStep(r.step, pos);
    } else if (r.type === 'result' && isRec(r.result)) {
      for (const list of [r.result.steps, isRec(r.result.teardown) ? r.result.teardown.steps : undefined]) {
        if (Array.isArray(list)) for (const s of list) if (isRec(s)) noteStep(s, pos);
      }
    }
  });

  const values: MemoryValue[] = [];
  const unfound: number[] = [];
  let readBacks = 0;
  for (const step of [...remembers.values()].sort((a, b) => a.index - b.index)) {
    const text = REMEMBER_STEP_TEXT.exec(step.text);
    const passed = step.status === 'passed';
    const said = (passed ? REMEMBERED_MESSAGE : REMEMBER_FAILED_MESSAGE).exec(step.message);
    const filled = said ? jsonStringAt(step.message, said[0].length) : undefined;
    if (text && filled !== undefined) values.push(...fillsOf(text[2]!, filled));
    if (!passed) continue;
    let found: string[] = [];
    if (said && filled !== undefined && readBacks++ < MAX_REMEMBER_STEPS) {
      const at = starts.get(step.index) ?? step.pos;
      const device = devices.get(step.index);
      const same = observations.filter((o) => o.index !== step.index && devices.get(o.index) === device);
      const near = [same.findLast((o) => o.pos < at), same.find((o) => o.pos > at)].flatMap((o) => (o ? [o.observation] : []));
      found = readBack(filled, Number(said[2]), near);
    }
    if (found.length === 0) unfound.push(step.index);
    for (const value of found) values.push({ key: said![1]!, value });
  }
  return { values, unfound };
}

/** Adds the values to `into` that are long enough to mask, not there yet, and within MAX_MEMORY_VALUES. */
function addValues(into: MemoryValue[], values: readonly MemoryValue[]): void {
  for (const v of values) {
    if (into.length >= MAX_MEMORY_VALUES) return;
    if (v.value.length < MIN_MEMORY_VALUE_LENGTH || v.value.includes('${')) continue;
    if (!into.some((have) => have.value === v.value)) into.push(v);
  }
}

// ---- The run, its summary and its attempts ----

interface RunDir {
  /** Real path. */
  dir: string;
  /** Relative to the workspace root, POSIX. */
  rel: string;
  source: 'mcp' | 'cli';
}

async function runDirOf(root: string, runId: string): Promise<RunDir> {
  const source = runId === CLI_RUN_ID ? 'cli' : 'mcp';
  const rel = source === 'cli' ? CLI_ARTIFACTS_DIR : `${RUNS_DIR}/${runId}`;
  const parts = rel.split('/');
  let dir: string;
  try {
    dir = safeJoin(root, ...parts);
  } catch (err) {
    const why = err instanceof PathEscapeError ? 'leads outside the workspace (refused)' : `cannot be read: ${whyUnreadable(err)}`;
    throw new Error(`run ${runId}: ${rel} ${why}`);
  }
  let st;
  try {
    st = await lstat(path.join(root, ...parts));
  } catch (err) {
    if (!isMissing(err)) throw new Error(`run ${runId}: ${rel}: ${whyUnreadable(err)}`);
    throw new Error(
      source === 'cli'
        ? `no ${CLI_ARTIFACTS_DIR}/ directory in this workspace: runId "${CLI_RUN_ID}" reads the last \`appolo run\` started from the workspace root with the default --artifacts`
        : `no run ${runId} in this workspace (no ${rel}); run ids come from run_test, run_suite or get_run`,
    );
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`run ${runId}: ${rel} is not a directory (a symlink is refused)`);
  return { dir, rel, source };
}

/** The run's summary.json, its strings masked with `redact` right after parsing, or undefined before it is written. */
async function readSummary(run: RunDir, redact: Mask): Promise<{ summary: RunSummary; mtimeMs: number } | undefined> {
  let read;
  try {
    read = await readInside(run.dir, [SUMMARY_FILE], MAX_SUMMARY_BYTES, 'whole');
  } catch (err) {
    if (isMissing(err) && !(err instanceof PathEscapeError)) return undefined;
    throw new Error(`${run.rel}/${SUMMARY_FILE} cannot be read: ${whyUnreadable(err)}`);
  }
  if (read.truncated) throw new Error(`${run.rel}/${SUMMARY_FILE} cannot be read: it is over ${MAX_SUMMARY_BYTES} bytes`);
  let summary: RunSummary | undefined;
  try {
    summary = parseSummary(maskTree(JSON.parse(read.data.toString('utf8')), redact, true));
  } catch {
    summary = undefined;
  }
  if (!summary) throw new Error(`${run.rel}/${SUMMARY_FILE} is not a run summary`);
  return { summary, mtimeMs: read.mtimeMs };
}

/** An attempt found on disk, with its events.jsonl's modification time. */
interface Probed extends Attempt {
  mtimeMs: number;
}

/**
 * The attempts whose events.jsonl is a regular file where runSuite writes it (before summary.json
 * is written, or when it belongs to another run). Each is opened as it would be read (`openInside`:
 * no way out of the run directory, no symlink), so nothing outside the run is looked at.
 */
async function probeAttempts(run: RunDir, testId: string): Promise<Probed[]> {
  const segments = testId.split('/');
  const found: Probed[] = [];
  for (let n = 1; n <= MAX_ATTEMPTS; n++) {
    const parts = n === 1 ? ['tests', ...segments, EVENTS_FILE] : ['attempts', String(n), ...segments, EVENTS_FILE];
    const st = await statInside(run.dir, parts);
    if (st?.isFile) found.push({ n, events: parts.join('/'), mtimeMs: st.mtimeMs });
  }
  return found;
}

/** The attempt's records: complete lines only (a last line still being written, or cut by the cap, is left out). */
function parseEvents(data: Buffer, truncated: boolean): { records: unknown[]; badLines: number } {
  const text = data.toString('utf8');
  const end = text.lastIndexOf('\n');
  const parsed = parseJsonl(text.slice(0, end + 1));
  const tail = text.slice(end + 1);
  if (!truncated && tail.trim() !== '') {
    // A prefix of a JSON object never parses, so a tail that does is a whole line without its newline.
    try {
      parsed.records.push(JSON.parse(tail));
    } catch {
      // Still being written: ignored, not a bad line.
    }
  }
  return parsed;
}

/** The status of the attempt's last result line (as buildTimeline reads it), or undefined when it has none. */
function resultStatusOf(records: readonly unknown[]): string | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (!isRec(r) || r.type !== 'result' || !isRec(r.result)) continue;
    const status = r.result.status;
    return typeof status === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(status) ? status : 'error';
  }
  return undefined;
}

/** One attempt's events.jsonl, read and parsed, its strings masked with the server's redactor. */
interface LoadedAttempt {
  n: number;
  records: unknown[];
  /** Steps whose records had a string masked. */
  touched: Set<number>;
  /** Passed remember steps whose value was not found. */
  unfound: number[];
  badLines: number;
  truncated: boolean;
  mtimeMs: number;
  resultStatus: string | undefined;
}

// ---- The result ----

const runMode = (s: TimelineStep): 'cached' | 'live' | null =>
  s.kind === 'assert' || s.kind === 'remember' ? null : s.cache?.status === 'hit' ? 'cached' : 'live';

const actionLine = (a: { text: string; cached: boolean }): string => `${a.cached ? '[cached] ' : ''}${clip(a.text, TEXT.action)}`;

function failureReason(s: TimelineStep): string | null {
  if (s.status === 'passed' || s.status === 'unfinished') return null;
  const why = s.message || s.assertions.find((a) => a.status !== 'passed')?.message || s.verdict?.cause || '';
  return why ? clip(why, TEXT.reason) : null;
}

function stepSummary(s: TimelineStep): TraceStep {
  const shown = s.actions.slice(0, 3).map(actionLine);
  const more = s.actions.length - shown.length;
  return {
    index: s.index,
    kind: s.kind,
    text: clip(s.text, TEXT.stepText),
    device: s.device ?? null,
    status: s.status,
    verdict: s.verdict ?? null,
    run: runMode(s),
    actions: s.actions.length,
    cachedActions: s.actions.filter((a) => a.cached).length,
    actionsSummary: clip(`${shown.join('; ')}${more > 0 ? ` (+${more} more)` : ''}`, TEXT.summary),
    costUsd: s.cost.usd,
    modelCalls: s.cost.modelCalls,
    durationMs: s.durationMs,
    failureReason: failureReason(s),
    screenshots: s.shots.filter((shot) => 'file' in shot).length,
  };
}

/** The `observation` of the step's last `observe` event, as the sink wrote it. */
function lastObservation(records: readonly unknown[], index: number): Rec | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (!isRec(r) || r.type !== 'agent' || r.index !== index || !isRec(r.event)) continue;
    if (r.event.type === 'observe' && isRec(r.event.observation)) return r.event.observation;
  }
  return undefined;
}

const optBool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);

/** A recorded hierarchy as UiNodes, texts cut at `maxText`: nodes without an index, role or numeric bounds are left out. */
function uiNodes(v: unknown, maxText: number): UiNode[] {
  if (!Array.isArray(v)) return [];
  const nodes: UiNode[] = [];
  for (const n of v.slice(0, MAX_HIERARCHY_NODES)) {
    if (!isRec(n) || !Number.isSafeInteger(n.index) || typeof n.role !== 'string' || !isRec(n.bounds)) continue;
    const { x, y, width, height } = n.bounds;
    if (!finite(x) || !finite(y) || !finite(width) || !finite(height)) continue;
    const node: UiNode = {
      index: n.index as number,
      role: clip(n.role, maxText),
      bounds: { x, y, width, height },
      enabled: n.enabled !== false,
      children: Array.isArray(n.children) ? n.children.filter((c): c is number => Number.isSafeInteger(c)).slice(0, MAX_HIERARCHY_NODES) : [],
    };
    for (const key of ['id', 'text', 'label', 'hint'] as const) {
      const value = n[key];
      if (typeof value === 'string') node[key] = clip(value, maxText);
    }
    for (const key of ['checked', 'focused', 'scrollable', 'editable', 'selected', 'visibleToUser'] as const) {
      const value = optBool(n[key]);
      if (value !== undefined) node[key] = value;
    }
    nodes.push(node);
  }
  return nodes;
}

/** The screen an observation recorded, as the agent's compact element list (grounder view: every visible element with something to match on). */
function observationSummary(obs: Rec): NonNullable<TraceStepDetail['observation']> {
  const observation = toObservation(obs, TEXT.node);
  const formatted = formatObservation(observation, {
    mode: 'grounder',
    limits: { maxElements: MAX_SCREEN_ELEMENTS, maxChars: MAX_ELEMENT_CHARS, maxFieldChars: 80 },
  });
  const lines = formatted.text.split('\n');
  const elements = lines.slice(lines.indexOf('Elements:') + 1).filter((line) => line.startsWith('['));
  const foregroundApp = typeof obs.foregroundApp === 'string' ? observation.foregroundApp : null;
  return { foregroundApp, screen: screenSize(observation) ?? null, elements, omittedElements: formatted.omitted };
}

function imageType(data: Buffer): TraceImage['mimeType'] | undefined {
  if (data.length >= 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  return undefined;
}

async function stepDetail(
  s: TimelineStep,
  why: TraceStepDetail['why'],
  records: readonly unknown[],
  run: RunDir,
  attempt: Attempt,
  includeScreenshot: boolean,
  /** Why the screenshot may not be sent inline (a masked value may be on screen); undefined when it may. */
  withheld: string | undefined,
): Promise<{ detail: TraceStepDetail; image?: TraceImage }> {
  const obs = lastObservation(records, s.index);
  const shot = s.shots.at(-1);
  let image: TraceImage | undefined;
  let screenshot: TraceStepDetail['screenshot'] = null;
  if (shot && 'omitted' in shot) {
    screenshot = { path: null, omitted: true, inline: false, bytes: null, note: includeScreenshot ? 'the run left it out: a secret may have been on screen' : null };
  } else if (shot) {
    const parts = [...attemptDir(attempt).split('/'), shot.file];
    screenshot = { path: `${run.rel}/${parts.join('/')}`, omitted: false, inline: false, bytes: null, note: null };
    if (includeScreenshot && withheld !== undefined) {
      screenshot.note = withheld;
    } else if (includeScreenshot) {
      try {
        const read = await readInside(run.dir, parts, MAX_INLINE_SCREENSHOT_BYTES, 'whole');
        screenshot.bytes = read.size;
        const mimeType = read.truncated ? undefined : imageType(read.data);
        if (read.truncated) screenshot.note = `not sent inline: ${read.size} bytes is over the ${MAX_INLINE_SCREENSHOT_BYTES} byte cap; read the file at path`;
        else if (!mimeType) screenshot.note = 'not sent inline: not a PNG or JPEG';
        else {
          image = { data: read.data, mimeType };
          screenshot.inline = true;
        }
      } catch (err) {
        screenshot.note = `not sent inline: ${whyUnreadable(err)}`;
      }
    }
  }
  const detail: TraceStepDetail = {
    index: s.index,
    why,
    text: clip(s.text, TEXT.message),
    status: s.status,
    verdict: s.verdict ?? null,
    message: clip(s.message, TEXT.message),
    reasoning: s.reasoning === undefined ? null : clip(s.reasoning, TEXT.reasoning),
    verify: s.verify ? { verdict: s.verify.verdict, reason: clip(s.verify.reason, TEXT.reason) } : null,
    cache: s.cache
      ? { status: s.cache.status, actions: s.cache.actions, reason: s.cache.reason ?? null, healQueued: s.cache.healQueued ?? null }
      : null,
    cost: { ...s.cost, models: [...s.cost.models] },
    actions: s.actions.slice(0, MAX_STEP_ACTIONS).map((a) => ({ text: clip(a.text, TEXT.action), cached: a.cached })),
    omittedActions: Math.max(0, s.actions.length - MAX_STEP_ACTIONS),
    assertions: s.assertions.slice(0, MAX_STEP_ASSERTIONS).map((a) => ({
      status: clip(a.status, 20),
      text: clip(a.text, TEXT.reason),
      message: clip(a.message, TEXT.reason),
    })),
    omittedAssertions: Math.max(0, s.assertions.length - MAX_STEP_ASSERTIONS),
    observation: obs ? observationSummary(obs) : null,
    screenshot,
  };
  return { detail, ...(image ? { image } : {}) };
}

const verdictOf = (v: Verdict): Verdict => ({ source: v.source, cause: v.cause === null ? null : clip(v.cause, TEXT.reason) });

/**
 * Ways to shrink the selected step when even an empty step list does not fit (only hostile or
 * corrupt files get here: every field is already bounded), applied in order.
 */
const SHRINK: readonly ((r: TraceResult) => void)[] = [
  (r) => {
    if (!r.step?.observation) return;
    r.step.observation.omittedElements += r.step.observation.elements.length;
    r.step.observation.elements = [];
  },
  (r) => {
    if (!r.step) return;
    r.step.omittedActions += r.step.actions.length;
    r.step.actions = [];
    r.step.omittedAssertions += r.step.assertions.length;
    r.step.assertions = [];
  },
  (r) => {
    if (r.step) {
      r.step.reasoning = null;
      r.step.text = clip(r.step.text, 100);
      r.step.message = clip(r.step.message, 100);
      if (r.step.verify) r.step.verify.reason = clip(r.step.verify.reason, 100);
    }
    if (r.test.message !== null) r.test.message = clip(r.test.message, 100);
    if (r.attempt?.message) r.attempt.message = clip(r.attempt.message, 100);
  },
];

/**
 * The result with as many steps as fit (at most MAX_STEPS_LISTED): a window around the selected
 * step, the rest counted in `omittedSteps`. Its size is measured once `redact` has run over it, as
 * the registry runs it, and kept OUTPUT_MARGIN_BYTES under MAX_TRACE_OUTPUT_BYTES.
 */
function fit(base: Omit<TraceResult, 'steps' | 'omittedSteps'>, steps: readonly TraceStep[], selected: number, redact: Mask): TraceResult {
  const limit = MAX_TRACE_OUTPUT_BYTES - OUTPUT_MARGIN_BYTES;
  const size = (result: TraceResult): number => Buffer.byteLength(redact(JSON.stringify(result)), 'utf8');
  const at = (count: number, from: Omit<TraceResult, 'steps' | 'omittedSteps'>): TraceResult => {
    const lo = Math.max(0, Math.min(selected - Math.floor((count - 1) / 2), steps.length - count));
    const listed = steps.slice(lo, lo + count);
    return { ...from, steps: listed, omittedSteps: steps.length - listed.length };
  };
  let lo = 0;
  let hi = Math.min(steps.length, MAX_STEPS_LISTED);
  if (size(at(hi, base)) <= limit) return at(hi, base);
  if (size(at(0, base)) > limit) {
    const smaller = structuredClone(at(0, base));
    for (const shrink of SHRINK) {
      shrink(smaller);
      if (size(smaller) <= limit) break;
    }
    return smaller;
  }
  // Largest count that fits: size grows with the count.
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (size(at(mid, base)) <= limit) lo = mid;
    else hi = mid;
  }
  return at(lo, base);
}

function testStatus(test: SummaryTest | undefined, runState: TraceResult['runState']): TraceResult['test']['status'] {
  if (test) return test.status;
  return runState === 'running' || runState === 'stopping' ? 'running' : 'unfinished';
}

function nextHint(
  r: Omit<TraceResult, 'steps' | 'omittedSteps' | 'next'>,
  timeline: TestTimeline | undefined,
  includeScreenshot: boolean,
  staleSummary: boolean,
): string {
  const tips: string[] = [];
  if (staleSummary) {
    tips.push(
      `${CLI_ARTIFACTS_DIR}/${SUMMARY_FILE} is older than this test's events, so it belongs to an earlier \`appolo run\` and is ignored: ` +
        'a newer run is writing these files (or stopped before its summary), so this trace is partial; call inspect_trace again once that run ends.',
    );
  }
  if (r.runState === 'running' || r.runState === 'stopping') {
    tips.push(`Run ${r.runId} is still running, so this trace is partial: call inspect_trace again later, or get_run with waitS to wait for the run.`);
  }
  const steps = timeline?.steps ?? [];
  if (steps.length > 1) tips.push(`Pass step (${steps[0]!.index}-${steps.at(-1)!.index}) to see another step.`);
  if (r.test.attempts > 1) tips.push(`Pass attempt (1-${r.test.attempts}) to see another attempt.`);
  if (!includeScreenshot && r.step?.screenshot?.path) tips.push('Pass includeScreenshot true to get the screenshot as an image.');
  if (r.attempt === null) tips.push(r.test.status === 'skipped' ? 'The test did not start, so it has no trace.' : 'The test has no trace yet.');
  return tips.join(' ') || 'This is the whole trace.';
}

/**
 * The trace of one attempt of a test in a run: see the top of this file. Throws (a tool error) when
 * the run, the test, the attempt or the step does not exist, or a file is refused. Waits for one of
 * MAX_CONCURRENT_TRACES slots first (rejects when `ctx.signal` aborts meanwhile).
 */
export async function readTrace(req: TraceRequest, ctx: TraceContext): Promise<{ result: TraceResult; image?: TraceImage }> {
  return traceSlots.run(ctx.signal, () => readTraceNow(req, ctx));
}

async function readTraceNow(req: TraceRequest, ctx: TraceContext): Promise<{ result: TraceResult; image?: TraceImage }> {
  const redact: Mask = ctx.redact ?? ((text) => text);
  const run = await runDirOf(ctx.root, req.runId);
  ctx.signal?.throwIfAborted();
  const read = await readSummary(run, redact);

  // `appolo run` does not clear artifacts/: while a newer run writes it, summary.json is still the
  // last finished run's. An events.jsonl of this test newer than it belongs to the newer run.
  let probed: Probed[] | undefined;
  let stale = false;
  if (read && run.source === 'cli') {
    probed = await probeAttempts(run, req.testId);
    stale = probed.some((p) => p.mtimeMs > read.mtimeMs);
  }

  /** Remembered values of every attempt loaded: the summary's message can quote any of them. */
  const remembered: MemoryValue[] = [];
  /** Only the last attempt loaded is kept: an events.jsonl can be MAX_EVENTS_BYTES. */
  let kept: LoadedAttempt | undefined;
  const load = async (a: Attempt): Promise<LoadedAttempt> => {
    if (kept?.n === a.n) return kept;
    ctx.signal?.throwIfAborted();
    kept = undefined;
    const file = await readInside(run.dir, a.events.split('/'), MAX_EVENTS_BYTES, 'head');
    const parsed = parseEvents(file.data, file.truncated);
    const touched = new Set<number>();
    // Secrets first, right after parsing: nothing below reads an unmasked string.
    const records = maskRecords(parsed.records, redact, true, touched);
    const found = rememberedValues(records);
    addValues(remembered, found.values);
    kept = {
      n: a.n, records, touched, unfound: found.unfound, badLines: parsed.badLines, truncated: file.truncated, mtimeMs: file.mtimeMs,
      resultStatus: resultStatusOf(records),
    };
    return kept;
  };

  const pick = async (staleSummary: boolean): Promise<{
    test: SummaryTest | undefined;
    runState: TraceResult['runState'];
    attempts: Attempt[];
    attempt: Attempt | undefined;
    loaded: LoadedAttempt | undefined;
  }> => {
    const summary = staleSummary ? undefined : read?.summary;
    const runState: TraceResult['runState'] = summary ? 'done' : (ctx.runState ?? 'unfinished');
    const test = summary?.tests.find((t) => t.id === req.testId);
    if (summary && !test) {
      const ids = summary.tests.slice(0, 20).map((t) => JSON.stringify(clip(t.id, 100)));
      const more = summary.tests.length - ids.length;
      throw new Error(`run ${req.runId} has no test ${JSON.stringify(req.testId)}; its tests: ${ids.join(', ') || 'none'}${more > 0 ? ` and ${more} more` : ''}`);
    }
    const attempts: Attempt[] = test
      ? testAttempts(test).filter((a) => a.events.split('/').every(isSafeSegment))
      : staleSummary
        ? (probed ?? []).filter((p) => p.mtimeMs >= read!.mtimeMs).map(({ n, events }) => ({ n, events }))
        : (await probeAttempts(run, req.testId)).map(({ n, events }) => ({ n, events }));
    if (!test && attempts.length === 0) {
      throw new Error(
        runState === 'running' || runState === 'stopping'
          ? `run ${req.runId} is still running and test ${JSON.stringify(req.testId)} has no trace yet (it has not started, or it is not in this run)`
          : `run ${req.runId} has no summary.json and no trace for test ${JSON.stringify(req.testId)}`,
      );
    }
    // The attempt the summary's result comes from, as the viewer finds it. Asked for even when
    // another attempt is shown: the summary's message comes from it, so its remembered values count.
    const reported = test && attempts.length > 0 ? await findReportedAttempt(test.status, attempts, async (a) => (await load(a)).resultStatus) : undefined;
    ctx.signal?.throwIfAborted();
    let attempt: Attempt | undefined;
    if (req.attempt !== undefined) {
      attempt = attempts.find((a) => a.n === req.attempt);
      if (!attempt) {
        throw new Error(
          `test ${JSON.stringify(req.testId)} in run ${req.runId} has no attempt ${req.attempt}; ` +
            (attempts.length ? `its attempts: ${attempts.map((a) => a.n).join(', ')}` : 'it has no trace'),
        );
      }
    } else {
      attempt = reported ?? attempts.at(-1);
    }
    let loaded: LoadedAttempt | undefined;
    if (attempt) {
      try {
        loaded = await load(attempt);
      } catch (err) {
        ctx.signal?.throwIfAborted();
        throw new Error(`attempt ${attempt.n} of test ${JSON.stringify(req.testId)}: ${run.rel}/${attempt.events} cannot be read: ${whyUnreadable(err)}`);
      }
    }
    return { test, runState, attempts, attempt, loaded };
  };

  let picked = await pick(stale);
  // The attempt summary.json names has no result line yet and is not older than it: a newer run
  // rewrote it (within the clock's resolution). An attempt older than the summary without one is
  // the summary's own (its sink stopped early) and is shown as it is.
  if (!stale && read && run.source === 'cli' && picked.loaded && picked.loaded.resultStatus === undefined && picked.loaded.mtimeMs >= read.mtimeMs) {
    stale = true;
    picked = await pick(true);
  }
  const { test, runState, attempts, attempt, loaded } = picked;

  // Remembered values next, in the shown attempt's records and the summary's texts.
  const memory = memoryMask(remembered);
  const records = loaded && memory ? maskRecords(loaded.records, memory, false, loaded.touched) : (loaded?.records ?? []);
  const shownText = (text: string): string => (memory ? memory(text) : text);
  const timeline: TestTimeline | undefined = loaded ? buildTimeline(records) : undefined;

  let attemptOut: TraceResult['attempt'] = null;
  if (attempt && loaded && timeline) {
    const r = timeline.result;
    attemptOut = {
      n: attempt.n,
      status: r ? r.status : null,
      verdict: r ? verdictOf(testVerdict(r)) : null,
      message: r ? clip(r.message, TEXT.message) : null,
      durationMs: r ? r.durationMs : null,
      costUsd: r && r.costUsd !== null ? r.costUsd + (r.teardownCostUsd ?? 0) : null,
      events: `${run.rel}/${attempt.events}`,
      complete: r !== undefined,
      badLines: loaded.badLines,
      truncated: loaded.truncated,
    };
  }

  let selected: TimelineStep | undefined;
  let why: TraceStepDetail['why'] = 'last';
  if (req.step !== undefined) {
    selected = timeline?.steps.find((s) => s.index === req.step);
    if (!selected) {
      const steps = timeline?.steps ?? [];
      throw new Error(
        `attempt ${attempt?.n ?? '-'} of test ${JSON.stringify(req.testId)} has no step ${req.step}; ` +
          (steps.length ? `its steps: ${steps[0]!.index}-${steps.at(-1)!.index}` : 'it has no steps yet'),
      );
    }
    why = 'requested';
  } else if (timeline) {
    const index = defaultStep(timeline);
    selected = timeline.steps.find((s) => s.index === index);
    why = selected?.status === 'passed' ? 'last' : 'not-passed';
  }
  ctx.signal?.throwIfAborted();
  // Pixels cannot be masked: no screenshot of a step whose records had a value masked, nor of an
  // attempt with a remembered value that could not be found to mask.
  const withheld = !selected || !loaded
    ? undefined
    : loaded.touched.has(selected.index)
      ? 'not sent inline: a secret or remembered value in this step\'s records was masked, and it may be on screen'
      : loaded.unfound.length > 0
        ? `not sent inline: the value remembered at step ${loaded.unfound[0]} could not be found in this attempt's trace to mask it, and it may be on screen`
        : undefined;
  const shown = selected && attempt ? await stepDetail(selected, why, records, run, attempt, req.includeScreenshot === true, withheld) : undefined;

  const head: Omit<TraceResult, 'steps' | 'omittedSteps' | 'next'> = {
    runId: req.runId,
    source: run.source,
    runState,
    artifactsDir: run.rel,
    test: {
      id: req.testId,
      name: clip(shownText(test?.name ?? req.testId), TEXT.name),
      file: test?.file ? clip(test.file, TEXT.reason) : null,
      status: testStatus(test, runState),
      verdict: test ? verdictOf(testVerdict(test)) : null,
      type: test?.type ?? null,
      message: test ? clip(shownText(test.message), TEXT.message) : null,
      durationMs: test?.durationMs ?? null,
      costUsd: test?.costUsd ?? null,
      attempts: attempts.length,
    },
    attempt: attemptOut,
    step: shown?.detail ?? null,
  };
  const steps = (timeline?.steps ?? []).map(stepSummary);
  const position = selected ? Math.max(0, steps.findIndex((s) => s.index === selected.index)) : 0;
  const result = fit({ ...head, next: nextHint(head, timeline, req.includeScreenshot === true, stale) }, steps, position, redact);
  return { result, ...(shown?.image && result.step?.screenshot?.inline ? { image: shown.image } : {}) };
}
