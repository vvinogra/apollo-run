/**
 * One test attempt's trace, for inspect_trace. The run's artifacts are parsed by the report
 * viewer's own model (`@appolo/report-web`: summary.json, a test's attempts, events.jsonl into a
 * step timeline with verdict sources, replay-cache and cost fields, remembered values hidden), so
 * an agent reads what the viewer shows. This module picks the attempt and the step, adds the screen
 * the step last saw (the agent's compact element list), and bounds the result.
 *
 * Files are read only below the run's directory: `artifacts/mcp/<run id>` (runs this or an earlier
 * server started) or, for the run id `cli`, `artifacts` (the last `appolo run` started from the
 * workspace root with the default `--artifacts`). That directory must be a real directory (not a
 * symlink) that stays inside the workspace once resolved. Every file below it is opened with
 * `openInside` (no `..`, no symlink out of the directory, O_NOFOLLOW on the last component),
 * non-blocking, and read bounded: summary.json up to MAX_SUMMARY_BYTES, the first MAX_EVENTS_BYTES
 * of an events.jsonl, a screenshot only when it is at most MAX_INLINE_SCREENSHOT_BYTES.
 */
import { constants as fsConstants } from 'node:fs';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { formatObservation, screenSize } from '@appolo/agent';
import type { Observation, UiNode } from '@appolo/devices';
import {
  attemptDir,
  buildTimeline,
  defaultStep,
  EVENTS_FILE,
  isSafeSegment,
  MAX_ATTEMPTS,
  MAX_SUMMARY_BYTES,
  parseJsonl,
  parseSummary,
  readFileInside,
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
import { openInside, PathEscapeError, safeJoin } from '@appolo/security';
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
  /** `running` / `stopping`: a run of this server still going, so the trace is partial; `unfinished`: no summary.json and not running here. */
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
  /** The attempt shown; null when the test has no trace (not started). */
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
  /** Default: the last attempt. */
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

/** A short reason a file could not be read, without its absolute path. */
function whyUnreadable(err: unknown): string {
  if (err instanceof PathEscapeError) return 'it leads outside the run directory (refused)';
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ELOOP' || code === 'EMLINK') return 'it is a symlink (refused)';
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'it does not exist';
  if (code === 'EACCES' || code === 'EPERM') return 'permission denied';
  return err instanceof Error ? err.message : String(err);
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
): Promise<{ data: Buffer; size: number; truncated: boolean }> {
  const fh = await openInside(root, parts, READ_FLAGS);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error('it is not a regular file');
    if (mode === 'whole' && st.size > maxBytes) return { data: Buffer.alloc(0), size: st.size, truncated: true };
    const want = Math.min(st.size, maxBytes);
    const data = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const { bytesRead } = await fh.read(data, got, want - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return { data: data.subarray(0, got), size: st.size, truncated: st.size > got };
  } finally {
    await fh.close();
  }
}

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

/** The run's summary.json, or undefined before it is written. */
async function readSummary(run: RunDir): Promise<RunSummary | undefined> {
  let raw: Buffer;
  try {
    raw = await readFileInside(run.dir, [SUMMARY_FILE], MAX_SUMMARY_BYTES);
  } catch (err) {
    if (isMissing(err) && !(err instanceof PathEscapeError)) return undefined;
    throw new Error(`${run.rel}/${SUMMARY_FILE} cannot be read: ${whyUnreadable(err)}`);
  }
  let summary: RunSummary | undefined;
  try {
    summary = parseSummary(JSON.parse(raw.toString('utf8')));
  } catch {
    summary = undefined;
  }
  if (!summary) throw new Error(`${run.rel}/${SUMMARY_FILE} is not a run summary`);
  return summary;
}

/** Before summary.json is written: the attempts whose events.jsonl exists where runSuite writes it. */
async function probeAttempts(run: RunDir, testId: string): Promise<Attempt[]> {
  const segments = testId.split('/');
  const found: Attempt[] = [];
  for (let n = 1; n <= MAX_ATTEMPTS; n++) {
    const parts = n === 1 ? ['tests', ...segments, EVENTS_FILE] : ['attempts', String(n), ...segments, EVENTS_FILE];
    // Existence only: the file is read through openInside, which refuses a symlink or a way out.
    if (await lstat(path.join(run.dir, ...parts)).then(() => true, () => false)) found.push({ n, events: parts.join('/') });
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

const optText = (v: unknown): string | undefined => (typeof v === 'string' ? clip(v, TEXT.node) : undefined);
const optBool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);

/** A recorded hierarchy as UiNodes: nodes without an index, role or numeric bounds are left out. */
function uiNodes(v: unknown): UiNode[] {
  if (!Array.isArray(v)) return [];
  const nodes: UiNode[] = [];
  for (const n of v.slice(0, MAX_HIERARCHY_NODES)) {
    if (!isRec(n) || !Number.isSafeInteger(n.index) || typeof n.role !== 'string' || !isRec(n.bounds)) continue;
    const { x, y, width, height } = n.bounds;
    if (!finite(x) || !finite(y) || !finite(width) || !finite(height)) continue;
    const node: UiNode = {
      index: n.index as number,
      role: clip(n.role, TEXT.node),
      bounds: { x, y, width, height },
      enabled: n.enabled !== false,
      children: Array.isArray(n.children) ? n.children.filter((c): c is number => Number.isSafeInteger(c)).slice(0, MAX_HIERARCHY_NODES) : [],
    };
    for (const key of ['id', 'text', 'label', 'hint'] as const) {
      const value = optText(n[key]);
      if (value !== undefined) node[key] = value;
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
  const screen = isRec(obs.screen) && finite(obs.screen.width) && finite(obs.screen.height) && obs.screen.width > 0 && obs.screen.height > 0
    ? { width: obs.screen.width, height: obs.screen.height }
    : undefined;
  const foregroundApp = typeof obs.foregroundApp === 'string' ? clip(obs.foregroundApp, TEXT.node) : null;
  const observation: Observation = {
    screenshot: new Uint8Array(0),
    hierarchy: uiNodes(obs.hierarchy),
    foregroundApp: foregroundApp ?? '',
    takenAt: 0,
    ...(screen ? { screen } : {}),
  };
  const formatted = formatObservation(observation, {
    mode: 'grounder',
    limits: { maxElements: MAX_SCREEN_ELEMENTS, maxChars: MAX_ELEMENT_CHARS, maxFieldChars: 80 },
  });
  const lines = formatted.text.split('\n');
  const elements = lines.slice(lines.indexOf('Elements:') + 1).filter((line) => line.startsWith('['));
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
    if (includeScreenshot) {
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

const size = (result: TraceResult): number => Buffer.byteLength(JSON.stringify(result), 'utf8');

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
 * The result with as many steps as fit in MAX_TRACE_OUTPUT_BYTES (at most MAX_STEPS_LISTED): a
 * window around the selected step, the rest counted in `omittedSteps`.
 */
function fit(base: Omit<TraceResult, 'steps' | 'omittedSteps'>, steps: readonly TraceStep[], selected: number): TraceResult {
  const at = (count: number, from: Omit<TraceResult, 'steps' | 'omittedSteps'>): TraceResult => {
    const lo = Math.max(0, Math.min(selected - Math.floor((count - 1) / 2), steps.length - count));
    const listed = steps.slice(lo, lo + count);
    return { ...from, steps: listed, omittedSteps: steps.length - listed.length };
  };
  let lo = 0;
  let hi = Math.min(steps.length, MAX_STEPS_LISTED);
  if (size(at(hi, base)) <= MAX_TRACE_OUTPUT_BYTES) return at(hi, base);
  if (size(at(0, base)) > MAX_TRACE_OUTPUT_BYTES) {
    const smaller = structuredClone(at(0, base));
    for (const shrink of SHRINK) {
      shrink(smaller);
      if (size(smaller) <= MAX_TRACE_OUTPUT_BYTES) break;
    }
    return smaller;
  }
  // Largest count that fits: size grows with the count.
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (size(at(mid, base)) <= MAX_TRACE_OUTPUT_BYTES) lo = mid;
    else hi = mid;
  }
  return at(lo, base);
}

function testStatus(test: SummaryTest | undefined, runState: TraceResult['runState']): TraceResult['test']['status'] {
  if (test) return test.status;
  return runState === 'running' || runState === 'stopping' ? 'running' : 'unfinished';
}

function nextHint(r: Omit<TraceResult, 'steps' | 'omittedSteps' | 'next'>, timeline: TestTimeline | undefined, includeScreenshot: boolean): string {
  const tips: string[] = [];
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
 * the run, the test, the attempt or the step does not exist, or a file is refused.
 */
export async function readTrace(req: TraceRequest, ctx: TraceContext): Promise<{ result: TraceResult; image?: TraceImage }> {
  const run = await runDirOf(ctx.root, req.runId);
  ctx.signal?.throwIfAborted();
  const summary = await readSummary(run);
  const runState: TraceResult['runState'] = summary ? 'done' : (ctx.runState ?? 'unfinished');
  const test = summary?.tests.find((t) => t.id === req.testId);
  if (summary && !test) {
    const ids = summary.tests.slice(0, 20).map((t) => JSON.stringify(clip(t.id, 100)));
    const more = summary.tests.length - ids.length;
    throw new Error(`run ${req.runId} has no test ${JSON.stringify(req.testId)}; its tests: ${ids.join(', ') || 'none'}${more > 0 ? ` and ${more} more` : ''}`);
  }
  const attempts = test
    ? testAttempts(test).filter((a) => a.events.split('/').every(isSafeSegment))
    : await probeAttempts(run, req.testId);
  if (!test && attempts.length === 0) {
    throw new Error(
      runState === 'running' || runState === 'stopping'
        ? `run ${req.runId} is still running and test ${JSON.stringify(req.testId)} has no trace yet (it has not started, or it is not in this run)`
        : `run ${req.runId} has no summary.json and no trace for test ${JSON.stringify(req.testId)}`,
    );
  }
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
    attempt = attempts.at(-1);
  }

  let timeline: TestTimeline | undefined;
  let records: unknown[] = [];
  let attemptOut: TraceResult['attempt'] = null;
  if (attempt) {
    ctx.signal?.throwIfAborted();
    let read;
    try {
      read = await readInside(run.dir, attempt.events.split('/'), MAX_EVENTS_BYTES, 'head');
    } catch (err) {
      throw new Error(`attempt ${attempt.n} of test ${JSON.stringify(req.testId)}: ${run.rel}/${attempt.events} cannot be read: ${whyUnreadable(err)}`);
    }
    const parsed = parseEvents(read.data, read.truncated);
    records = parsed.records;
    timeline = buildTimeline(records);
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
      badLines: parsed.badLines,
      truncated: read.truncated,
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
  const shown = selected && attempt ? await stepDetail(selected, why, records, run, attempt, req.includeScreenshot === true) : undefined;

  const head: Omit<TraceResult, 'steps' | 'omittedSteps' | 'next'> = {
    runId: req.runId,
    source: run.source,
    runState,
    artifactsDir: run.rel,
    test: {
      id: req.testId,
      name: clip(test?.name ?? req.testId, TEXT.name),
      file: test?.file ? clip(test.file, TEXT.reason) : null,
      status: testStatus(test, runState),
      verdict: test ? verdictOf(testVerdict(test)) : null,
      type: test?.type ?? null,
      message: test ? clip(test.message, TEXT.message) : null,
      durationMs: test?.durationMs ?? null,
      costUsd: test?.costUsd ?? null,
      attempts: attempts.length,
    },
    attempt: attemptOut,
    step: shown?.detail ?? null,
  };
  const steps = (timeline?.steps ?? []).map(stepSummary);
  const position = selected ? Math.max(0, steps.findIndex((s) => s.index === selected.index)) : 0;
  const result = fit({ ...head, next: nextHint(head, timeline, req.includeScreenshot === true) }, steps, position);
  return { result, ...(shown?.image && result.step?.screenshot?.inline ? { image: shown.image } : {}) };
}
