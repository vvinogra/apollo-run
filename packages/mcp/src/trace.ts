/**
 * One test attempt's trace, for inspect_trace. The run's artifacts are parsed by the report
 * viewer's own model (`@apollo-run/report-web`: summary.json, a test's attempts, events.jsonl into a
 * step timeline with verdict sources, replay-cache and cost fields, remember steps' values hidden),
 * so an agent reads what the viewer shows. This module picks the attempt (by default the one the
 * summary's result comes from, as the viewer picks it) and the step, adds the screen the step last
 * saw (the agent's compact element list), masks values, and bounds the result.
 *
 * Masking comes first. Right after parsing, every string of summary.json and of the attempt's
 * records goes through the server's redactor (`TraceContext.redact`), and every remembered value
 * found (see `rememberedValues`) is replaced by `${memory.<key>}`, before anything cuts a text (the
 * model's own truncation, `clip`, the element list's field limit), so a cut never leaves a prefix
 * of a value. Pixels cannot be masked, so no screenshot is sent inline (see `screenshotWithheld`)
 * of a step whose records hold a secret or remembered value (masked here or by the runner, or a
 * `${memory.x}` / `${secrets.x}` placeholder: the value may be on screen in a form text masking
 * cannot see), nor of any later step on the same device (as the runner's sink omits every
 * screenshot after a secret), nor of an attempt with a remembered value that was not found. A
 * runner that rewrote the attempt's events.jsonl with remembered values masked names their keys
 * on its result line (`memoryMasked: ["code"]`, never the values; it masks each attempt with the
 * values all attempts of the test remembered, and the list stays the attempt's own keys when that
 * second rewrite failed; an older runner wrote `true`, taken to cover the attempt's own keys only):
 * a remember step of a listed key left nothing to find and never counts as not found. A remember
 * step of another attempt of the test whose value this attempt's trace cannot show, under a key
 * not listed, counts as not found in it (listed, and no screenshot sent): the value can be on its
 * screens too. The other attempts are read for it through a small cache (by path, size,
 * modification time and inode; a file that names no remember step is not parsed), so a call
 * reads again only the files that changed since one last did.
 *
 * Files are read only below the run's directory: `artifacts/mcp/<run id>` (runs this or an earlier
 * server started) or, for the run id `cli`, `artifacts` (the last `apollo-run run` started from the
 * workspace root with the default `--artifacts`). `apollo-run run` replaces summary.json when its
 * first test asks for a device and rewrites it after every test with `state: "running"` until the
 * run ends: such a summary is the running run's own, its finished tests keep their results and the
 * others (type `not-finished`) are running, or unfinished once nothing in the run has changed for
 * UNFINISHED_AFTER_MS, as the report viewer reads it. An older apollo-run left the previous run's
 * summary.json in place until its own run ended, so a finished summary.json that an attempt written
 * after it disagrees with is another run's and is ignored: see `summaryAgrees`. That directory must be a real
 * directory (not a symlink) that stays inside the workspace once resolved. Every file below it is
 * opened with `openInside` (no `..`, no symlink out of the directory, O_NOFOLLOW on the last
 * component), non-blocking, and read bounded: summary.json up to MAX_SUMMARY_BYTES, the first
 * MAX_EVENTS_BYTES of an events.jsonl, a screenshot only when it is at most
 * MAX_INLINE_SCREENSHOT_BYTES. At most MAX_CONCURRENT_TRACES calls read at once.
 */
import { ToolError } from './errors.js';
import { constants as fsConstants } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { formatObservation, screenSize } from '@apollo-run/agent';
import { findNodes, readText } from '@apollo-run/assertions';
import type { Observation, UiNode } from '@apollo-run/devices';
import {
  attemptDir,
  buildTimeline,
  defaultStep,
  EVENTS_FILE,
  findReportedAttempt,
  isRunningSummary,
  isSafeSegment,
  lastChange,
  MAX_ATTEMPTS,
  MAX_SUMMARY_BYTES,
  parseJsonl,
  parseSummary,
  reportedResultStatus,
  scanRun,
  STEP_STATUSES,
  SUMMARY_FILE,
  testAttempts,
  testVerdict,
  UNFINISHED_AFTER_MS,
  VERDICT_SOURCES,
  type Attempt,
  type RunSummary,
  type SummaryTest,
  type TestTimeline,
  type TimelineStep,
  type Verdict,
} from '@apollo-run/report-web';
import { NOT_FINISHED_TYPE } from '@apollo-run/runner';
import { openInside, PathEscapeError, REDACTED, safeJoin, secretForms } from '@apollo-run/security';
import { z } from 'zod';
import { imageScale, imageSize, imageType } from './image-size.js';
import { RUN_ID, RUNS_DIR } from './runs.js';

/** The run id that names the last `apollo-run run` started from the workspace root (CLI_ARTIFACTS_DIR). */
export const CLI_RUN_ID = 'cli';
/** `apollo-run run`'s default `--artifacts`, relative to the workspace root. */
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
/**
 * Passed remember steps per attempt whose value is looked for on the screens and in the later
 * steps; past it, only the values later selectors fill in count, else the value is not found.
 */
const MAX_REMEMBER_STEPS = 64;
/** Distinct remembered values masked per call; a remember step whose value does not fit counts as not found. */
export const MAX_MEMORY_VALUES = 128;
/** Most keys listed in `unmaskedMemory` (the rest are counted in `next`), and their longest length. */
const MAX_UNMASKED_LISTED = 20;
const MAX_UNMASKED_KEY = 100;
/**
 * A secret or remembered value was in this string: masked (`***` by the server's redactor,
 * `${memory.x}` here or by the runner) or a placeholder the runner filled in (`${secrets.x}`,
 * `${memory.x}`).
 */
const VALUE_MARKER = new RegExp(`\\$\\{(?:memory|secrets)\\.|${REDACTED.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`);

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
      /** The pixel size of the image sent inline, read from its header; null when not sent or not readable. */
      width: z.number().int().nullable(),
      height: z.number().int().nullable(),
      /** What turns a position in the image sent inline into the units of observation.screen and the elements' bounds (image-size.ts imageScale); null when unknown. */
      scale: z.number().nullable(),
      /** Why it was not sent inline, when asked for. */
      note: z.string().nullable(),
    })
    .nullable(),
});
export type TraceStepDetail = z.infer<typeof TraceStepDetail>;

/** What inspect_trace returns. */
export const TraceResult = z.object({
  runId: z.string(),
  /** `mcp`: a run under artifacts/mcp; `cli`: the last `apollo-run run` under artifacts. */
  source: z.enum(['mcp', 'cli']),
  /**
   * `running` / `stopping`: a run still going (of this server, or for `cli` an `apollo-run run` whose
   * summary.json says `running`), so the trace is partial; `unfinished`: no summary.json (or, for
   * `cli`, one older than the test's events: a newer run's) and not running here, or a summary.json
   * that says `running` in a run where nothing has changed for 10 minutes (stopped or killed).
   */
  runState: z.enum(['running', 'stopping', 'done', 'unfinished']),
  /** The run's directory, relative to the workspace root. */
  artifactsDir: z.string(),
  test: z.object({
    id: z.string(),
    name: z.string(),
    file: z.string().nullable(),
    /** From summary.json; `running` / `unfinished` before it is written, or while it lists the test as not finished. */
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
  /**
   * The memory keys (never the values) of remembered values that could not be found or confirmed
   * in the trace to mask (of the attempt shown and the one the summary reports; at most 20, `next`
   * counts the rest): they may appear in its text as they are, and no screenshot of the attempt is
   * sent. Values shorter than 3 characters are never masked and not listed.
   */
  unmaskedMemory: z.array(z.string()),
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
): Promise<{ data: Buffer; size: number; truncated: boolean; mtimeMs: number; ino: number }> {
  const fh = await openInside(root, parts, READ_FLAGS);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new NotAFileError();
    if (mode === 'whole' && st.size > maxBytes) return { data: Buffer.alloc(0), size: st.size, truncated: true, mtimeMs: st.mtimeMs, ino: st.ino };
    const want = Math.min(st.size, maxBytes);
    const data = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const { bytesRead } = await fh.read(data, got, want - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return { data: data.subarray(0, got), size: st.size, truncated: st.size > got, mtimeMs: st.mtimeMs, ino: st.ino };
  } finally {
    await fh.close();
  }
}

/** The status of a regular file below `root` (opened as readInside opens it), or undefined when there is none or it is refused. */
async function statInside(root: string, parts: readonly string[]): Promise<{ isFile: boolean; mtimeMs: number; size: number; ino: number } | undefined> {
  let fh;
  try {
    fh = await openInside(root, parts, READ_FLAGS);
  } catch {
    return undefined;
  }
  try {
    const st = await fh.stat();
    return { isFile: st.isFile(), mtimeMs: st.mtimeMs, size: st.size, ino: st.ino };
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
 * CODE_KEYS values). A step with a string that `mask` changed or that holds a VALUE_MARKER once
 * masked (the runner masked it, or it is a placeholder) is added to `touched`: `owner` is the step
 * of the record, and in a result line each record of its `steps` (and `teardown.steps`) owns its own.
 */
function maskTree(v: unknown, mask: Mask, codes: boolean, touched?: Set<number>, owner?: number, key?: string, inResult = false, depth = 0): unknown {
  if (typeof v === 'string') {
    if (!codes && key !== undefined && CODE_KEYS.has(key)) return v;
    const out = mask(v);
    if (owner !== undefined && touched && (out !== v || VALUE_MARKER.test(out))) touched.add(owner);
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
  /** The remember step it is masked for (for a fill with no remember step before it, the step that filled it in). */
  step: number;
}

/** A passed remember step whose value was not found or confirmed; `key` as its text names it. */
interface Unfound {
  step: number;
  key: string;
  /** Set when the step is another attempt's (see readTraceNow): its value may be on this attempt's screens too. */
  attempt?: number;
}

/** Each value's forms (plain, URL, JSON, HTML, base64; `@apollo-run/security` secretForms) replaced by `${memory.<key>}`. */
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
/** The key part of a remember step's text, whatever it holds (a key the vault scrubbed a secret out of). */
const REMEMBER_KEY_LOOSE = /^remember ([^\n]{1,100}?): text of /;
/**
 * runTest's message for a passed remember step: the value's length and the selector, filled in, as
 * JSON (a newer runner, appolo-ins.5, writes its `${memory.x}` placeholders back instead).
 */
const REMEMBERED_MESSAGE = /^remembered ([A-Za-z0-9_-]+) \(([0-9]{1,9}) characters\) from (?=")/;
/** runTest's message for a failed one: the reader's words, which start with the filled-in selector as JSON. */
const REMEMBER_FAILED_MESSAGE = /^remember ([A-Za-z0-9_-]+): (?=")/;
const MEMORY_PLACEHOLDER = /\$\{memory\.([A-Za-z0-9_-]+)\}/;
const MEMORY_PLACEHOLDERS = new RegExp(MEMORY_PLACEHOLDER.source, 'g');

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
function fillsOf(template: string, filled: string): { key: string; value: string }[] {
  const parts = template.split(new RegExp(MEMORY_PLACEHOLDER.source));
  if (parts.length < 3) return [];
  const literals = parts.filter((_, i) => i % 2 === 0);
  const keys = parts.filter((_, i) => i % 2 === 1);
  const head = literals[0]!;
  const tail = literals.at(-1)!;
  if (!filled.startsWith(head) || !filled.endsWith(tail)) return [];
  const end = filled.length - tail.length;
  const out: { key: string; value: string }[] = [];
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

/** The selector of an assert step's assertion (its text is the assertion as JSON), when it holds `${memory.x}`. */
function assertSelector(text: string): string | undefined {
  let a: unknown;
  try {
    a = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRec(a)) return undefined;
  const selector = a.visible ?? a.not_visible ?? a.checked ?? a.unchecked ?? a.enabled ?? a.disabled ?? (isRec(a.text_equals) ? a.text_equals.target : undefined);
  return typeof selector === 'string' && MEMORY_PLACEHOLDER.test(selector) ? selector : undefined;
}

/** Whether a string of `v` (at most MAX_DEPTH deep) passes `test`. */
function someString(v: unknown, test: (s: string) => boolean, depth = 0): boolean {
  if (typeof v === 'string') return test(v);
  if (depth >= MAX_DEPTH || typeof v !== 'object' || v === null) return false;
  return (Array.isArray(v) ? v : Object.values(v)).some((item) => someString(item, test, depth + 1));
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
 * The texts `selectors` read on a recorded screen: what the runner's reader (`@apollo-run/assertions`
 * readText) reads, and the text and label of every element a selector matches.
 */
function readings(selectors: readonly string[], recorded: Rec | undefined): Set<string> {
  const found = new Set<string>();
  if (!recorded) return found;
  const observation = toObservation(recorded, Number.POSITIVE_INFINITY);
  for (const selector of selectors) {
    try {
      const read = readText(selector, observation);
      if (read.value !== undefined) found.add(read.value);
      for (const n of findNodes(observation.hierarchy, selector, observation.screen)) {
        for (const text of [n.text, n.label]) {
          const value = text?.normalize('NFC').trim();
          if (value) found.add(value);
        }
      }
    } catch {
      // A selector the reader refuses: nothing read back.
    }
  }
  return found;
}

/** What an attempt's records say about one step, for finding remembered values. */
interface StepFacts {
  /** Position of its first record (step-start, else step-end, else the result line). */
  at: number;
  device?: string;
  text?: string;
  kind?: string;
  status?: unknown;
  message?: string;
  /** Its records, and its entries in the result line. */
  records: unknown[];
  /** The texts its agent typed (input_text). */
  typed: string[];
  /** The filled-in selectors its assertion messages quote, and its assertion diffs' selectors. */
  selectors: string[];
}

/**
 * The values the attempt's `remember` steps kept, as far as its records show them, and the passed
 * remember steps whose value was not found. The runner never writes the value itself. A passed
 * step's value is the text of the length its message gives that is:
 * - filled in for its `${memory.<key>}` by a later remember or assert step's selector, as the
 *   step's message quotes it (or its assertion diff), before the key is remembered again;
 * - typed (input_text) by a later step that uses `${memory.<key>}`;
 * - read back from the screens around the step (its selector, as its message quotes it, and with
 *   the values found so far filled into the `${memory.x}` a newer runner writes back, on the last
 *   screen recorded on its device before it and the first after it), when confirmed: read on both
 *   screens, read on one while the other reads `${memory.<key>}` (a newer runner masked it there),
 *   or found verbatim in a later step that uses `${memory.<key>}`.
 * A text read back but not confirmed is masked all the same, and the step counts as not found.
 * Values shorter than MIN_MEMORY_VALUE_LENGTH are never masked, so they are not looked for.
 */
function rememberedValues(records: readonly unknown[]): { values: MemoryValue[]; unfound: Unfound[] } {
  const steps = new Map<number, StepFacts>();
  const factsOf = (index: number, pos: number): StepFacts => {
    let f = steps.get(index);
    if (!f) steps.set(index, (f = { at: pos, records: [], typed: [], selectors: [] }));
    return f;
  };
  const noteStep = (f: StepFacts, s: Rec): void => {
    if (typeof s.device === 'string') f.device ??= s.device;
    if (typeof s.text === 'string') f.text ??= s.text;
    if (typeof s.kind === 'string') f.kind ??= s.kind;
    if (f.message === undefined && typeof s.message === 'string') {
      f.message = s.message;
      f.status = s.status;
    }
    if (typeof s.message === 'string') {
      const quoted = jsonStringAt(s.message, 0);
      if (quoted !== undefined) f.selectors.push(quoted);
    }
    const diff = isRec(s.assertion) && isRec(s.assertion.diff) ? s.assertion.diff : isRec(s.diff) ? s.diff : undefined;
    if (diff && typeof diff.selector === 'string') f.selectors.push(diff.selector);
  };
  const observations: { pos: number; index: number; observation: Rec }[] = [];
  records.forEach((r, pos) => {
    if (!isRec(r)) return;
    if (r.type === 'result') {
      if (!isRec(r.result)) return;
      for (const list of [r.result.steps, isRec(r.result.teardown) ? r.result.teardown.steps : undefined]) {
        if (!Array.isArray(list)) continue;
        for (const s of list) {
          const index = isRec(s) ? stepIndex(s.index) : undefined;
          if (index === undefined) continue;
          const f = factsOf(index, pos);
          f.records.push(s);
          noteStep(f, s as Rec);
        }
      }
      return;
    }
    const index = recordStep(r);
    if (index === undefined) return;
    const f = factsOf(index, pos);
    f.records.push(r);
    if (r.type === 'step-start') {
      noteStep(f, { device: r.device, text: r.text, kind: r.kind });
    } else if (r.type === 'step-end' && isRec(r.step)) {
      noteStep(f, r.step);
    } else if (r.type === 'assertion' && isRec(r.assertion)) {
      noteStep(f, { message: r.assertion.message, diff: r.assertion.diff, status: r.assertion.status });
    } else if (r.type === 'agent' && isRec(r.event)) {
      const e = r.event;
      if (e.type === 'observe' && isRec(e.observation)) observations.push({ pos, index, observation: e.observation });
      if (e.type === 'act' && isRec(e.action) && e.action.type === 'input_text' && typeof e.action.text === 'string') f.typed.push(e.action.text);
    }
  });
  const ordered = [...steps.entries()].sort((a, b) => a[0] - b[0]);
  /** Per key, ascending: its passed remember steps, the steps that use it, and its fills. */
  const remembersOf = new Map<string, number[]>();
  const usersOf = new Map<string, number[]>();
  const fillsOfKey = new Map<string, { at: number; value: string }[]>();
  const push = <T>(m: Map<string, T[]>, key: string, item: T): void => {
    const list = m.get(key);
    if (list) list.push(item);
    else m.set(key, [item]);
  };
  for (const [index, f] of ordered) {
    const key = f.kind === 'remember' && f.status === 'passed' && f.message !== undefined ? REMEMBERED_MESSAGE.exec(f.message)?.[1] : undefined;
    if (key !== undefined) push(remembersOf, key, index);
    if (f.text === undefined || !f.text.includes('${memory.')) continue;
    for (const key of new Set(Array.from(f.text.matchAll(MEMORY_PLACEHOLDERS), (m) => m[1]!))) push(usersOf, key, index);
    // The values its selector filled in, where the runner quotes them: a remember step's message
    // (passed or not), an assert step's messages and diffs.
    if (f.message === undefined) continue;
    if (f.kind === 'remember') {
      const text = REMEMBER_STEP_TEXT.exec(f.text);
      const said = REMEMBERED_MESSAGE.exec(f.message) ?? REMEMBER_FAILED_MESSAGE.exec(f.message);
      const filled = said ? jsonStringAt(f.message, said[0].length) : undefined;
      if (text && filled !== undefined) for (const v of fillsOf(text[2]!, filled)) push(fillsOfKey, v.key, { at: index, value: v.value });
    } else if (f.kind === 'assert') {
      const template = assertSelector(f.text);
      if (template !== undefined) for (const filled of f.selectors) for (const v of fillsOf(template, filled)) push(fillsOfKey, v.key, { at: index, value: v.value });
    }
  }
  /** The position in an ascending list of its first entry after `x` (binary search). */
  const firstAfter = <T>(list: readonly T[], at: (item: T) => number, x: number): number => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (at(list[mid]!) <= x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  /** The entries of an ascending list in (after, upTo]. */
  const within = <T>(list: readonly T[] | undefined, at: (item: T) => number, after: number, upTo: number): T[] => {
    const out: T[] = [];
    if (!list) return out;
    for (let i = firstAfter(list, at, after); i < list.length && at(list[i]!) <= upTo; i++) out.push(list[i]!);
    return out;
  };
  const self = (n: number): number => n;

  const values: MemoryValue[] = [];
  const unfound: Unfound[] = [];
  /** The value each key has after the remember steps handled so far. */
  const known = new Map<string, string>();
  let searches = 0;
  for (const [index, f] of ordered) {
    if (f.kind !== 'remember' || f.status !== 'passed' || f.text === undefined || f.message === undefined) continue;
    const said = REMEMBERED_MESSAGE.exec(f.message);
    const quoted = said ? jsonStringAt(f.message, said[0].length) : undefined;
    if (!said || quoted === undefined) {
      unfound.push({ step: index, key: REMEMBER_KEY_LOOSE.exec(f.text)?.[1] ?? '?' });
      continue;
    }
    const key = said[1]!;
    const length = Number(said[2]);
    if (length < MIN_MEMORY_VALUE_LENGTH) continue;
    const placeholder = `\${memory.${key}}`;
    // The steps that can hold this value: up to the next passed remember step of the same key.
    const same = remembersOf.get(key)!;
    const until = same[firstAfter(same, self, index)] ?? Number.POSITIVE_INFINITY;
    const fits = (v: string): boolean => v.length === length && !v.includes('${');
    const accepted = new Set(within(fillsOfKey.get(key), (v) => v.at, index, until).map((v) => v.value).filter(fits));
    let candidates: string[] = [];
    if (searches < MAX_REMEMBER_STEPS) {
      searches++;
      const uses = within(usersOf.get(key), self, index, until).map((j) => steps.get(j)!);
      for (const g of uses) for (const typed of g.typed) if (fits(typed)) accepted.add(typed);
      const near = observations.filter((o) => o.index !== index && steps.get(o.index)?.device === f.device);
      const selectors = [quoted];
      const filled = quoted.replace(MEMORY_PLACEHOLDERS, (m, k: string) => known.get(k) ?? m);
      if (filled !== quoted) selectors.push(filled);
      const before = readings(selectors, near.findLast((o) => o.pos < f.at)?.observation);
      const after = readings(selectors, near.find((o) => o.pos > f.at)?.observation);
      candidates = [...new Set([...before, ...after])].filter(fits);
      for (const c of candidates) {
        const onBoth = (before.has(c) || before.has(placeholder)) && (after.has(c) || after.has(placeholder));
        if (onBoth || uses.some((g) => g.records.some((r) => someString(r, (s) => s.includes(c))))) accepted.add(c);
      }
    }
    if (accepted.size === 0) {
      for (const value of candidates) values.push({ key, value, step: index });
      unfound.push({ step: index, key });
      continue;
    }
    for (const value of accepted) values.push({ key, value, step: index });
    known.set(key, accepted.values().next().value!);
  }
  // Every fill is masked, under the remember step it belongs to (the key's last one before it).
  for (const [key, list] of fillsOfKey) {
    const remembers = remembersOf.get(key) ?? [];
    for (const v of list) values.push({ key, value: v.value, step: remembers[firstAfter(remembers, self, v.at - 1) - 1] ?? v.at });
  }
  return { values, unfound };
}

/**
 * Adds the values to `into` that are long enough to mask and not there yet, up to
 * MAX_MEMORY_VALUES. Returns the ones that did not fit.
 */
function addValues(into: MemoryValue[], values: readonly MemoryValue[]): MemoryValue[] {
  const dropped: MemoryValue[] = [];
  for (const v of values) {
    if (v.value.length < MIN_MEMORY_VALUE_LENGTH || v.value.includes('${')) continue;
    if (into.some((have) => have.value === v.value)) continue;
    if (into.length >= MAX_MEMORY_VALUES) dropped.push(v);
    else into.push(v);
  }
  return dropped;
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
    throw new ToolError(
      'not_found',
      source === 'cli'
        ? `no ${CLI_ARTIFACTS_DIR}/ directory in this workspace: runId "${CLI_RUN_ID}" reads the last \`apollo-run run\` started from the workspace root with the default --artifacts`
        : `no run ${runId} in this workspace (no ${rel}); run ids come from run_tests or get_run`,
    );
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`run ${runId}: ${rel} is not a directory (a symlink is refused)`);
  return { dir, rel, source };
}

/** A test's entry of summary.json as the runner wrote it (masked): the texts the attempts' result lines are compared with. */
interface RawSummaryTest {
  message: string | undefined;
  flakyFailures: string[];
}

/**
 * The run's summary.json, its strings masked with `redact` right after parsing, or undefined before
 * it is written. `running`: `apollo-run run` wrote it while the run was still going (isRunningSummary).
 */
async function readSummary(run: RunDir, redact: Mask): Promise<{ summary: RunSummary; raw: Map<string, RawSummaryTest>; mtimeMs: number; running: boolean } | undefined> {
  let read;
  try {
    read = await readInside(run.dir, [SUMMARY_FILE], MAX_SUMMARY_BYTES, 'whole');
  } catch (err) {
    if (isMissing(err) && !(err instanceof PathEscapeError)) return undefined;
    throw new Error(`${run.rel}/${SUMMARY_FILE} cannot be read: ${whyUnreadable(err)}`);
  }
  if (read.truncated) throw new Error(`${run.rel}/${SUMMARY_FILE} cannot be read: it is over ${MAX_SUMMARY_BYTES} bytes`);
  let masked: unknown;
  let summary: RunSummary | undefined;
  try {
    masked = maskTree(JSON.parse(read.data.toString('utf8')), redact, true);
    summary = parseSummary(masked);
  } catch {
    summary = undefined;
  }
  if (!summary) throw new Error(`${run.rel}/${SUMMARY_FILE} is not a run summary`);
  const raw = new Map<string, RawSummaryTest>();
  const tests = isRec(masked) && Array.isArray(masked.tests) ? masked.tests : [];
  for (const t of tests) {
    if (!isRec(t) || typeof t.id !== 'string' || raw.has(t.id)) continue;
    const flaky = Array.isArray(t.flakyFailures) ? t.flakyFailures.filter((m): m is string => typeof m === 'string') : [];
    raw.set(t.id, { message: typeof t.message === 'string' ? t.message : undefined, flakyFailures: flaky });
  }
  return { summary, raw, mtimeMs: read.mtimeMs, running: isRunningSummary(masked) };
}

/**
 * A summary.json written while its run was still going (`running`): whether the run has stopped
 * writing since (nothing in it changed for UNFINISHED_AFTER_MS: stopped or killed, as the report
 * viewer decides it, lastChange over the run's attempts) and when the summary was last written.
 */
async function liveSummaryState(run: RunDir, summaryMtimeMs: number): Promise<{ stopped: boolean; writtenAt: number }> {
  const since = Date.now() - UNFINISHED_AFTER_MS;
  let changed = summaryMtimeMs;
  if (changed < since) {
    const { attempts } = await scanRun(run.dir, []);
    changed = Math.max(changed, await lastChange(run.dir, [], attempts, since));
  }
  return { stopped: changed < since, writtenAt: summaryMtimeMs };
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

/**
 * What the result line says the runner masked in the file (jsonlSink, appolo-gqi.6): `memoryMasked`
 * lists the keys whose values it masked (sorted names); an older runner wrote `true`, which is
 * taken to cover only the attempt's own keys (`'own'`: it may have been written at the attempt's
 * finish, before the values of the test's other attempts were known). Undefined: not masked.
 */
function runnerMasked(records: readonly unknown[]): ReadonlySet<string> | 'own' | undefined {
  const last = records.findLast((r) => isRec(r) && r.type === 'result');
  if (!isRec(last)) return undefined;
  const flag = last.memoryMasked;
  if (flag === true) return 'own';
  if (!Array.isArray(flag)) return undefined;
  return new Set(flag.filter((k): k is string => typeof k === 'string'));
}

/** What an attempt's events.jsonl says of its remembered values, for the check of another attempt of the test (readTraceNow). */
interface AttemptMemory {
  /** The values found in its text (the attempt shown is masked with them too). */
  values: MemoryValue[];
  /** Its passed remember steps whose value is not in its text (the runner masked it there, or it was not found). */
  hidden: Unfound[];
}

/** An events.jsonl's AttemptMemory, with what says the file is unchanged since it was read. */
interface CachedMemory {
  size: number;
  mtimeMs: number;
  ino: number;
  memory: AttemptMemory;
}

/** How many events.jsonl files' AttemptMemory are kept between calls (see memoryCacheFor). */
export const MAX_CACHED_ATTEMPTS = 64;

/** No redactor (TraceContext.redact unset): one function, so its cache is kept between calls too. */
const NO_REDACT: Mask = (text) => text;

/**
 * Each events.jsonl's AttemptMemory, by path, kept while its size, modification time and inode
 * are the same (a runner's rewrite renames a new file over it), so a call that checks the other
 * attempts of a test (up to MAX_ATTEMPTS, each read up to MAX_EVENTS_BYTES) reads and parses only
 * those that changed since a call last did. Per redactor (secrets are masked before values are
 * looked for); at most MAX_CACHED_ATTEMPTS entries each, the least recently used dropped first.
 * It holds what the files hold (keys, and values found in an attempt the runner did not mask).
 */
const memoryCache = new WeakMap<Mask, Map<string, CachedMemory>>();

function memoryCacheFor(redact: Mask): Map<string, CachedMemory> {
  let cache = memoryCache.get(redact);
  if (!cache) memoryCache.set(redact, (cache = new Map()));
  return cache;
}

/** Keeps `entry` for `file` as the most recently used, dropping the least recently used past MAX_CACHED_ATTEMPTS. */
function cacheMemory(cache: Map<string, CachedMemory>, file: string, entry: CachedMemory): void {
  cache.delete(file);
  cache.set(file, entry);
  while (cache.size > MAX_CACHED_ATTEMPTS) cache.delete(cache.keys().next().value!);
}

/**
 * An attempt's AttemptMemory from its events.jsonl as read. Only a file that names a remember step
 * or a `${memory.x}` placeholder can hold one (rememberedValues looks for nothing else), so any
 * other file is not parsed.
 */
function attemptMemoryOf(data: Buffer, truncated: boolean, redact: Mask): AttemptMemory {
  if (!data.includes('remember') && !data.includes('{memory.')) return { values: [], hidden: [] };
  const parsed = parseEvents(data, truncated);
  const found = rememberedValues(maskRecords(parsed.records, redact, true, new Set()));
  return { values: found.values, hidden: found.unfound };
}

/** The attempt's last result line: its status (as buildTimeline reads it) and message as written; undefined when it has none. */
function resultLineOf(records: readonly unknown[]): { status: string; message: string | undefined } | undefined {
  for (let i = records.length - 1; i >= 0; i--) {
    const r = records[i];
    if (!isRec(r) || r.type !== 'result' || !isRec(r.result)) continue;
    const status = r.result.status;
    return {
      status: typeof status === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(status) ? status : 'error',
      message: typeof r.result.message === 'string' ? r.result.message : undefined,
    };
  }
  return undefined;
}

/** One attempt's events.jsonl, read and parsed, its strings masked with the server's redactor. */
interface LoadedAttempt {
  n: number;
  records: unknown[];
  /** Steps whose records hold a secret or remembered value (see maskTree); the memory pass adds to it. */
  touched: Set<number>;
  /**
   * Passed remember steps whose value was not found or confirmed, or did not fit MAX_MEMORY_VALUES;
   * none when the runner masked the attempt (`masked`). readTraceNow adds other attempts' to it.
   */
  unfound: Unfound[];
  /**
   * The keys the runner masked the attempt's events for (its result line's `memoryMasked`; for an
   * older runner's `true`, the attempt's own remember steps' keys); empty when it did not mask it.
   * A remember step of this attempt or another whose key is not in it counts as not found here.
   */
  covered: ReadonlySet<string>;
  badLines: number;
  truncated: boolean;
  mtimeMs: number;
  result: { status: string; message: string | undefined } | undefined;
}

/** runSuite appends this to the kept attempt's message when a retry was skipped (packages/runner run-suite.ts). */
const NOT_RETRIED_SUFFIX = ' (not retried: device still busy)';

/**
 * Whether summary.json is the run that wrote these attempts (for `cli`, whose artifacts/ a newer
 * `apollo-run run` rewrites): every attempt written after it, or as it was (`recent`), is one the
 * summary lists and agrees with it. The attempt the summary's result comes from
 * (findReportedAttempt) has a result line with the status the summary implies
 * (reportedResultStatus) and the summary's message; one before it has a message the summary
 * lists in flakyFailures; one after it ended in an error (a retry runSuite did not keep).
 */
async function summaryAgrees(
  summary: { summary: RunSummary; raw: Map<string, RawSummaryTest> },
  testId: string,
  recent: readonly Attempt[],
  load: (a: Attempt) => Promise<LoadedAttempt>,
): Promise<boolean> {
  const test = summary.summary.tests.find((t) => t.id === testId);
  const raw = summary.raw.get(testId);
  if (!test || !raw) return false;
  const listed = testAttempts(test).filter((a) => a.events.split('/').every(isSafeSegment));
  const want = reportedResultStatus(test.status);
  const reported = await findReportedAttempt(test.status, listed, async (a) => (await load(a)).result?.status);
  if (!reported || want === undefined) return false;
  for (const a of recent) {
    if (!listed.some((l) => l.n === a.n)) return false;
    let line: LoadedAttempt['result'];
    try {
      line = (await load(a)).result;
    } catch {
      return false;
    }
    if (!line || line.message === undefined) return false;
    if (a.n === reported.n) {
      if (line.status !== want || (raw.message !== line.message && raw.message !== `${line.message}${NOT_RETRIED_SUFFIX}`)) return false;
    } else if (a.n < reported.n) {
      if (!raw.flakyFailures.includes(line.message)) return false;
    } else if (line.status !== 'error') {
      return false;
    }
  }
  return true;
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

/** The `observation` of the step's last observe event, as the sink wrote it. */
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
  const observation = obs ? observationSummary(obs) : null;
  const shot = s.shots.at(-1);
  let image: TraceImage | undefined;
  let screenshot: TraceStepDetail['screenshot'] = null;
  if (shot && 'omitted' in shot) {
    screenshot = {
      path: null,
      omitted: true,
      inline: false,
      bytes: null,
      width: null,
      height: null,
      scale: null,
      note: includeScreenshot ? 'the run left it out: a secret or remembered value may have been on screen' : null,
    };
  } else if (shot) {
    const parts = [...attemptDir(attempt).split('/'), shot.file];
    screenshot = { path: `${run.rel}/${parts.join('/')}`, omitted: false, inline: false, bytes: null, width: null, height: null, scale: null, note: null };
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
          // An agent that reads a position off the image needs its size, and the factor to the recorded screen's units.
          const size = imageSize(read.data);
          screenshot.width = size?.width ?? null;
          screenshot.height = size?.height ?? null;
          screenshot.scale = imageScale(observation?.screen, size) ?? null;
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
    observation,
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

/**
 * Why the selected step's screenshot may not be sent inline, or undefined when it may. Pixels
 * cannot be masked, and a value can be on screen in a form text masking cannot see (an OTP split
 * over one-digit boxes, `493 817`): so not when the step's records hold a secret or remembered
 * value (see maskTree), nor after such a step or a passed remember step (the value it read was on
 * screen) on the same device, as the runner's sink omits every screenshot after a secret; nor when
 * a remembered value of the attempt was not found to mask.
 */
function screenshotWithheld(selected: TimelineStep, steps: readonly TimelineStep[], loaded: LoadedAttempt): string | undefined {
  if (loaded.touched.has(selected.index)) {
    return 'not sent inline: this step\'s records hold a secret or remembered value (masked, or as a placeholder), and it may be on screen';
  }
  const device = selected.device ?? null;
  const earlier = steps.find((s) => s.index < selected.index && (s.device ?? null) === device
    && (loaded.touched.has(s.index) || (s.kind === 'remember' && s.status === 'passed')));
  if (earlier) {
    return `not sent inline: step ${earlier.index} on this device ${earlier.kind === 'remember' ? 'read a value to remember' : 'held a secret or remembered value'}, and it may still be on screen`;
  }
  const first = loaded.unfound[0];
  if (first === undefined) return undefined;
  return first.attempt === undefined
    ? `not sent inline: the value remembered at step ${first.step} could not be found in this attempt's trace to mask it, and it may be on screen`
    : `not sent inline: attempt ${first.attempt} remembered a value at step ${first.step} that this attempt's trace, which the runner did not mask, cannot show to mask it, and it may be on screen`;
}

function nextHint(
  r: Omit<TraceResult, 'steps' | 'omittedSteps' | 'next'>,
  timeline: TestTimeline | undefined,
  includeScreenshot: boolean,
  staleSummary: boolean,
  /** Keys not found, listed or not. */
  unmaskedTotal: number,
  /** The summary.json says `running` (liveSummaryState); undefined when it is a finished run's or there is none. */
  live?: { stopped: boolean; writtenAt: number },
): string {
  const tips: string[] = [];
  if (staleSummary) {
    tips.push(
      `${CLI_ARTIFACTS_DIR}/${SUMMARY_FILE} does not match this test's events written after it, so it belongs to an earlier \`apollo-run run\` and is ignored: ` +
        'a newer run is writing these files (or stopped before its summary), so this trace is partial; call inspect_trace again once that run ends.',
    );
  }
  if (unmaskedTotal > 0) {
    const more = unmaskedTotal - r.unmaskedMemory.length;
    tips.push(
      `The value of ${r.unmaskedMemory.map((k) => `\${memory.${k}}`).join(', ')}${more > 0 ? ` and ${more} more` : ''} could not be found in the trace to mask it: ` +
        'it may appear in this result as it is, and no screenshot of the attempt is sent.',
    );
  }
  if (r.runState === 'running' || r.runState === 'stopping') {
    tips.push(
      r.source === 'cli'
        ? `The apollo-run run writing ${r.artifactsDir} is still running, so this trace is partial: call inspect_trace again later.`
        : `Run ${r.runId} is still running, so this trace is partial: call inspect_trace again later, or get_run with waitS to wait for the run.`,
    );
  }
  if (live?.stopped) {
    tips.push(
      `${r.artifactsDir}/${SUMMARY_FILE} says the run was still going when it was last written (${new Date(live.writtenAt).toISOString()}), ` +
        `and nothing in the run has changed for over ${Math.round(UNFINISHED_AFTER_MS / 60_000)} minutes: the run never finished (it was stopped or killed), so this trace is what it left.`,
    );
  }
  const steps = timeline?.steps ?? [];
  if (steps.length > 1) tips.push(`Pass step (${steps[0]!.index}-${steps.at(-1)!.index}) to see another step.`);
  if (r.test.attempts > 1) tips.push(`Pass attempt (1-${r.test.attempts}) to see another attempt.`);
  if (!includeScreenshot && r.step?.screenshot?.path) tips.push('Pass includeScreenshot true to get the screenshot as an image.');
  if (r.attempt === null) {
    tips.push(r.test.status !== 'skipped'
      ? 'The test has no trace yet.'
      : r.test.type === 'platform'
        ? 'The test was skipped for its platform (its message says why), so it has no trace.'
        : 'The test did not start, so it has no trace.');
  }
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
  const redact: Mask = ctx.redact ?? NO_REDACT;
  const cache = memoryCacheFor(redact);
  const run = await runDirOf(ctx.root, req.runId);
  ctx.signal?.throwIfAborted();
  const read = await readSummary(run, redact);
  // A summary.json `apollo-run run` is still writing (`state: running`): the running run's own, never
  // an earlier run's (see the top of this file), so it is not checked against newer events below.
  const live = read?.running ? await liveSummaryState(run, read.mtimeMs) : undefined;

  /** Remembered values of every attempt loaded: the summary's message can quote any of them. */
  const remembered: MemoryValue[] = [];
  /** Each attempt loaded: the remember steps whose value was not found. */
  const unfoundOf = new Map<number, Unfound[]>();
  /**
   * Each attempt loaded: the remember steps whose value is not in its text, whether or not the
   * runner masked it there (a runner-masked attempt's are all of them).
   */
  const hiddenOf = new Map<number, Unfound[]>();
  /** Only the last attempt loaded is kept: an events.jsonl can be MAX_EVENTS_BYTES. */
  let kept: LoadedAttempt | undefined;
  const load = async (a: Attempt): Promise<LoadedAttempt> => {
    if (kept?.n === a.n) return kept;
    ctx.signal?.throwIfAborted();
    kept = undefined;
    const parts = a.events.split('/');
    const file = await readInside(run.dir, parts, MAX_EVENTS_BYTES, 'head');
    const parsed = parseEvents(file.data, file.truncated);
    const touched = new Set<number>();
    // Secrets first, right after parsing: nothing below reads an unmasked string.
    const records = maskRecords(parsed.records, redact, true, touched);
    const found = rememberedValues(records);
    cacheMemory(cache, path.join(run.dir, ...parts), { size: file.size, mtimeMs: file.mtimeMs, ino: file.ino, memory: { values: found.values, hidden: found.unfound } });
    // A runner that rewrote the attempt's events with remembered values masked (appolo-gqi.6) names
    // their keys on the result line: those values are left nowhere in its text to find, so a remember
    // step of such a key does not count as not found. An older runner's `true` covers the attempt's own.
    const flag = runnerMasked(records);
    const covered: ReadonlySet<string> = flag === 'own' ? new Set([...found.unfound, ...found.values].map((x) => x.key)) : (flag ?? new Set());
    const unfound = found.unfound.filter((u) => !covered.has(u.key));
    const hidden = withOverflow(found.unfound, found.values);
    // A value that does not fit MAX_MEMORY_VALUES is not masked: its step counts as not found.
    const listed = new Set(unfound.map((u) => u.step));
    for (const u of hidden) if (!listed.has(u.step) && !found.unfound.includes(u)) unfound.push(u);
    unfound.sort((x, y) => x.step - y.step);
    unfoundOf.set(a.n, unfound);
    hiddenOf.set(a.n, hidden);
    kept = {
      n: a.n, records, touched, unfound, covered, badLines: parsed.badLines, truncated: file.truncated, mtimeMs: file.mtimeMs,
      result: resultLineOf(records),
    };
    return kept;
  };
  /**
   * `hidden` and the steps of `values` that do not fit MAX_MEMORY_VALUES (added to `remembered`
   * here; those not added cannot be masked), by step: the remember steps whose value cannot be masked from this trace.
   */
  const withOverflow = (hidden: readonly Unfound[], values: readonly MemoryValue[]): Unfound[] => {
    const out = [...hidden];
    const listed = new Set(hidden.map((u) => u.step));
    for (const v of addValues(remembered, values)) {
      if (!listed.has(v.step)) out.push({ step: v.step, key: v.key });
      listed.add(v.step);
    }
    return out.sort((x, y) => x.step - y.step);
  };
  /**
   * Another attempt's hidden remember steps (see hiddenOf), its values added to `remembered`, for
   * the check of the attempt shown: from memoryCache while its events.jsonl is unchanged, so only
   * the first call after a change reads and parses it.
   */
  const hiddenOfOther = async (a: Attempt): Promise<Unfound[]> => {
    const known = hiddenOf.get(a.n);
    if (known) return known;
    ctx.signal?.throwIfAborted();
    const parts = a.events.split('/');
    const at = path.join(run.dir, ...parts);
    const st = await statInside(run.dir, parts);
    let entry = st?.isFile ? cache.get(at) : undefined;
    if (entry && st && entry.size === st.size && entry.mtimeMs === st.mtimeMs && entry.ino === st.ino) {
      cacheMemory(cache, at, entry);
    } else {
      const file = await readInside(run.dir, parts, MAX_EVENTS_BYTES, 'head');
      entry = { size: file.size, mtimeMs: file.mtimeMs, ino: file.ino, memory: attemptMemoryOf(file.data, file.truncated, redact) };
      cacheMemory(cache, at, entry);
    }
    const hidden = withOverflow(entry.memory.hidden, entry.memory.values);
    hiddenOf.set(a.n, hidden);
    return hidden;
  };

  // A finished summary.json under artifacts/ may be an earlier run's: an older apollo-run left it in
  // place while a newer run wrote its events (this one replaces it when its first test asks for a
  // device, and says `running` until it ends). An events.jsonl of this test written after it (or as
  // it was) that does not agree with it belongs to the newer run; one that agrees is the summary's
  // own (copied artifacts get new times).
  let probed: Probed[] | undefined;
  let stale = false;
  if (read && !live && run.source === 'cli') {
    probed = await probeAttempts(run, req.testId);
    const recent = probed.filter((p) => p.mtimeMs >= read.mtimeMs);
    if (recent.length > 0) stale = !(await summaryAgrees(read, req.testId, recent, load));
    ctx.signal?.throwIfAborted();
  }

  const pick = async (staleSummary: boolean): Promise<{
    /** The summary's entry for the test, also one it lists as not finished. */
    entry: SummaryTest | undefined;
    /** The entry when it holds the test's result. */
    test: SummaryTest | undefined;
    runState: TraceResult['runState'];
    attempts: Attempt[];
    attempt: Attempt | undefined;
    reported: Attempt | undefined;
    loaded: LoadedAttempt | undefined;
  }> => {
    const summary = staleSummary ? undefined : read?.summary;
    const runState: TraceResult['runState'] = !summary
      ? (ctx.runState ?? 'unfinished')
      : live
        ? (ctx.runState ?? (live.stopped ? 'unfinished' : 'running'))
        : 'done';
    const entry = summary?.tests.find((t) => t.id === req.testId);
    if (summary && !entry) {
      const ids = summary.tests.slice(0, 20).map((t) => JSON.stringify(clip(t.id, 100)));
      const more = summary.tests.length - ids.length;
      throw new ToolError('not_found', `run ${req.runId} has no test ${JSON.stringify(req.testId)}; its tests: ${ids.join(', ') || 'none'}${more > 0 ? ` and ${more} more` : ''}`);
    }
    // A test a running run's summary lists as not finished has no result yet: its attempts are read from disk.
    const test = entry && !(live && entry.status === 'skipped' && entry.type === NOT_FINISHED_TYPE) ? entry : undefined;
    const attempts: Attempt[] = test
      ? testAttempts(test).filter((a) => a.events.split('/').every(isSafeSegment))
      : staleSummary
        ? (probed ?? []).filter((p) => p.mtimeMs >= read!.mtimeMs).map(({ n, events }) => ({ n, events }))
        : (await probeAttempts(run, req.testId)).map(({ n, events }) => ({ n, events }));
    if (!test && attempts.length === 0) {
      throw new ToolError(
        'not_found',
        runState === 'running' || runState === 'stopping'
          ? `run ${req.runId} is still running and test ${JSON.stringify(req.testId)} has no trace yet (it has not started, or it is not in this run)`
          : entry
            ? `run ${req.runId} stopped before test ${JSON.stringify(req.testId)} left a trace: its summary.json lists the test as not finished`
            : `run ${req.runId} has no summary.json and no trace for test ${JSON.stringify(req.testId)}`,
      );
    }
    // The attempt the summary's result comes from, as the viewer finds it. Asked for even when
    // another attempt is shown: the summary's message comes from it, so its remembered values count.
    const reported = test && attempts.length > 0 ? await findReportedAttempt(test.status, attempts, async (a) => (await load(a)).result?.status) : undefined;
    ctx.signal?.throwIfAborted();
    let attempt: Attempt | undefined;
    if (req.attempt !== undefined) {
      attempt = attempts.find((a) => a.n === req.attempt);
      if (!attempt) {
        throw new ToolError(
          'not_found',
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
    return { entry, test, runState, attempts, attempt, reported, loaded };
  };

  const { entry, test, runState, attempts, attempt, reported, loaded } = await pick(stale);

  // The attempt shown is trusted as clean only of the keys the runner masked it for (its result
  // line's `memoryMasked`): another attempt of the test that remembered a value this one's trace
  // cannot show, under a key not in that list (an older runner, a remask that failed, a process
  // that exited first), may have it on this one's screens too (an attempt that failed before its
  // remember step while the code was shown). Those keys count as not found here, so they are
  // listed and no screenshot of the attempt is sent. Every other attempt is read for it, through
  // memoryCache.
  if (attempt && loaded) {
    for (const other of attempts) {
      if (other.n === attempt.n) continue;
      let hidden: Unfound[];
      try {
        hidden = await hiddenOfOther(other);
      } catch {
        // One that cannot be read now is left out, as when it is shown it is an error of its own.
        ctx.signal?.throwIfAborted();
        continue;
      }
      for (const u of hidden) if (!loaded.covered.has(u.key)) loaded.unfound.push({ ...u, attempt: other.n });
    }
  }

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
      throw new ToolError(
        'not_found',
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
  const withheld = selected && loaded && timeline ? screenshotWithheld(selected, timeline.steps, loaded) : undefined;
  const shown = selected && attempt ? await stepDetail(selected, why, records, run, attempt, req.includeScreenshot === true, withheld) : undefined;
  // The memory keys not found: in the attempt shown, and in the one the summary's message comes from.
  const unmasked = new Set<string>();
  for (const n of new Set([attempt?.n, reported?.n])) for (const u of (n === undefined ? undefined : unfoundOf.get(n)) ?? []) unmasked.add(u.key);

  const head: Omit<TraceResult, 'steps' | 'omittedSteps' | 'next'> = {
    runId: req.runId,
    source: run.source,
    runState,
    artifactsDir: run.rel,
    test: {
      id: req.testId,
      name: clip(shownText(entry?.name ?? req.testId), TEXT.name),
      file: entry?.file ? clip(entry.file, TEXT.reason) : null,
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
    unmaskedMemory: [...unmasked].slice(0, MAX_UNMASKED_LISTED).map((key) => clip(key, MAX_UNMASKED_KEY)),
  };
  const steps = (timeline?.steps ?? []).map(stepSummary);
  const position = selected ? Math.max(0, steps.findIndex((s) => s.index === selected.index)) : 0;
  const result = fit({ ...head, next: nextHint(head, timeline, req.includeScreenshot === true, stale, unmasked.size, live) }, steps, position, redact);
  return { result, ...(shown?.image && result.step?.screenshot?.inline ? { image: shown.image } : {}) };
}
