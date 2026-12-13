// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by appolo-run.
// Source: packages/report-web/src/ui/format.ts (formatLongDuration, formatStepDuration),
// src/ui/routes.ts (buildArtifactRoute) and src/ui/viewModel.ts (resolveStepReasoning, status labels).
// Changes: reads appolo's artifacts (summary.json from @appolo/runner, events.jsonl from the CLI sink)
// instead of finalrun's run.json manifest; every field of those files is treated as untrusted input
// and checked before use; routes are hash routes and file URLs reject `.`/`..`/dot-file segments.
//
// Pure functions only: no DOM and no Node built-ins, so the browser app and the Node tests share them.

// ---- Untrusted JSON helpers ----

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const index = (v: unknown): number | undefined => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): T | undefined =>
  (allowed as readonly unknown[]).includes(v) ? (v as T) : undefined;

/** At most `max` code points; a cut string ends in `…`. */
export function truncate(s: string, max: number): string {
  const cps = Array.from(s);
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}…` : s;
}

// ---- summary.json (packages/runner/src/reports.ts runSummaryJson) ----

export const SUMMARY_FILE = 'summary.json';
export const EVENTS_FILE = 'events.jsonl';
/** The run whose summary.json is at the top of the served dir. Its files have no run prefix. */
export const ROOT_RUN_ID = '.';

export const TEST_STATUSES = ['passed', 'flaky', 'failed', 'error', 'skipped'] as const;
export type TestStatus = (typeof TEST_STATUSES)[number];

export interface RunTotals {
  tests: number;
  passed: number;
  flaky: number;
  failed: number;
  errors: number;
  skipped: number;
}

/** One test of summary.json, as the viewer reads it. */
export interface SummaryTest {
  id: string;
  name: string;
  file: string | null;
  status: TestStatus;
  /** failureType, errorType or the not-started reason. */
  type: string | null;
  reason: string | null;
  message: string;
  durationMs: number | null;
  artifacts: string[];
  flakyFailures: string[];
  // TODO(appolo-gqi.2): costUsd and budgetScope per test.
}

export interface RunSummary {
  suiteName: string;
  /** ISO 8601, or null. */
  startedAt: string | null;
  durationMs: number | null;
  totals: RunTotals;
  tests: SummaryTest[];
  // TODO(appolo-gqi.2): run cost and budget.
}

/** An entry of `/api/runs`. */
export interface RunListEntry {
  /** ROOT_RUN_ID, or the name of the subdirectory that holds the run's summary.json. */
  id: string;
  suiteName: string;
  startedAt: string | null;
  durationMs: number | null;
  totals: RunTotals;
}

function parseSummaryTest(t: unknown): SummaryTest | undefined {
  if (!isRec(t)) return undefined;
  const id = str(t.id);
  if (!id) return undefined;
  return {
    id,
    name: str(t.name) ?? id,
    file: str(t.file) ?? null,
    status: oneOf(t.status, TEST_STATUSES) ?? 'error',
    type: str(t.type) ?? null,
    reason: str(t.reason) ?? null,
    message: str(t.message) ?? '',
    durationMs: num(t.durationMs) ?? null,
    artifacts: strings(t.artifacts),
    flakyFailures: strings(t.flakyFailures),
  };
}

/** summary.json (schemaVersion 1) as the viewer uses it, or undefined when it is not one. */
export function parseSummary(value: unknown): RunSummary | undefined {
  if (!isRec(value) || value.schemaVersion !== 1 || !Array.isArray(value.tests)) return undefined;
  const t = isRec(value.totals) ? value.totals : {};
  const count = (v: unknown): number => index(v) ?? 0;
  return {
    suiteName: str(value.suiteName) ?? '',
    startedAt: str(value.startedAt) ?? null,
    durationMs: num(value.durationMs) ?? null,
    totals: {
      tests: count(t.tests),
      passed: count(t.passed),
      flaky: count(t.flaky),
      failed: count(t.failed),
      errors: count(t.errors),
      skipped: count(t.skipped),
    },
    tests: value.tests.map(parseSummaryTest).filter((x): x is SummaryTest => x !== undefined),
  };
}

export function toRunListEntry(id: string, s: RunSummary): RunListEntry {
  return { id, suiteName: s.suiteName, startedAt: s.startedAt, durationMs: s.durationMs, totals: s.totals };
}

/** Like the exit code: any failure is `failed`; errors, tests not started or no tests at all are `error`. */
export function runOutcome(totals: RunTotals): 'passed' | 'failed' | 'error' {
  if (totals.failed > 0) return 'failed';
  if (totals.errors > 0 || totals.skipped > 0 || totals.tests === 0) return 'error';
  return 'passed';
}

/** Newest first; runs without a start time last. */
export function compareRuns(a: RunListEntry, b: RunListEntry): number {
  const t = (r: RunListEntry): number => {
    const ms = r.startedAt ? Date.parse(r.startedAt) : Number.NaN;
    return Number.isNaN(ms) ? -Infinity : ms;
  };
  return t(b) - t(a) || a.id.localeCompare(b.id);
}

// ---- Paths and URLs ----

/** A path segment that may name a file or directory below the served dir: no `.`, `..`, dot files, separators or NUL. */
export function isSafeSegment(s: string): boolean {
  return s.length > 0 && s.length <= 255 && !s.startsWith('.') && !/[/\\\0]/.test(s);
}

function safeSegments(relPath: string): string[] {
  const segs = relPath.split('/');
  if (!segs.every(isSafeSegment)) throw new Error(`invalid artifact path: ${JSON.stringify(relPath)}`);
  return segs;
}

/**
 * The server URL of `relPath` (POSIX, relative to the run's dir) in run `runId`. Throws on a
 * segment that could leave the dir.
 */
export function fileUrl(runId: string, relPath: string): string {
  const segs = runId === ROOT_RUN_ID ? safeSegments(relPath) : [...safeSegments(runId), ...safeSegments(relPath)];
  return `/files/${segs.map(encodeURIComponent).join('/')}`;
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Where a test's events.jsonl is, relative to its run's dir. runSuite writes a test's artifacts
 * under `tests/<id>` and a retry's under `attempts/<n>/<id>`; the summary lists them relative to
 * the CLI's working dir (or absolute), so the run-relative tail is matched. The last listed
 * attempt is the one the result comes from. Undefined when the test lists no events file.
 */
export function eventsPath(test: Pick<SummaryTest, 'id' | 'artifacts'>): string | undefined {
  const id = escapeRe(test.id);
  const tail = new RegExp(`(?:^|/)((?:tests|attempts/[1-9][0-9]*)/${id}/${escapeRe(EVENTS_FILE)})$`);
  let found: string | undefined;
  for (const a of test.artifacts) {
    const m = tail.exec(a.replace(/\\/g, '/'));
    if (m) found = m[1];
  }
  return found;
}

// ---- Hash routes ----

export type Route =
  | { view: 'runs' }
  | { view: 'run'; runId: string }
  | { view: 'test'; runId: string; testId: string; step?: number; shot?: number }
  | { view: 'not-found' };

const enc = encodeURIComponent;

export const runsRoute = (): string => '#/';
export const runRoute = (runId: string): string => `#/run/${enc(runId)}`;
export function testRoute(runId: string, testId: string, step?: number, shot?: number): string {
  let r = `${runRoute(runId)}/test/${enc(testId)}`;
  if (step !== undefined) r += `/step/${step}`;
  if (step !== undefined && shot !== undefined) r += `/shot/${shot}`;
  return r;
}

export function parseRoute(hash: string): Route {
  const parts = hash.replace(/^#/, '').split('/').filter((p) => p !== '');
  let segs: string[];
  try {
    segs = parts.map((p) => decodeURIComponent(p));
  } catch {
    return { view: 'not-found' };
  }
  const n = (s: string | undefined): number | undefined => (s !== undefined && /^[0-9]{1,9}$/.test(s) ? Number(s) : undefined);
  const [a, runId, b, testId, c, step, d, shot] = segs;
  if (segs.length === 0) return { view: 'runs' };
  if (a !== 'run' || runId === undefined) return { view: 'not-found' };
  if (segs.length === 2) return { view: 'run', runId };
  if (b !== 'test' || testId === undefined) return { view: 'not-found' };
  if (segs.length === 4) return { view: 'test', runId, testId };
  if (c !== 'step' || n(step) === undefined) return { view: 'not-found' };
  if (segs.length === 6) return { view: 'test', runId, testId, step: n(step)! };
  if (segs.length === 8 && d === 'shot' && n(shot) !== undefined) return { view: 'test', runId, testId, step: n(step)!, shot: n(shot)! };
  return { view: 'not-found' };
}

// ---- events.jsonl (packages/cli/src/sink.ts) ----

/** One JSON value per line; blank lines skipped, lines that do not parse counted. */
export function parseJsonl(text: string): { records: unknown[]; badLines: number } {
  const records: unknown[] = [];
  let badLines = 0;
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      badLines++;
    }
  }
  return { records, badLines };
}

/** A screenshot the sink wrote next to events.jsonl, or one it left out because a secret may be on screen. */
export type Shot = { file: string } | { omitted: true };

export const STEP_STATUSES = ['passed', 'failed', 'inconclusive', 'error'] as const;
export type StepStatus = (typeof STEP_STATUSES)[number] | 'unfinished';

export interface TimelineAssertion {
  status: string;
  text: string;
  message: string;
}

export interface TimelineStep {
  index: number;
  kind: string;
  text: string;
  /** `unfinished` until its step-end event. */
  status: StepStatus;
  message: string;
  durationMs: number | null;
  shots: Shot[];
  /** Device actions and refusals, in order, as one line each. */
  actions: string[];
  /** The planner's latest reasoning, when it says more than the step text. */
  reasoning?: string;
  assertions: TimelineAssertion[];
  // TODO(appolo-gqi.2): verdict source (assertion, verifier, model), cost per step, replay cache hit or live.
}

export interface TestTimeline {
  steps: TimelineStep[];
  /** From the final `result` line; absent while the test runs or when the sink stopped early. */
  result?: { status: string; message: string; durationMs: number | null };
}

/** The sink names screenshots `screenshot-0001.png`, ...; anything else is not shown. */
const SHOT_FILE = /^screenshot-[0-9]{4,9}\.png$/;

function shotOf(v: unknown): Shot | undefined {
  if (!isRec(v)) return undefined;
  const file = str(v.file);
  if (file !== undefined && SHOT_FILE.test(file)) return { file };
  if (v.omitted !== undefined) return { omitted: true };
  return undefined;
}

function point(v: unknown): string | undefined {
  if (!isRec(v)) return undefined;
  const x = num(v.x);
  const y = num(v.y);
  return x !== undefined && y !== undefined ? `(${Math.round(x)}, ${Math.round(y)})` : undefined;
}

const MAX_ACTION_TEXT = 120;

/** One line for a device action: its type, where, and the text, url or key it carried. */
export function describeAction(action: unknown): string {
  if (!isRec(action)) return 'action';
  const parts = [str(action.type) ?? 'action'];
  const at = point(action.target);
  if (at) parts.push(at);
  const from = point(action.from);
  const to = point(action.to);
  if (from && to) parts.push(`${from} → ${to}`);
  const text = str(action.text) ?? str(action.url) ?? str(action.key) ?? str(action.appId) ?? str(action.direction);
  if (text !== undefined) parts.push(JSON.stringify(truncate(text, MAX_ACTION_TEXT)));
  return parts.join(' ');
}

function normalized(v: unknown): string | undefined {
  const s = str(v)?.trim();
  return s ? s : undefined;
}

/** The test's steps, in order, from its events.jsonl records. Records it does not know are skipped. */
export function buildTimeline(records: readonly unknown[]): TestTimeline {
  const steps = new Map<number, TimelineStep>();
  const step = (i: number): TimelineStep => {
    let s = steps.get(i);
    if (!s) {
      s = { index: i, kind: 'action', text: '', status: 'unfinished', message: '', durationMs: null, shots: [], actions: [], assertions: [] };
      steps.set(i, s);
    }
    return s;
  };
  let result: TestTimeline['result'];
  for (const r of records) {
    if (!isRec(r)) continue;
    if (r.type === 'step-start') {
      const i = index(r.index);
      if (i === undefined) continue;
      const s = step(i);
      s.kind = str(r.kind) ?? s.kind;
      s.text = str(r.text) ?? s.text;
    } else if (r.type === 'agent') {
      const i = index(r.index);
      const ev = r.event;
      if (i === undefined || !isRec(ev)) continue;
      const s = step(i);
      // TODO(appolo-gqi.2): mark actions replayed from the cache (`source: 'cache'`) and show `verify` verdicts.
      if (ev.type === 'observe') {
        const shot = shotOf(isRec(ev.observation) ? ev.observation.screenshot : undefined);
        if (shot) s.shots.push(shot);
      } else if (ev.type === 'plan' && isRec(ev.decision)) {
        const reasoning = normalized(ev.decision.think) ?? normalized(ev.decision.plan);
        if (reasoning && reasoning !== s.text.trim()) s.reasoning = reasoning;
      } else if (ev.type === 'act') {
        s.actions.push(describeAction(ev.action));
      } else if (ev.type === 'action-failed') {
        const intent = isRec(ev.intent) ? str(ev.intent.type) : undefined;
        s.actions.push(`failed ${intent ?? 'action'}: ${str(ev.error) ?? ''}`.trim());
      } else if (ev.type === 'policy-violation') {
        s.actions.push(`refused: ${str(ev.violation) ?? ''}`.trim());
      } else if (ev.type === 'stuck') {
        s.actions.push(`stuck: ${str(ev.reason) ?? ''}`.trim());
      }
    } else if (r.type === 'step-end' && isRec(r.step)) {
      const i = index(r.step.index);
      if (i === undefined) continue;
      const s = step(i);
      s.kind = str(r.step.kind) ?? s.kind;
      s.text = s.text || (str(r.step.text) ?? '');
      s.status = oneOf(r.step.status, STEP_STATUSES) ?? 'error';
      s.message = str(r.step.message) ?? '';
      s.durationMs = num(r.step.durationMs) ?? null;
    } else if (r.type === 'assertion' && isRec(r.assertion)) {
      const i = index(r.assertion.index);
      if (i === undefined) continue;
      step(i).assertions.push({
        status: str(r.assertion.status) ?? 'error',
        text: str(r.assertion.text) ?? '',
        message: str(r.assertion.message) ?? '',
      });
    } else if (r.type === 'result' && isRec(r.result)) {
      result = {
        status: str(r.result.status) ?? 'error',
        message: str(r.result.message) ?? '',
        durationMs: num(r.result.durationMs) ?? null,
      };
    }
  }
  return { steps: [...steps.values()].sort((a, b) => a.index - b.index), ...(result ? { result } : {}) };
}

/** The step to open first: the one that did not pass, else the last. Undefined when there are none. */
export function defaultStep(t: TestTimeline): number | undefined {
  const bad = t.steps.find((s) => s.status !== 'passed');
  return (bad ?? t.steps[t.steps.length - 1])?.index;
}

// ---- Labels and formatting ----

export function formatDuration(durationMs: number | null | undefined): string {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs)) return 'NA';
  if (durationMs <= 0) return '0s';
  const duration = Math.round(durationMs / 1000);
  const hours = Math.floor(duration / 3600);
  const minutes = Math.floor((duration % 3600) / 60);
  const seconds = duration % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

export function formatStepDuration(durationMs: number): string {
  const seconds = durationMs / 1000;
  return seconds >= 10 ? `${seconds.toFixed(0)}s` : `${seconds.toFixed(1)}s`;
}

/** The status pill tone (a CSS class) for a test, run or step status. */
export function statusTone(status: string): 'success' | 'flaky' | 'failure' | 'error' | 'aborted' | 'not_executed' {
  switch (status) {
    case 'passed': return 'success';
    case 'flaky': return 'flaky';
    case 'failed': return 'failure';
    case 'inconclusive': return 'aborted';
    case 'skipped':
    case 'unfinished': return 'not_executed';
    default: return 'error';
  }
}

export function statusLabel(status: string): string {
  switch (status) {
    case 'passed': return 'Passed';
    case 'flaky': return 'Flaky';
    case 'failed': return 'Failed';
    case 'inconclusive': return 'Inconclusive';
    case 'skipped': return 'Not executed';
    case 'unfinished': return 'Unfinished';
    default: return 'Error';
  }
}
