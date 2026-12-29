// Licensed under Apache-2.0. Modified by apollo-run.
// Changes: reads apollo's artifacts (summary.json from @apollo-run/runner, events.jsonl from the CLI sink)
// instead of a run.json manifest; every field of those files is treated as untrusted input
// and checked before use; routes are hash routes and file URLs reject `.`/`..`/dot-file segments.
//
// Pure functions only: no DOM and no Node built-ins, so the browser app and the Node tests share them.

// ---- Untrusted JSON helpers ----

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
/** A dollar amount: finite and not negative. */
const usd = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);
const index = (v: unknown): number | undefined => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : undefined);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): T | undefined =>
  (allowed as readonly unknown[]).includes(v) ? (v as T) : undefined;
/** A fixed code the runner writes (`step`, `budget`, `max-actions`, ...): lowercase, short. Anything else is dropped. */
const code = (v: unknown): string | undefined => (typeof v === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(v) ? v : undefined);

/** At most `max` code points; a cut string ends in `…`. */
export function truncate(s: string, max: number): string {
  const cps = Array.from(s);
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}…` : s;
}

// ---- Multi-device tests and shared memory ----

/**
 * The longest device role shown. packages/spec RoleName has no length cap; this bound is only
 * there so a hostile file cannot fill a step row with one name. A longer role is left out.
 */
export const MAX_ROLE_NAME = 256;
/** RoleName's pattern (packages/spec/src/schema.ts), bounded by MAX_ROLE_NAME. */
const ROLE_NAME = new RegExp(`^[a-z][a-z0-9_-]{0,${MAX_ROLE_NAME - 1}}$`);

/** A device role of a multi-device test (a valid RoleName of at most MAX_ROLE_NAME characters). Anything else is dropped. */
export function deviceRole(v: unknown): string | undefined {
  return typeof v === 'string' && ROLE_NAME.test(v) ? v : undefined;
}

/**
 * A memory key: packages/spec MemoryName, any length. Every pattern that holds it is anchored (`^`)
 * or starts with the literal `(remember `, and the key's characters exclude the `:` and space that
 * follow it, so a match costs time linear in the message.
 */
const MEMORY_KEY = '[A-Za-z0-9_-]+';
/**
 * The text runTest gives a `remember` step: `remember <as>: text of <selector>`, the selector as
 * written in the test (its `${memory.x}` still placeholders), so it holds no remembered value.
 */
const REMEMBER_TEXT = new RegExp(`^remember (${MEMORY_KEY}): text of [\\s\\S]+$`);
/**
 * Where a test or attempt message quotes a failed remember step: `step N (<its text>): <its
 * message>`. Sticky: read only where the first of REMEMBER_MARKERS is.
 */
const QUOTED_REMEMBER = new RegExp(`\\(remember (${MEMORY_KEY}): text of `, 'y');
const REMEMBER_PREFIX = new RegExp(`^remember ${MEMORY_KEY}: `);
/**
 * Words runTest writes around a quoted remember step (`(remember <as>: text of <selector>): remember
 * <as>: ...`). The first of them in a message must start a quote QUOTED_REMEMBER reads, or the rest
 * is hidden with no reason (hideRememberReason). The vault scrubs every secret value out of a
 * message, a value inside the key too (secret `admin`, key `admin_pin`: `(remember
 * ${secrets.USER}_pin: text of ...`), so the key may not be one QUOTED_REMEMBER reads, while the
 * step's message after it still holds what the step read.
 */
const REMEMBER_MARKERS = ['(remember ', ': text of ', '): remember '] as const;
/**
 * The longest runner message (after `remember <key>: `) read for a reason; a longer one gets no
 * reason. The reader's messages are far shorter; this only bounds the work a hostile file causes.
 */
export const MAX_REMEMBER_MESSAGE = 64 * 1024;

/**
 * The end (the index just past its closing quote) of the JSON string (JSON.stringify, as the reader
 * quotes the selector and the text it read) that starts at `from`, or -1 when none starts there.
 * A loop, never a regex: a backtracking regex over a long string overflows the stack, and the
 * RangeError would drop the whole run.
 */
function jsonStringEnd(s: string, from: number): number {
  if (s.charCodeAt(from) !== 0x22) return -1;
  for (let i = from + 1; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x5c) i++;
    else if (c === 0x22) return i + 1;
  }
  return -1;
}

/**
 * Why a remember step did not pass, from the message's start, when that start is runTest's or
 * MemoryError's own words (packages/runner/src/run-test.ts, memory.ts).
 */
const REMEMBER_REASONS: readonly (readonly [RegExp, (m: RegExpExecArray) => string])[] = [
  // MemoryError, the step's whole message: filling in the selector failed.
  [new RegExp(`^memory "(${MEMORY_KEY})" was not set`), (m) => `memory "${m[1]}" was not set (the step that remembers it did not run)`],
  [/^a remembered value joins the text next to it into \$\{/, () => 'a remembered value would join its selector into a ${...} reference'],
  // runTest's own words: the step was aborted, or the text read cannot be kept.
  [/^aborted/, () => 'aborted'],
  [/^the text read contains "\$\{", which is not allowed/, () => 'the text read contains "${", which is not allowed'],
  // The reader's (packages/runner createTextReader, packages/assertions readText) when it read nothing.
  [/^could not read the screen: /, () => 'the screen could not be read'],
  [/^invalid selector: /, () => 'invalid selector'],
];
/** The reader's words right after the quoted selector. */
const AFTER_SELECTOR: readonly (readonly [string, string])[] = [
  [' is not visible', 'no element matched'],
  [' was not found in the part of the screen that was read', 'no element matched in the part of the screen that was read'],
  [' has no text', 'the element has no text'],
];
const AMBIGUOUS = ': ambiguous selector (';
const MATCH_COUNT = /^([0-9]{1,9}) matches\)/;
const HAS_TEXT = ' has text ';
const TEXT_LENGTH = /^\(\d{1,9} characters?\)/;
const NOT_CONFIRMED = [' once, not yet confirmed', ' once on a frame that was not stable, not yet confirmed'] as const;

/**
 * Why a remember step did not pass, in fixed words chosen by the runner's message (after `remember
 * <key>: `). That message is never shown: it can hold the text read (a reading not yet confirmed,
 * the matches of an ambiguous selector) and earlier remembered values (the selector with
 * `${memory.x}` filled in).
 *
 * Each reason is read at the start of the message, and the reader's own words only right after the
 * quoted selector (and the quoted text read), so screen text that happens to hold a reason's words
 * (in the selector, the text read or the matches listed) never picks a reason.
 */
function rememberReason(rest: string): string | undefined {
  for (const [re, reason] of REMEMBER_REASONS) {
    const m = re.exec(rest);
    if (m) return reason(m);
  }
  const end = jsonStringEnd(rest, 0);
  if (end === -1) return undefined;
  if (rest.startsWith(AMBIGUOUS, end)) {
    const from = end + AMBIGUOUS.length;
    const m = MATCH_COUNT.exec(rest.slice(from, from + 20));
    return m ? `${m[1]} elements matched, not one` : undefined;
  }
  if (rest.startsWith(HAS_TEXT, end)) {
    // The text read: quoted by older runners, only its length since appolo-ins.5 (`(8 characters)`).
    const from = end + HAS_TEXT.length;
    const length = TEXT_LENGTH.exec(rest.slice(from, from + 24));
    const read = length ? from + length[0].length : jsonStringEnd(rest, from);
    return read !== -1 && NOT_CONFIRMED.some((w) => rest.startsWith(w, read))
      ? 'the text read was not confirmed by a second reading in time'
      : undefined;
  }
  for (const [words, reason] of AFTER_SELECTOR) if (rest.startsWith(words, end)) return reason;
  return undefined;
}

/** The text shown for a failed remember step whose message gives no reason it can show. */
const hiddenReason = (what: string): string => `could not remember ${what} (the reason is not shown: it can hold screen text)`;

/**
 * A remember step's message as the report shows it: its key and a fixed reason, never a value. A
 * message longer than MAX_REMEMBER_MESSAGE, or one that cannot be read, gets no reason.
 */
export function rememberMessage(key: string | undefined, status: StepStatus, runnerMessage: string): string {
  const what = key ?? 'a value';
  if (status === 'unfinished') return '';
  if (status === 'passed') return `remembered ${what} (the value is not shown: it may be a secret)`;
  try {
    const rest = runnerMessage.replace(REMEMBER_PREFIX, '');
    const reason = rest.length > MAX_REMEMBER_MESSAGE ? undefined : rememberReason(rest);
    return reason === undefined ? hiddenReason(what) : `could not remember ${what}: ${reason}`;
  } catch {
    return hiddenReason(what);
  }
}

/** Where the first of REMEMBER_MARKERS is in `message`, or -1. */
function firstRememberMarker(message: string): number {
  let at = -1;
  for (const marker of REMEMBER_MARKERS) {
    const i = message.indexOf(marker);
    if (i !== -1 && (at === -1 || i < at)) at = i;
  }
  return at;
}

/**
 * A test or attempt message with the part a failed remember step wrote (after `(remember k: text
 * of ...): `) replaced by rememberMessage. The quoted text ends at the first `): ` (a selector
 * holding one ends it early: more is hidden, never less); found with indexOf, so a long message
 * costs linear time.
 *
 * Fails closed: a message whose first of REMEMBER_MARKERS does not start a quoted remember step
 * QUOTED_REMEMBER reads (a key the vault scrubbed a secret out of) keeps only its text up to the
 * first `): ` after that marker and gets no reason; one with no `): ` after it keeps only its text
 * before the marker. Messages with none of the markers are returned as they are.
 */
export function hideRememberReason(message: string): string {
  try {
    const at = firstRememberMarker(message);
    if (at === -1) return message;
    // Only a quote at the first marker: no text after a marker is ever kept before a reason.
    QUOTED_REMEMBER.lastIndex = at;
    const m = QUOTED_REMEMBER.exec(message) ?? undefined;
    const close = message.indexOf('): ', m ? at + m[0].length : at);
    if (close === -1) return message.slice(0, at) + hiddenReason(m?.[1] ?? 'a value');
    const end = close + 3;
    return message.slice(0, end) + (m ? rememberMessage(m[1], 'failed', message.slice(end)) : hiddenReason('a value'));
  } catch {
    return hiddenReason('a value');
  }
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
  /** Tests that did not run: not started, or skipped for their platform (`platformSkipped`). */
  skipped: number;
  /**
   * Of `skipped`, the tests skipped for their platform (their `platforms:` exclude the run's, or
   * no usable device of their one platform was connected): they never change the outcome. 0 in a summary older than the field (its skipped tests all did not start).
   */
  platformSkipped: number;
}

/**
 * Replay-cache counts: action steps replayed (`hits`), run live (`misses`), queued to self-heal
 * (`healQueued`) and of those stored by the write after the test (`healed`; null where the file
 * cannot know it: an attempt's own events.jsonl is written before that write).
 */
export interface CacheCounts {
  hits: number;
  misses: number;
  healQueued: number;
  healed: number | null;
}

/** The run's spend against its cost limit (summary.json `budget`). */
export interface RunBudget {
  costUsd: number;
  /**
   * null: no limit (the runner writes null for one). undefined: unknown, when the file's value is
   * not a dollar amount or null (or is missing); shown as NA, never as no limit.
   */
  limitUsd: number | null | undefined;
  exceeded: boolean;
  actionsUsed: number | null;
}

/** One test of summary.json, as the viewer reads it. */
export interface SummaryTest {
  id: string;
  name: string;
  file: string | null;
  status: TestStatus;
  /** failureType, errorType or the not-started reason (a code; see testVerdict). */
  type: string | null;
  reason: string | null;
  budgetScope: string | null;
  message: string;
  durationMs: number | null;
  /** Every attempt's spend, teardown included. null when not started, or not in the file. */
  costUsd: number | null;
  /** The part of `costUsd` spent by the other attempts of a retried test. null when not in the file. */
  retriedCostUsd: number | null;
  /** How many attempts ran. null when not started, or not in the file. */
  attempts: number | null;
  /** Over every attempt; null when the test did not read the replay cache, or not in the file. */
  cache: CacheCounts | null;
  artifacts: string[];
  flakyFailures: string[];
}

export interface RunSummary {
  suiteName: string;
  /** The run's `--suite` as its file describes itself; absent without one. */
  suite?: { name: string; description: string };
  /** The flows the run's tests call that have a name or a description; absent when none does. */
  flows?: { flow: string; name: string; description: string }[];
  /** ISO 8601, or null. */
  startedAt: string | null;
  durationMs: number | null;
  totals: RunTotals;
  /** The run's spend, teardown and every attempt included. null when not in the file. */
  costUsd: number | null;
  /** null when the file has none. */
  budget: RunBudget | null;
  /** The tests' cache counts summed; null when no test read the cache, or not in the file. */
  cache: CacheCounts | null;
  tests: SummaryTest[];
}

/** An entry of `/api/runs`. */
export interface RunListEntry {
  /** ROOT_RUN_ID, or the name of the subdirectory that holds the run's summary.json. */
  id: string;
  suiteName: string;
  startedAt: string | null;
  durationMs: number | null;
  totals: RunTotals;
  costUsd: number | null;
  budget: RunBudget | null;
  /**
   * Set when the run has no summary.json yet but its tests have started (`tests/` holds their
   * events): suiteName, startedAt, durationMs, cost and budget are not known then, and `totals.tests`
   * counts the tests started so far (the other totals are 0).
   */
  inProgress?: true;
  /**
   * Instead of `inProgress`: the run has no summary.json and its events have not changed for a
   * while (10 minutes by default), so it most likely stopped before it could write one. Its other
   * fields are what `inProgress` says.
   */
  unfinished?: true;
}

function parseCache(v: unknown): CacheCounts | null {
  if (!isRec(v)) return null;
  return { hits: index(v.hits) ?? 0, misses: index(v.misses) ?? 0, healQueued: index(v.healQueued) ?? 0, healed: index(v.healed) ?? null };
}

function parseBudget(v: unknown): RunBudget | null {
  if (!isRec(v)) return null;
  const costUsd = usd(v.costUsd);
  if (costUsd === undefined) return null;
  const limitUsd = v.limitUsd === null ? null : usd(v.limitUsd);
  return { costUsd, limitUsd, exceeded: v.exceeded === true, actionsUsed: index(v.actionsUsed) ?? null };
}

function parseTotals(v: unknown): RunTotals {
  const t = isRec(v) ? v : {};
  const count = (n: unknown): number => index(n) ?? 0;
  return {
    tests: count(t.tests),
    passed: count(t.passed),
    flaky: count(t.flaky),
    failed: count(t.failed),
    errors: count(t.errors),
    skipped: count(t.skipped),
    // Never more than `skipped`: a file that says so cannot hide a test that did not start.
    platformSkipped: Math.min(count(t.platformSkipped), count(t.skipped)),
  };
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
    type: code(t.type) ?? null,
    reason: code(t.reason) ?? null,
    budgetScope: code(t.budgetScope) ?? null,
    message: hideRememberReason(str(t.message) ?? ''),
    durationMs: num(t.durationMs) ?? null,
    costUsd: usd(t.costUsd) ?? null,
    retriedCostUsd: usd(t.retriedCostUsd) ?? null,
    attempts: (index(t.attempts) ?? 0) >= 1 ? (t.attempts as number) : null,
    cache: parseCache(t.cache),
    artifacts: strings(t.artifacts),
    flakyFailures: strings(t.flakyFailures).map(hideRememberReason),
  };
}

function parseAbout(v: Rec): Pick<RunSummary, 'suite' | 'flows'> {
  const text = (x: unknown): string => (str(x) ?? '').trim();
  const suite = isRec(v.suite) ? { name: text(v.suite.name), description: text(v.suite.description) } : undefined;
  const flows = (Array.isArray(v.flows) ? v.flows : []).flatMap((f: unknown) => {
    const flow = isRec(f) ? { flow: text(f.flow), name: text(f.name), description: text(f.description) } : undefined;
    return flow?.flow && (flow.name || flow.description) ? [flow] : [];
  });
  return { ...(suite?.name ? { suite } : {}), ...(flows.length ? { flows } : {}) };
}

/**
 * summary.json (schemaVersion 1 or 2) as the viewer uses it, or undefined when it is not one. Fields an
 * older runner did not write (cost, budget, cache, attempts) are null.
 */
export function parseSummary(value: unknown): RunSummary | undefined {
  if (!isRec(value) || (value.schemaVersion !== 1 && value.schemaVersion !== 2) || !Array.isArray(value.tests)) return undefined;
  return {
    suiteName: str(value.suiteName) ?? '',
    ...parseAbout(value),
    startedAt: str(value.startedAt) ?? null,
    durationMs: num(value.durationMs) ?? null,
    totals: parseTotals(value.totals),
    costUsd: usd(value.costUsd) ?? null,
    budget: parseBudget(value.budget),
    cache: parseCache(value.cache),
    tests: value.tests.map(parseSummaryTest).filter((x): x is SummaryTest => x !== undefined),
  };
}

/**
 * Whether a parsed summary.json is one `apollo-run run` wrote while its run was still going
 * (`state: "running"`): what was known so far, not the run's result. The viewer treats such a run
 * as it treats one that has no summary.json yet (in progress, or unfinished once nothing changes).
 */
export function isRunningSummary(value: unknown): boolean {
  return isRec(value) && value.state === 'running';
}

export function toRunListEntry(id: string, s: RunSummary): RunListEntry {
  return { id, suiteName: s.suiteName, startedAt: s.startedAt, durationMs: s.durationMs, totals: s.totals, costUsd: s.costUsd, budget: s.budget };
}

/** The body of `/api/runs`, checked like a file: entries that are not runs are left out. */
export function parseRunList(value: unknown): RunListEntry[] {
  if (!isRec(value) || !Array.isArray(value.runs)) return [];
  return value.runs.flatMap((r): RunListEntry[] => {
    if (!isRec(r)) return [];
    const id = str(r.id);
    if (id === undefined || (id !== ROOT_RUN_ID && !isSafeSegment(id))) return [];
    return [{
      id,
      suiteName: str(r.suiteName) ?? '',
      startedAt: str(r.startedAt) ?? null,
      durationMs: num(r.durationMs) ?? null,
      totals: parseTotals(r.totals),
      costUsd: usd(r.costUsd) ?? null,
      budget: parseBudget(r.budget),
      ...(r.inProgress === true ? { inProgress: true as const } : r.unfinished === true ? { unfinished: true as const } : {}),
    }];
  });
}

// ---- Verdict source ----

/**
 * What decided a status: an `assert:` (assertion), the pro verifier, the step's own verdict (the
 * planner, or a guard: stuck, the step's action cap, a setup step, a model or device error), a
 * replay from the cache with no model call (steps only), a budget stop (timeout, cost or action
 * limit, run cancel), the runner's infrastructure (no device, sink or config failure), or the
 * run's platform (a test whose `platforms:` exclude it, or whose one platform has no usable
 * device connected, is skipped; the message says why).
 */
export const VERDICT_SOURCES = ['assertion', 'verifier', 'step', 'replay', 'budget', 'infra', 'platform'] as const;
export type VerdictSource = (typeof VERDICT_SOURCES)[number];

export interface Verdict {
  source: VerdictSource;
  /** Why, in a few words, when the source alone does not say: `stuck`, `run cost limit`, `not started: run cancelled`. */
  cause: string | null;
}

/** Abort reasons: the test's budget signal fired. */
const BUDGET_STOPS: readonly string[] = ['timeout', 'budget', 'cancelled'];
const STOP_TEXT: Readonly<Record<string, string>> = { timeout: 'timeout', budget: 'cost limit', cancelled: 'run cancelled' };
const SCOPE_TEXT: Readonly<Record<string, string>> = { test: 'test cost limit', run: 'run cost limit', actions: 'test action total' };
const CAUSE_TEXT: Readonly<Record<string, string>> = {
  'stuck': 'stuck: the screen stopped changing',
  'max-actions': "the step's action cap",
  'setup': 'a setup step did not pass',
  'error': 'no verdict: model or device error',
};
const NOT_STARTED_TEXT: Readonly<Record<string, string>> = { budget: 'run cost limit', cancelled: 'run cancelled', aborted: 'runner error' };

const own = (t: Readonly<Record<string, string>>, k: string): string | undefined => (Object.hasOwn(t, k) ? t[k] : undefined);
function stopText(reason: string, scope: string | null): string {
  if (reason === 'budget' && scope) return own(SCOPE_TEXT, scope) ?? `budget: ${scope}`;
  return own(STOP_TEXT, reason) ?? reason;
}
const causeText = (c: string): string => own(CAUSE_TEXT, c) ?? c;

/** The codes testVerdict reads: summary.json's for a test, or an attempt's result line (TimelineResult). */
export interface VerdictCodes {
  status: string;
  type: string | null;
  reason: string | null;
  budgetScope: string | null;
}

/**
 * What decided a test's status, from the codes runSummaryJson writes (`type` is failureType for
 * `failed`, errorType for `error`, the not-started reason or `platform` for `skipped`). A failed
 * verdict stands when the budget also tripped; the stop is then part of the cause.
 */
export function testVerdict(t: VerdictCodes): Verdict {
  const stop = t.reason ? stopText(t.reason, t.budgetScope) : null;
  switch (t.status) {
    case 'passed':
    case 'flaky':
      return { source: 'step', cause: null };
    case 'failed': {
      const source: VerdictSource = t.type === 'assertion' ? 'assertion' : t.type === 'verifier' ? 'verifier' : 'step';
      const guard = source === 'step' && t.type !== null && t.type !== 'step' ? causeText(t.type) : null;
      const cause = [guard, stop && `also hit the ${stop}`].filter((x): x is string => !!x).join('; ');
      return { source, cause: cause || null };
    }
    case 'skipped': {
      if (t.type === 'platform') return { source: 'platform', cause: null };
      const why = t.type ? own(NOT_STARTED_TEXT, t.type) ?? t.type : null;
      return { source: t.type === 'budget' || t.type === 'cancelled' ? 'budget' : 'infra', cause: why ? `not started: ${why}` : 'not started' };
    }
    default:
      if (t.reason !== null && BUDGET_STOPS.includes(t.reason)) return { source: 'budget', cause: stop };
      if (t.reason === 'infra') return { source: 'infra', cause: null };
      if (t.reason === 'setup') return { source: 'step', cause: causeText('setup') };
      if (t.type === 'assertion') return { source: 'assertion', cause: 'could not be evaluated' };
      return { source: 'step', cause: causeText(t.reason ?? 'error') };
  }
}

const VERDICT_LABELS: Readonly<Record<VerdictSource, string>> = {
  assertion: 'Assertion',
  verifier: 'Verifier',
  step: 'Step verdict',
  replay: 'Replayed from cache',
  budget: 'Budget stop',
  infra: 'Infrastructure',
  platform: 'Platform filter',
};

export function verdictLabel(v: Verdict): string {
  return v.cause ? `${VERDICT_LABELS[v.source]} (${v.cause})` : VERDICT_LABELS[v.source];
}

/**
 * Like the exit code: any failure is `failed`; errors, tests not started or no tests at all are
 * `error`. Tests skipped for the run's platform do not count, so a run of nothing else had no tests.
 */
export function runOutcome(totals: RunTotals): 'passed' | 'failed' | 'error' {
  if (totals.failed > 0) return 'failed';
  const notStarted = totals.skipped - totals.platformSkipped;
  if (totals.errors > 0 || notStarted > 0 || totals.tests - totals.platformSkipped <= 0) return 'error';
  return 'passed';
}

/** Runs in progress first, then newest first; runs without a start time last. */
export function compareRuns(a: RunListEntry, b: RunListEntry): number {
  const live = Number(b.inProgress === true) - Number(a.inProgress === true);
  if (live !== 0) return live;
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

// ---- Attempts ----

/**
 * The most attempts runSuite makes of a test: the first run and up to MAX_RETRIES retries
 * (packages/spec/src/schema.ts). A copy, because the browser loads this module as is, with no
 * bundler to resolve `@apollo-run/spec`; model.test.ts checks that the two agree.
 */
export const MAX_ATTEMPTS = 11;

/** One run of a test that left an events.jsonl. */
export interface Attempt {
  /** 1 for the first run (`tests/<id>`), n for retry dir `attempts/<n>/<id>` (n = 2, 3, ...). */
  n: number;
  /** Its events.jsonl, relative to the run's dir. */
  events: string;
}

/**
 * The test's attempts, in order, from the events files in its artifacts. runSuite writes a test's
 * artifacts under `tests/<id>` and a retry's under `attempts/<n>/<id>`; the summary lists them
 * relative to the CLI's working dir (or absolute), so the run-relative tail is matched. An attempt
 * number above MAX_ATTEMPTS is not one runSuite writes and is ignored, so a summary cannot make the
 * view list more attempts than that. Empty when the test lists no events file.
 */
export function testAttempts(test: Pick<SummaryTest, 'id' | 'artifacts'>): Attempt[] {
  const id = escapeRe(test.id);
  const tail = new RegExp(`(?:^|/)((?:tests|attempts/([1-9][0-9]{0,8}))/${id}/${escapeRe(EVENTS_FILE)})$`);
  const byN = new Map<number, Attempt>();
  for (const a of test.artifacts) {
    const m = tail.exec(a.replace(/\\/g, '/'));
    if (!m) continue;
    const n = m[2] === undefined ? 1 : Number(m[2]);
    if (n > MAX_ATTEMPTS) continue;
    if (!byN.has(n)) byN.set(n, { n, events: m[1]! });
  }
  return [...byN.values()].sort((a, b) => a.n - b.n);
}

/**
 * The status of the `result` line that the attempt the summary reports ends with: a flaky test's
 * kept attempt passed. Undefined for a test that did not run.
 */
export function reportedResultStatus(status: TestStatus): 'passed' | 'failed' | 'error' | undefined {
  if (status === 'skipped') return undefined;
  return status === 'flaky' ? 'passed' : status;
}

/**
 * The attempt the summary's result comes from. Usually the last, but when a retry ends in an exit-2
 * result (cancel, the run cost limit, an error) runSuite keeps the failed attempt before it, and
 * summary.json does not say which one it kept. So: the last attempt whose events.jsonl `result`
 * has the status the summary implies (reportedResultStatus), else the last attempt. `resultStatus`
 * loads an attempt's final status; attempts are asked from the last back and asking stops at the
 * first match, so the usual case loads one file. A load that fails counts as no match. Undefined
 * when there are no attempts.
 */
export async function findReportedAttempt(
  status: TestStatus,
  attempts: readonly Attempt[],
  resultStatus: (a: Attempt) => Promise<string | undefined>,
): Promise<Attempt | undefined> {
  const want = reportedResultStatus(status);
  if (want !== undefined) {
    for (let i = attempts.length - 1; i >= 0; i--) {
      let got: string | undefined;
      try {
        got = await resultStatus(attempts[i]!);
      } catch {
        got = undefined;
      }
      if (got === want) return attempts[i];
    }
  }
  return attempts[attempts.length - 1];
}

/** The run-relative dir of an attempt: its screenshots sit next to its events.jsonl. */
export function attemptDir(a: Attempt): string {
  return a.events.slice(0, -(EVENTS_FILE.length + 1));
}

// ---- Live progress (a run that has no summary.json yet) ----

/** The longest test id the live views take (a path below `tests/`); a longer one is left out. */
export const MAX_TEST_ID = 4096;

/** A test id as runSuite lays it out on disk: `/`-separated segments that each pass isSafeSegment. */
export function isTestId(v: unknown): v is string {
  return typeof v === 'string' && v.length <= MAX_TEST_ID && v.split('/').every(isSafeSegment);
}

/** The events.jsonl of attempt `n` of `testId`, relative to its run's dir: `tests/<id>/` or `attempts/<n>/<id>/` (runSuite). */
export function attemptEventsPath(testId: string, n: number): string {
  return n === 1 ? `tests/${testId}/${EVENTS_FILE}` : `attempts/${n}/${testId}/${EVENTS_FILE}`;
}

/** The progress snapshot of a run (JSON). The root run is a query value, since a `.` path segment would be normalised away. */
export const progressUrl = (runId: string): string => `/api/progress?run=${encodeURIComponent(runId)}`;
/** The run's event stream (server-sent events). Same origin, so the session cookie goes along and no token is in the URL. */
export const liveUrl = (runId: string): string => `/api/events?run=${encodeURIComponent(runId)}`;

export type StepEndStatus = (typeof STEP_STATUSES)[number];

/** What an attempt's events.jsonl says so far: its step-end records, the last one's status and, once written, its result's status. */
export interface ProgressCounts {
  steps: number;
  lastStatus: StepEndStatus | null;
  /** The `result` line's status; null while the attempt runs. */
  result: string | null;
}

export interface AttemptProgress extends ProgressCounts {
  /** Attempt.n: 1 for `tests/<id>`, n for `attempts/<n>/<id>`. */
  n: number;
}

/** A test of a run in progress: the attempts that have an events.jsonl, in order. */
export interface LiveTest {
  id: string;
  attempts: AttemptProgress[];
}

/** `/api/progress`: whether summary.json is there, and every attempt's events.jsonl found so far, by test id. */
export interface RunProgress {
  complete: boolean;
  /** No summary.json, and no events for a while: the run stopped (RunListEntry.unfinished); nothing to follow. */
  unfinished: boolean;
  tests: LiveTest[];
}

/** The `test-progress` event: an attempt's events.jsonl got new lines. */
export interface TestProgressEvent extends ProgressCounts {
  testId: string;
  attempt: number;
}

/** The `run-updated` event: summary.json appeared or changed, or the run stopped or started writing again. */
export interface RunUpdatedEvent {
  complete: boolean;
  unfinished: boolean;
}

export type LiveEvent =
  | { event: 'run-updated'; data: RunUpdatedEvent }
  | { event: 'test-progress'; data: TestProgressEvent };

/** Count one events.jsonl record into `p` (the server reads the file a line at a time). */
export function addProgress(p: ProgressCounts, record: unknown): void {
  if (!isRec(record)) return;
  if (record.type === 'step-end' && isRec(record.step)) {
    p.steps++;
    p.lastStatus = oneOf(record.step.status, STEP_STATUSES) ?? 'error';
  } else if (record.type === 'result' && isRec(record.result)) {
    p.result = code(record.result.status) ?? 'error';
  }
}

const attemptNumber = (v: unknown): number | undefined => {
  const n = index(v);
  return n !== undefined && n >= 1 && n <= MAX_ATTEMPTS ? n : undefined;
};

function progressCounts(v: Rec): ProgressCounts {
  return { steps: index(v.steps) ?? 0, lastStatus: oneOf(v.lastStatus, STEP_STATUSES) ?? null, result: code(v.result) ?? null };
}

/** The body of `/api/progress`, checked like a file: tests with an unsafe id and attempts out of range are left out. */
export function parseProgress(value: unknown): RunProgress | undefined {
  if (!isRec(value) || typeof value.complete !== 'boolean' || !Array.isArray(value.tests)) return undefined;
  const tests = new Map<string, LiveTest>();
  for (const t of value.tests) {
    if (!isRec(t) || !isTestId(t.id) || tests.has(t.id) || !Array.isArray(t.attempts)) continue;
    const byN = new Map<number, AttemptProgress>();
    for (const a of t.attempts) {
      const n = isRec(a) ? attemptNumber(a.n) : undefined;
      if (n !== undefined && !byN.has(n)) byN.set(n, { n, ...progressCounts(a as Rec) });
    }
    if (byN.size > 0) tests.set(t.id, { id: t.id, attempts: [...byN.values()].sort((x, y) => x.n - y.n) });
  }
  return { complete: value.complete, unfinished: value.unfinished === true, tests: [...tests.values()] };
}

/** One event of the stream (its `event:` name and `data:` JSON), checked; undefined for anything else. */
export function parseLiveEvent(event: string, data: string): LiveEvent | undefined {
  let v: unknown;
  try {
    v = JSON.parse(data);
  } catch {
    return undefined;
  }
  if (!isRec(v)) return undefined;
  if (event === 'run-updated') return typeof v.complete === 'boolean' ? { event, data: { complete: v.complete, unfinished: v.unfinished === true } } : undefined;
  if (event !== 'test-progress' || !isTestId(v.testId)) return undefined;
  const attempt = attemptNumber(v.attempt);
  return attempt === undefined ? undefined : { event, data: { testId: v.testId, attempt, ...progressCounts(v) } };
}

/** A running test's attempts, as testAttempts gives a finished one's. */
export function liveAttempts(t: LiveTest): Attempt[] {
  return t.attempts.map((a) => ({ n: a.n, events: attemptEventsPath(t.id, a.n) }));
}

/**
 * `running` until the last attempt's result line is written, then that result's status (a retry
 * may still follow). In an unfinished run (`stopped`) a test without its result is `unfinished`.
 */
export function liveTestStatus(t: LiveTest, stopped = false): string {
  return t.attempts[t.attempts.length - 1]?.result ?? (stopped ? 'unfinished' : 'running');
}

/**
 * The summary entry renderTest takes, for a test that is still running: its id as its name, and no
 * file, message, cost or cache yet. Its `status` is a placeholder: renderTest with `live` shows the
 * test as running and reads no status, verdict, duration or cost from it.
 */
export function liveSummaryTest(t: LiveTest): SummaryTest {
  return {
    id: t.id, name: t.id, file: null, status: 'skipped', type: null, reason: null, budgetScope: null, message: '', durationMs: null,
    costUsd: null, retriedCostUsd: null, attempts: t.attempts.length, cache: null, artifacts: [], flakyFailures: [],
  };
}

// ---- Hash routes ----

export type Route =
  | { view: 'runs' }
  | { view: 'run'; runId: string }
  | { view: 'test'; runId: string; testId: string; attempt?: number; step?: number; shot?: number }
  | { view: 'not-found' };

const enc = encodeURIComponent;

export const runsRoute = (): string => '#/';
export const runRoute = (runId: string): string => `#/run/${enc(runId)}`;
/** A test, optionally one attempt of it (Attempt.n), a step of that attempt and a screenshot of the step. */
export function testRoute(runId: string, testId: string, at: { attempt?: number; step?: number; shot?: number } = {}): string {
  let r = `${runRoute(runId)}/test/${enc(testId)}`;
  if (at.attempt !== undefined) r += `/attempt/${at.attempt}`;
  if (at.step !== undefined) r += `/step/${at.step}`;
  if (at.step !== undefined && at.shot !== undefined) r += `/shot/${at.shot}`;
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
  const [a, runId, b, testId, ...rest] = segs;
  if (segs.length === 0) return { view: 'runs' };
  if (a !== 'run' || runId === undefined) return { view: 'not-found' };
  if (segs.length === 2) return { view: 'run', runId };
  if (b !== 'test' || testId === undefined) return { view: 'not-found' };
  const route: Extract<Route, { view: 'test' }> = { view: 'test', runId, testId };
  // `[attempt/<n>][/step/<i>[/shot/<j>]]`, in this order.
  if (rest[0] === 'attempt') {
    const attempt = n(rest[1]);
    if (attempt === undefined || attempt < 1) return { view: 'not-found' };
    route.attempt = attempt;
    rest.splice(0, 2);
  }
  if (rest.length === 0) return route;
  const step = n(rest[1]);
  if (rest[0] !== 'step' || step === undefined) return { view: 'not-found' };
  route.step = step;
  if (rest.length === 2) return route;
  const shot = n(rest[3]);
  if (rest.length === 4 && rest[2] === 'shot' && shot !== undefined) return { ...route, shot };
  return { view: 'not-found' };
}

// ---- events.jsonl (packages/runner/src/sink.ts) ----

/**
 * One JSON value per line; blank lines skipped, lines that do not parse counted. `partial`: the
 * file is still being written (its run has no summary.json yet), so text after the last newline is
 * a line the writer has not finished: it is left out, not counted as bad.
 */
export function parseJsonl(text: string, opts: { partial?: boolean } = {}): { records: unknown[]; badLines: number } {
  const records: unknown[] = [];
  let badLines = 0;
  const body = opts.partial ? text.slice(0, text.lastIndexOf('\n') + 1) : text;
  for (const line of body.split('\n')) {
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

/** A device action or refusal, as one line, and whether it was replayed from the cache (no model call). */
export interface TimelineAction {
  text: string;
  cached: boolean;
}

/** The replay cache for one action step, from its `replay` events (or its step-end `replay`). */
export interface StepCache {
  /** `hit`: replayed; `miss`: run live (after `actions` replayed ones); `attempt`: a replay began and has no result yet. */
  status: 'hit' | 'miss' | 'attempt';
  /** Actions replayed. */
  actions: number;
  /** Why it missed. */
  reason?: string;
  /** Set when the step was queued to self-heal: the action count of its new entry. */
  healQueued?: number;
}

export interface StepCost {
  /** What the run's meter charged while the step ran (step-end `meteredCostUsd`, else the step's reported usage); null until it ends. */
  usd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  /** Planner and verifier calls in the step's events. */
  modelCalls: number;
  /** Their model ids, first used first (at most MAX_MODELS). */
  models: string[];
}

export interface TimelineStep {
  index: number;
  /** When the step started (its `step-start` `at`, the runner's clock in ms), when the runner wrote it. */
  startedAt?: number;
  /** `action`, `assert`, `remember`, or another short lowercase code a newer runner writes. */
  kind: string;
  /** The step text; a `remember` step's only when it has the runner's form (else `remember`). */
  text: string;
  /** The device role the step ran on, in a multi-device test. */
  device?: string;
  /** A `remember` step's memory name (`${memory.<key>}`), when its text names one. Its value is never kept. */
  memoryKey?: string;
  /** `unfinished` until its step-end event. */
  status: StepStatus;
  message: string;
  durationMs: number | null;
  shots: Shot[];
  /** Device actions and refusals, in order. */
  actions: TimelineAction[];
  /** The planner's latest reasoning, when it says more than the step text. */
  reasoning?: string;
  assertions: TimelineAssertion[];
  cost: StepCost;
  /** Absent when the cache was not read for the step. */
  cache?: StepCache;
  /** The pro verifier's last verdict on the step. */
  verify?: { verdict: 'pass' | 'fail'; reason: string };
  /** The agent's own cause for a failed step (`stuck`, `verifier`, `max-actions`). */
  cause?: string;
  /** What decided the step's status; absent while it runs. */
  verdict?: Verdict;
}

/** The final `result` line of an attempt (TestResult). */
export interface TimelineResult {
  status: string;
  message: string;
  durationMs: number | null;
  /** As in summary.json: failureType for `failed`, errorType for `error` (see testVerdict). */
  type: string | null;
  reason: string | null;
  budgetScope: string | null;
  /** This attempt's spend before teardown (`meteredCostUsd`). */
  costUsd: number | null;
  /** Teardown's spend, when the test has teardown. */
  teardownCostUsd: number | null;
  /** `costUsd` per model role, in file order. */
  costByRole: { role: string; usd: number }[];
  /** `healed` is null: the cache write runs after this line. */
  cache: CacheCounts | null;
  /** The attempt's network capture (`apollo-run run --capture-network`); null without one. */
  network: NetworkInfo | null;
}

/** One of the slowest requests of a capture. */
export interface NetworkRequest { method: string; url: string; status: number; timeMs: number }

/** A result line's `network` (TestResult.network): the capture's summary. */
export interface NetworkInfo {
  /** The redacted HAR's file name next to events.jsonl; null when none was written. */
  har: string | null;
  total: number;
  failed: number;
  /** Slowest first, at most MAX_SLOW_REQUESTS. */
  slowest: NetworkRequest[];
  /** Requests per host, most first, at most MAX_NETWORK_HOSTS. */
  byHost: { host: string; count: number }[];
  /** Hosts left out of `byHost`. */
  moreHosts: number;
  problem: string | null;
  /** TLS connections forwarded without decryption, per server, most first, at most MAX_NETWORK_HOSTS. */
  httpsNotCaptured: { host: string; count: number }[];
  /** Servers left out of `httpsNotCaptured`. */
  moreHttpsNotCaptured: number;
  /** Roles of a multi-device test whose device was not captured. */
  devicesNotCaptured: string[];
}

/** The capture's HAR is `network.har`; any other name is not linked. */
const HAR_FILE = /^network\.har$/;
export const MAX_SLOW_REQUESTS = 5;
export const MAX_NETWORK_HOSTS = 20;
const MAX_URL_TEXT = 200;
const MAX_HOST_TEXT = 120;

function parseNetwork(v: unknown): NetworkInfo | null {
  if (!isRec(v)) return null;
  const har = str(v.har);
  const slowest = (Array.isArray(v.slowest) ? v.slowest : []).flatMap((r: unknown): NetworkRequest[] => {
    if (!isRec(r)) return [];
    const method = str(r.method);
    const url = str(r.url);
    if (method === undefined || url === undefined) return [];
    return [{ method: truncate(method, 16), url: truncate(url, MAX_URL_TEXT), status: index(r.status) ?? 0, timeMs: Math.max(0, num(r.timeMs) ?? 0) }];
  }).slice(0, MAX_SLOW_REQUESTS);
  const perHost = (counts: unknown): { host: string; count: number }[] => (isRec(counts) ? Object.entries(counts) : []).flatMap(([host, n]): { host: string; count: number }[] => {
    const count = index(n);
    return count !== undefined ? [{ host: truncate(host, MAX_HOST_TEXT), count }] : [];
  }).sort((a, b) => b.count - a.count || (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
  const hosts = perHost(v.byHost);
  const https = perHost(v.httpsNotCaptured);
  return {
    har: har !== undefined && HAR_FILE.test(har) ? har : null,
    total: index(v.total) ?? 0,
    failed: index(v.failed) ?? 0,
    slowest,
    byHost: hosts.slice(0, MAX_NETWORK_HOSTS),
    moreHosts: Math.max(0, hosts.length - MAX_NETWORK_HOSTS),
    problem: str(v.problem) !== undefined ? truncate(str(v.problem)!, MAX_REASON_TEXT) : null,
    httpsNotCaptured: https.slice(0, MAX_NETWORK_HOSTS),
    moreHttpsNotCaptured: Math.max(0, https.length - MAX_NETWORK_HOSTS),
    devicesNotCaptured: (Array.isArray(v.devicesNotCaptured) ? v.devicesNotCaptured : []).flatMap((r: unknown) => (typeof r === 'string' ? [truncate(r, MAX_HOST_TEXT)] : [])).slice(0, MAX_NETWORK_HOSTS),
  };
}

/**
 * A recording that can be played: a file next to events.jsonl and its times on the clock of the
 * steps' `startedAt` (ms): `startRequestedAt` just before the recorder was asked to start (no frame
 * is earlier), `startedAt` when its start answered (the first frame can come before or after it),
 * `stopRequestedAt` just before it was asked to stop (older runners: the first and last absent).
 * See videoStartAt. `device`: its role, in a multi-device test.
 */
export interface PlayableVideo {
  file: string;
  startRequestedAt?: number;
  startedAt: number;
  stopRequestedAt?: number;
  device?: string;
}

/**
 * A screen recording of the attempt (`--record-video`), from its `video` event: one that can be
 * played, or one the sink left out because a secret may be on screen, or (`memory`) because a
 * screenshot of the attempt showed a remembered value (`omitted: 'memory'`).
 */
export type TimelineVideo = PlayableVideo | { omitted: true; memory?: true; device?: string };

/** A recording that did not start or stop cleanly (`recording` event): there is no video for it. */
export interface RecordingWarning {
  message: string;
  device?: string;
}

export interface TestTimeline {
  steps: TimelineStep[];
  /** From the final `result` line; absent while the test runs or when the sink stopped early. */
  result?: TimelineResult;
  /** The attempt's recordings (at most MAX_VIDEOS), when it was recorded. */
  videos?: TimelineVideo[];
  /** Why a recording is missing (at most MAX_VIDEOS). */
  recordingWarnings?: RecordingWarning[];
}

/** The sink names screenshots `screenshot-0001.png`, ...; anything else is not shown. */
const SHOT_FILE = /^screenshot-[0-9]{4,9}\.png$/;
/** runTest names videos `video.mp4` and `video-<role>.mp4` (the role checked with deviceRole); anything else is not shown. */
const VIDEO_FILE = /^video(?:-([a-z][a-z0-9_-]*))?\.mp4$/;
/** The most videos and recording warnings kept for one attempt (one per device role). */
export const MAX_VIDEOS = 16;

function videoOf(r: Rec): TimelineVideo | undefined {
  const device = deviceRole(r.device);
  const role = device ? { device } : {};
  if (r.omitted !== undefined) return { omitted: true, ...(r.omitted === 'memory' ? { memory: true as const } : {}), ...role };
  const file = str(r.file);
  const m = file !== undefined ? VIDEO_FILE.exec(file) : null;
  const startRequestedAt = num(r.startRequestedAt);
  const startedAt = num(r.startedAt);
  const stopRequestedAt = num(r.stopRequestedAt);
  // The file names its role: never another role's (or a longer one than deviceRole takes).
  if (!m || startedAt === undefined || (m[1] ?? undefined) !== device || !isSafeSegment(file!)) return undefined;
  // A time on the wrong side of `startedAt` is not one: left out.
  return {
    file: file!,
    ...(startRequestedAt !== undefined && startRequestedAt <= startedAt ? { startRequestedAt } : {}),
    startedAt,
    ...(stopRequestedAt !== undefined && stopRequestedAt >= startedAt ? { stopRequestedAt } : {}),
    ...role,
  };
}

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
const MAX_REASON_TEXT = 300;
/** Model ids listed per step; more are counted in `modelCalls` only. */
export const MAX_MODELS = 4;
const MAX_MODEL_ID = 80;
const MAX_ROLES = 16;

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

function noteModel(s: TimelineStep, modelId: unknown): void {
  s.cost.modelCalls++;
  const id = str(modelId);
  if (id && s.cost.models.length < MAX_MODELS) {
    const shown = truncate(id, MAX_MODEL_ID);
    if (!s.cost.models.includes(shown)) s.cost.models.push(shown);
  }
}

function replayOf(v: unknown): StepCache | undefined {
  if (!isRec(v)) return undefined;
  const status = oneOf(v.status, ['hit', 'miss'] as const);
  if (!status) return undefined;
  const reason = str(v.reason);
  return { status, actions: index(v.actions) ?? 0, ...(reason !== undefined ? { reason: truncate(reason, MAX_REASON_TEXT) } : {}) };
}

/** failureType / errorType of a result line (packages/runner/src/reports.ts), from its own fields. */
function resultType(r: Rec, status: string): string | null {
  const cause = code(r.cause);
  if (status === 'failed') {
    if (cause === 'assertion') return 'assertion';
    const steps = Array.isArray(r.steps) ? r.steps : [];
    const failing = steps.findLast((s) => isRec(s) && s.status === 'failed') as Rec | undefined;
    return (isRec(failing?.result) ? code(failing.result.cause) : undefined) ?? 'step';
  }
  if (status === 'error') return code(r.reason) ?? (cause === 'assertion' ? 'assertion' : 'error');
  return null;
}

function parseResult(r: Rec): TimelineResult {
  const status = code(r.status) ?? 'error';
  const roles = isRec(r.costByRole) ? Object.entries(r.costByRole) : [];
  return {
    status,
    message: hideRememberReason(str(r.message) ?? ''),
    durationMs: num(r.durationMs) ?? null,
    type: resultType(r, status),
    reason: code(r.reason) ?? null,
    budgetScope: code(r.budgetScope) ?? null,
    costUsd: usd(r.meteredCostUsd) ?? null,
    teardownCostUsd: isRec(r.teardown) ? usd(r.teardown.costUsd) ?? null : null,
    costByRole: roles.flatMap(([role, v]) => {
      const n = usd(v);
      return code(role) !== undefined && n !== undefined ? [{ role, usd: n }] : [];
    }).slice(0, MAX_ROLES),
    cache: parseCache(r.cache),
    network: parseNetwork(r.network),
  };
}

/**
 * What decided a finished step: a budget stop (the step in error the attempt's result says the
 * budget stopped: an assertion cut short too, as it was never evaluated), its assertion, the
 * verifier, a replay with no model call, or the step's own verdict.
 */
function stepVerdict(s: TimelineStep, budgetStop: string | undefined): Verdict | undefined {
  if (s.status === 'unfinished') return undefined;
  if (budgetStop !== undefined && s.status === 'error') return { source: 'budget', cause: budgetStop };
  if (s.kind === 'assert') return { source: 'assertion', cause: s.status === 'error' ? 'could not be evaluated' : null };
  if (s.cause === 'verifier' || (s.verify && s.status !== 'error')) return { source: 'verifier', cause: null };
  if (s.cache?.status === 'hit' && s.cost.modelCalls === 0 && s.status === 'passed') return { source: 'replay', cause: null };
  if (s.status === 'error') return { source: 'step', cause: causeText('error') };
  return { source: 'step', cause: s.cause ? causeText(s.cause) : null };
}

/**
 * How many steps the attempt's main sequence (setup, steps, expected_state) ran: the length of the
 * result's `steps`, which holds those steps' records (indexes 0 to n - 1) and never teardown's
 * (indexes from the plan's length on). Without `steps`, the lowest teardown step index; undefined
 * when the result has neither.
 */
function mainStepCount(r: Rec): number | undefined {
  if (Array.isArray(r.steps)) return r.steps.length;
  const teardown = isRec(r.teardown) && Array.isArray(r.teardown.steps) ? r.teardown.steps : [];
  return teardown.reduce<number | undefined>((min, t) => {
    const i = isRec(t) ? index(t.index) : undefined;
    return i !== undefined && (min === undefined || i < min) ? i : min;
  }, undefined);
}

/** The test's steps, in order, from its events.jsonl records. Records it does not know are skipped. */
export function buildTimeline(records: readonly unknown[]): TestTimeline {
  const steps = new Map<number, TimelineStep>();
  const step = (i: number): TimelineStep => {
    let s = steps.get(i);
    if (!s) {
      s = {
        index: i, kind: 'action', text: '', status: 'unfinished', message: '', durationMs: null, shots: [], actions: [], assertions: [],
        cost: { usd: null, inputTokens: null, outputTokens: null, modelCalls: 0, models: [] },
      };
      steps.set(i, s);
    }
    return s;
  };
  let result: TimelineResult | undefined;
  const videos: TimelineVideo[] = [];
  const recordingWarnings: RecordingWarning[] = [];
  /** Steps below this index are the main sequence's; teardown's come after. Undefined: not known. */
  let mainSteps: number | undefined;
  for (const r of records) {
    if (!isRec(r)) continue;
    if (r.type === 'step-start') {
      const i = index(r.index);
      if (i === undefined) continue;
      const s = step(i);
      s.kind = code(r.kind) ?? s.kind;
      s.text = str(r.text) ?? s.text;
      const device = deviceRole(r.device);
      if (device) s.device = device;
      const at = num(r.at);
      if (at !== undefined) s.startedAt = at;
    } else if (r.type === 'video' && r.omitted !== undefined && r.omitted !== 'secret' && r.omitted !== 'memory') {
      // The sink could not keep the file (`omitted: 'error'`): no video, and why.
      const device = deviceRole(r.device);
      if (recordingWarnings.length < MAX_VIDEOS) {
        recordingWarnings.push({ message: truncate(str(r.message) ?? 'the video could not be kept', MAX_REASON_TEXT), ...(device ? { device } : {}) });
      }
    } else if (r.type === 'video') {
      const v = videoOf(r);
      if (v && videos.length < MAX_VIDEOS) videos.push(v);
    } else if (r.type === 'recording') {
      const message = str(r.message);
      const device = deviceRole(r.device);
      if (message !== undefined && recordingWarnings.length < MAX_VIDEOS) {
        recordingWarnings.push({ message: truncate(message, MAX_REASON_TEXT), ...(device ? { device } : {}) });
      }
    } else if (r.type === 'agent') {
      const i = index(r.index);
      const ev = r.event;
      if (i === undefined || !isRec(ev)) continue;
      const s = step(i);
      // Events of a replayed step carry `source: 'cache'`: no model chose those actions.
      const cached = r.source === 'cache';
      const action = (text: string): void => {
        s.actions.push({ text, cached });
      };
      if (ev.type === 'observe') {
        const shot = shotOf(isRec(ev.observation) ? ev.observation.screenshot : undefined);
        if (shot) s.shots.push(shot);
      } else if (ev.type === 'plan' && isRec(ev.decision)) {
        noteModel(s, ev.modelId);
        const reasoning = normalized(ev.decision.think) ?? normalized(ev.decision.plan);
        if (reasoning && reasoning !== s.text.trim()) s.reasoning = reasoning;
      } else if (ev.type === 'verify') {
        noteModel(s, ev.modelId);
        const verdict = oneOf(ev.verdict, ['pass', 'fail'] as const);
        if (verdict) s.verify = { verdict, reason: truncate(str(ev.reason) ?? '', MAX_REASON_TEXT) };
      } else if (ev.type === 'act') {
        action(describeAction(ev.action));
      } else if (ev.type === 'action-failed') {
        const intent = isRec(ev.intent) ? str(ev.intent.type) : undefined;
        action(`failed ${intent ?? 'action'}: ${str(ev.error) ?? ''}`.trim());
      } else if (ev.type === 'policy-violation') {
        action(`refused: ${str(ev.violation) ?? ''}`.trim());
      } else if (ev.type === 'stuck') {
        action(`stuck: ${str(ev.reason) ?? ''}`.trim());
      }
    } else if (r.type === 'replay') {
      const i = index(r.index);
      if (i === undefined) continue;
      const s = step(i);
      if (r.status === 'attempt') {
        s.cache ??= { status: 'attempt', actions: 0 };
      } else if (r.status === 'heal-queued') {
        s.cache = { ...(s.cache ?? { status: 'miss', actions: 0 }), healQueued: index(r.actions) ?? 0 };
      } else {
        const got = replayOf(r);
        if (got) s.cache = { ...got, ...(s.cache?.healQueued !== undefined ? { healQueued: s.cache.healQueued } : {}) };
      }
    } else if (r.type === 'step-end' && isRec(r.step)) {
      const i = index(r.step.index);
      if (i === undefined) continue;
      const s = step(i);
      s.kind = code(r.step.kind) ?? s.kind;
      s.text = s.text || (str(r.step.text) ?? '');
      const device = deviceRole(r.step.device);
      if (device) s.device = device;
      s.status = oneOf(r.step.status, STEP_STATUSES) ?? 'error';
      s.message = str(r.step.message) ?? '';
      s.durationMs = num(r.step.durationMs) ?? null;
      const usage = isRec(r.step.usage) ? r.step.usage : {};
      s.cost.usd = usd(r.step.meteredCostUsd) ?? usd(usage.costUsd) ?? null;
      s.cost.inputTokens = index(usage.inputTokens) ?? null;
      s.cost.outputTokens = index(usage.outputTokens) ?? null;
      const cause = isRec(r.step.result) ? code(r.step.result.cause) : undefined;
      if (cause) s.cause = cause;
      // The step's own record of its lookup, when its `replay` event did not make it into the file.
      if (!s.cache || s.cache.status === 'attempt') {
        const got = replayOf(r.step.replay);
        if (got) s.cache = got;
      }
    } else if (r.type === 'assertion' && isRec(r.assertion)) {
      const i = index(r.assertion.index);
      if (i === undefined) continue;
      step(i).assertions.push({
        status: str(r.assertion.status) ?? 'error',
        text: str(r.assertion.text) ?? '',
        message: str(r.assertion.message) ?? '',
      });
    } else if (r.type === 'result' && isRec(r.result)) {
      result = parseResult(r.result);
      mainSteps = mainStepCount(r.result);
    }
  }
  const sorted = [...steps.values()].sort((a, b) => a.index - b.index);
  // The sequence stops at its first step that did not pass: when the budget stopped the attempt,
  // that is the step it stopped. Never a teardown step: teardown runs under its own budget after
  // the stop, and a stop between two steps leaves no main step in error.
  const stopped = result?.status === 'error' && result.reason !== null && BUDGET_STOPS.includes(result.reason)
    ? sorted.find((s) => s.status === 'error' && (mainSteps === undefined || s.index < mainSteps))
    : undefined;
  for (const s of sorted) {
    if (s.kind === 'remember') hideRemembered(s);
    const v = stepVerdict(s, s === stopped && result?.reason ? stopText(result.reason, result.budgetScope) : undefined);
    if (v) s.verdict = v;
  }
  return {
    steps: sorted,
    ...(result ? { result } : {}),
    ...(videos.length ? { videos } : {}),
    ...(recordingWarnings.length ? { recordingWarnings } : {}),
  };
}

// ---- Video and steps ----

/** A seek lands this far after a step's start: at its exact start it can land on the frame before, or before the first keyframe. */
export const SEEK_AFTER_START_S = 0.05;
/** A seek stays this far before the end: a seek to the very end shows no frame in some browsers. */
export const SEEK_END_MARGIN_S = 0.05;

/**
 * The recording shown with `step`: its role's in a multi-device test (none when that role has no
 * recording: never another role's screen), else the first. Undefined when there is none.
 */
export function videoForStep(t: TestTimeline, step: TimelineStep | undefined): TimelineVideo | undefined {
  const videos = t.videos ?? [];
  return step?.device !== undefined ? videos.find((v) => v.device === step.device) : videos[0];
}

/** The times of a recording videoStartAt needs. */
export type VideoTiming = Pick<PlayableVideo, 'startRequestedAt' | 'startedAt' | 'stopRequestedAt'>;

/**
 * How long after its start answered a recording's first frame may come: scrcpy's start answers
 * once it survived a 300 ms startup check, and its first frame comes about 0.5 to 1 s after launch.
 */
export const FIRST_FRAME_LATE_MS = 2000;

/**
 * When the video's first frame was taken, on the steps' clock (ms), once its `duration` (seconds)
 * is known: its last frame is at or just after `stopRequestedAt`, so `stopRequestedAt - duration`.
 * Used only within its window: not before `startRequestedAt` (no frame is earlier) and not after
 * `startedAt` + FIRST_FRAME_LATE_MS. Outside it the duration does not fit the times (a video cut
 * short, frames dropped): `startedAt`. So is it without a finite duration, `startRequestedAt` or
 * `stopRequestedAt` (an older runner).
 */
export function videoStartAt(video: VideoTiming, duration?: number): number {
  const { startRequestedAt, startedAt, stopRequestedAt } = video;
  if (startRequestedAt === undefined || stopRequestedAt === undefined) return startedAt;
  if (duration === undefined || !Number.isFinite(duration) || duration <= 0) return startedAt;
  const first = stopRequestedAt - duration * 1000;
  return first >= startRequestedAt && first <= startedAt + FIRST_FRAME_LATE_MS ? first : startedAt;
}

/** Where (seconds into the video) a step that started at `at` (ms) is, never before 0. `duration`: as for videoStartAt. */
export function offsetIn(video: VideoTiming, at: number, duration?: number): number {
  return Math.max(0, (at - videoStartAt(video, duration)) / 1000);
}

/** Where (seconds into `video`) step `s` started, never before 0; undefined when either time is not known. */
export function stepOffset(s: Pick<TimelineStep, 'startedAt'>, video: TimelineVideo | VideoTiming, duration?: number): number | undefined {
  if ('omitted' in video || s.startedAt === undefined) return undefined;
  return offsetIn(video, s.startedAt, duration);
}

/** A step's start in a video, in seconds. */
export interface VideoMark {
  index: number;
  at: number;
}

/** Every step's start in `video` (steps of every role: they run one at a time), in time order. `duration`: as for videoStartAt. */
export function videoMarks(t: { steps: readonly Pick<TimelineStep, 'index' | 'startedAt'>[] }, video: TimelineVideo | VideoTiming, duration?: number): VideoMark[] {
  return t.steps.flatMap((s) => {
    const at = stepOffset(s, video, duration);
    return at === undefined ? [] : [{ index: s.index, at }];
  }).sort((a, b) => a.at - b.at || a.index - b.index);
}

/** The step playing at `time` seconds: the last to start at or before it; undefined before the first. `marks` in time order. */
export function stepAtTime(marks: readonly VideoMark[], time: number): number | undefined {
  let found: number | undefined;
  for (const m of marks) {
    if (m.at > time) break;
    found = m.index;
  }
  return found;
}

/**
 * Where to seek for a step that starts `offset` seconds in: SEEK_AFTER_START_S after it, kept
 * within [0, duration - SEEK_END_MARGIN_S] (only above 0 while the duration is not known).
 */
export function seekTarget(offset: number, duration: number): number {
  const want = Number.isFinite(offset) ? offset + SEEK_AFTER_START_S : 0;
  const last = Number.isFinite(duration) && duration > 0 ? Math.max(0, duration - SEEK_END_MARGIN_S) : Infinity;
  return Math.min(Math.max(0, want), last);
}

/**
 * A `remember` step keeps its key and the text naming it, never its value: the runner's message
 * is replaced (rememberMessage), and a text not in the runner's form is not shown.
 */
function hideRemembered(s: TimelineStep): void {
  const key = REMEMBER_TEXT.exec(s.text)?.[1];
  if (key) s.memoryKey = key;
  else s.text = 'remember';
  s.message = rememberMessage(key, s.status, s.message);
}

/** The step to open first: the one that did not pass, else the last. Undefined when there are none. */
export function defaultStep(t: TestTimeline): number | undefined {
  const bad = t.steps.find((s) => s.status !== 'passed');
  return (bad ?? t.steps[t.steps.length - 1])?.index;
}

// ---- Labels and formatting ----

const usdDecimals = (n: number): number => (n === 0 || Math.abs(n) >= 0.01 ? 2 : 4);

/** `$1.23`, or `$0.0042` below a cent (as the runner's formatUsd); `NA` when unknown. */
export function formatUsd(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return 'NA';
  return `$${n.toFixed(usdDecimals(n))}`;
}

/**
 * `used / limit` with the fewest decimals (from formatUsd's) at which the shown amounts compare
 * the way the budget check did (a copy of the runner's formatUsdAgainst, which model.test.ts checks
 * this against): $0.996 of $1 not reached is `$0.996 / $1.000`, never `$1.00 / $1.00`.
 */
export function formatUsdAgainst(used: number, limit: number, exceeded: boolean): string {
  if (!Number.isFinite(limit)) return `${formatUsd(used)} / no limit`;
  let d = Math.max(usdDecimals(used), usdDecimals(limit));
  for (; d < 12; d++) {
    const u = Number(used.toFixed(d));
    const l = Number(limit.toFixed(d));
    if (exceeded ? u >= l : u < l) break;
  }
  return `$${used.toFixed(d)} / $${limit.toFixed(d)}`;
}

/**
 * The run's spend: against its limit with a percent (rounded down, at most 99 until reached),
 * against `NA` when the limit is unknown, or alone.
 */
export function formatRunCost(costUsd: number | null, budget: RunBudget | null): string {
  if (!budget) return formatUsd(costUsd);
  if (budget.limitUsd === null) return `${formatUsd(budget.costUsd)} (no limit)`;
  if (budget.limitUsd === undefined) return `${formatUsd(budget.costUsd)} / ${formatUsd(undefined)}`;
  const shown = formatUsdAgainst(budget.costUsd, budget.limitUsd, budget.exceeded);
  if (budget.limitUsd <= 0) return shown;
  const p = Math.floor((budget.costUsd / budget.limitUsd) * 100 + 1e-9);
  return `${shown} (${budget.exceeded ? Math.max(100, p) : Math.min(99, p)}%)`;
}

/** `3 replayed · 1 live · 1 healed`; an attempt's own counts say `heal queued` (the write came later). */
export function formatCache(c: CacheCounts): string {
  const heal = c.healed === null
    ? `${c.healQueued} heal queued`
    : c.healQueued > c.healed ? `${c.healed} healed (${c.healQueued} queued)` : `${c.healed} healed`;
  return `${c.hits} replayed · ${c.misses} live · ${heal}`;
}

/** The badge for a step's cache use: replayed, live or healed (queued). */
export function cacheBadge(c: StepCache): { tone: 'replayed' | 'live' | 'healed' | 'pending'; label: string } {
  if (c.healQueued !== undefined) return { tone: 'healed', label: 'Healed' };
  if (c.status === 'hit') return { tone: 'replayed', label: 'Replayed' };
  if (c.status === 'attempt') return { tone: 'pending', label: 'Replaying' };
  return { tone: 'live', label: c.actions > 0 ? 'Partly replayed' : 'Live' };
}

/** One line on a step's cache use, for its detail. */
export function describeCache(c: StepCache): string {
  const n = (k: number): string => `${k} action${k === 1 ? '' : 's'}`;
  const parts = [
    c.status === 'hit' ? `replayed ${n(c.actions)} from the cache`
      : c.status === 'attempt' ? 'replay from the cache started'
        : c.actions > 0 ? `replayed ${n(c.actions)}, then ran live` : 'ran live',
  ];
  if (c.status === 'miss' && c.reason) parts.push(`miss: ${c.reason}`);
  if (c.healQueued !== undefined) parts.push(`new entry of ${n(c.healQueued)} queued to replace the cached one`);
  return parts.join('; ');
}

/** `$0.0123 · 1200 in / 85 out tokens · 2 model calls (m1, m2)`. */
export function describeStepCost(c: StepCost): string {
  const parts = [formatUsd(c.usd)];
  if (c.inputTokens !== null || c.outputTokens !== null) parts.push(`${c.inputTokens ?? 0} in / ${c.outputTokens ?? 0} out tokens`);
  if (c.modelCalls > 0) parts.push(`${c.modelCalls} model call${c.modelCalls === 1 ? '' : 's'}${c.models.length ? ` (${c.models.join(', ')})` : ''}`);
  return parts.join(' · ');
}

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
export function statusTone(status: string): 'success' | 'flaky' | 'failure' | 'error' | 'aborted' | 'not_executed' | 'running' {
  switch (status) {
    case 'running': return 'running';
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
    case 'running': return 'Running';
    default: return 'Error';
  }
}
