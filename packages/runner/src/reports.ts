import { randomBytes } from 'node:crypto';
import type { LastFailedTest } from './last-failed.js';
import { constants as fsConstants } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { openInside, safeJoin } from '@apollo-run/security';
import { formatBudgetSummary, formatDuration, formatUsd, type NotStartedTest, type RunBudgetReport } from './budget-report.js';
import { outcomeFor, type ExitCode, type RunProblem } from './exit-codes.js';
import type { TestResult } from './run-test.js';
import { formatTimings, mergeTimings, type PhaseTimings } from './timings.js';
import { SUMMARY_SCHEMA_VERSION, type RunSummaryJson, type RunSummaryJsonCache, type RunSummaryJsonTest } from './summary-schema.js';

/**
 * Run reports for CI: JUnit XML (`junit.xml`), a Markdown summary for the GitHub step summary
 * (`summary.md`) and a machine-readable run summary (`summary.json`, whose shape and published JSON
 * Schema are in summary-schema.ts).
 *
 * What goes in: test ids, file paths and params rows (from the compiled spec), fixed codes (status,
 * reason, budget scope, cause), numbers, artifact paths the runner wrote, the result's `message`,
 * assertion `diff` and `flakyFailures`, which runTest has already scrubbed, and the `reason` of a
 * test skipped for the run's platform, which runSuite has scrubbed. Step text
 * and step messages are not read from `steps`: they reach a report only through the scrubbed
 * result message. Output is a pure function of the input (no clock, no environment), so it can be
 * snapshotted and shards can be merged before rendering. JUnit XML and JSON keep the order the
 * tests are given; the Markdown table lists failures and errors first.
 */

/** One executed test (or params row), as the report writers need it. A TestResult fits. */
export interface ReportTest extends Pick<TestResult, 'testId' | 'status' | 'message' | 'durationMs'> {
  reason?: TestResult['reason'];
  budgetScope?: TestResult['budgetScope'];
  cause?: TestResult['cause'];
  diff?: TestResult['diff'];
  /** Used to name the failing step's cause (`stuck`, `verifier`, `max-actions`); only `status` and `result.cause` are read. */
  steps?: readonly { status: string; result?: { cause?: string } }[];
  meteredCostUsd?: number;
  teardown?: { costUsd: number };
  /** Spend of the test's other attempts when it was retried (teardown included). Counted in the test's cost. */
  retriedCostUsd?: number;
  /** Time of the test's other attempts when it was retried. Counted in the test's time. */
  retriedDurationMs?: number;
  /** The test file, relative to the tests dir (CompiledTest.relativePath). The JUnit classname. */
  file?: string;
  /** The params row this case ran with (CompiledTest.params). */
  params?: Readonly<Record<string, string>>;
  /** Paths of the test's artifacts (screenshots, logs, video), as CI should resolve them. */
  artifacts?: readonly string[];
  /** Failed, then passed on a retry. */
  flaky?: boolean;
  /** Where the test's time went per action phase (TestResult.timings). */
  timings?: PhaseTimings;
  /** Messages of earlier failed attempts (scrubbed), oldest first. JUnit gets one Surefire `<flakyFailure>` (or `<rerunFailure>`) each. */
  flakyFailures?: readonly string[];
  /** How many attempts ran, when the test was retried (TestResult.attempts). */
  attempts?: number;
  /** Replay-cache counts (TestResult.cache); for a retried test, summed over every attempt. */
  cache?: TestResult['cache'];
}

/** A test the run did not start. */
export interface ReportNotStarted extends NotStartedTest {
  file?: string;
  params?: Readonly<Record<string, string>>;
}

/**
 * A test the run skipped before it began: its `platforms:` (or a device role's `platform`) exclude
 * the run's platform (planRun's `skipped`). Reported as skipped with its reason, it never changes
 * the exit code.
 */
export interface ReportSkipped {
  testId: string;
  /** Why, as planRun says it (`test runs on ios only; the device is android`), scrubbed. */
  reason: string;
  file?: string;
  params?: Readonly<Record<string, string>>;
  /** Skipped because no usable device of its platform was connected, not for the run's platform. */
  noDevice?: boolean;
}

/** summary.json's `type` for a test skipped for the run's platform (ReportSkipped). */
export const PLATFORM_SKIP_TYPE = 'platform';

/**
 * A test without a result yet, in the summary a run writes while it goes (`state: running`):
 * listed as skipped with type `not-finished`. A finished run has none.
 */
export interface ReportNotFinished {
  testId: string;
  /** A worker had taken it (it was waiting for a device or running) when the summary was written. */
  running: boolean;
  file?: string;
  params?: Readonly<Record<string, string>>;
}

/** summary.json's `type` for a test that had no result yet when the file was written (ReportNotFinished). */
export const NOT_FINISHED_TYPE = 'not-finished';

/** The suite a run took with `--suite`, as its file describes itself. */
export interface ReportSuite {
  name: string;
  description?: string;
}

/** A flow the run's tests call: the `flow:` value, and what its file calls itself. */
export interface ReportFlow {
  flow: string;
  name?: string;
  description?: string;
}

export interface ReportRun {
  suiteName: string;
  /** The run's `--suite`, if it had one; `suiteName` stays the run's name. */
  suite?: ReportSuite;
  /** The flows the run's tests call, once each. */
  flows?: readonly ReportFlow[];
  tests: readonly ReportTest[];
  /** When the run started: a Date, epoch ms or an ISO string. */
  startedAt: Date | number | string;
  durationMs: number;
  notStarted?: readonly ReportNotStarted[];
  /** Tests skipped for the run's platform; listed after the tests that did not start. */
  skipped?: readonly ReportSkipped[];
  /** `--last-failed`: what the previous run left failed and this run did not rerun (summary.json's `notRerun`). */
  notRerun?: readonly LastFailedTest[];
  /**
   * `running`: the run is still going, and this is what is known so far (summary.json's `state`;
   * `exitCode` is then left out). Default `done`.
   */
  state?: 'running' | 'done';
  /** While `state` is `running`: the tests without a result yet; listed after the tests that did not start. */
  notFinished?: readonly ReportNotFinished[];
  /**
   * The tests dir relative to the repo root (POSIX, e.g. `e2e/tests`). Prefixed to each test's
   * `file` in the JUnit `file` attribute and in `summary.json`, so CI can link the file.
   */
  filePathPrefix?: string;
  /**
   * The run's problems (RunSuiteResult.problems, scrubbed), warnings included: summary.json lists
   * them, and JUnit puts each in a `<system-err>` line of its test (or of the suite).
   */
  problems?: readonly RunProblem[];
  /** The run's exit code as far as known when the reports are written (exit-codes.ts); summary.json gives it and its outcome. */
  exitCode?: ExitCode;
}

export interface ReportOptions {
  /** Most rows in the Markdown table (default 200). Failures and errors come first; the rest are counted. */
  maxRows?: number;
}

export const DEFAULT_MAX_ROWS = 200;

// ---- Shared helpers ----

/** Code points XML 1.0 does not allow (C0 controls other than tab/LF/CR, lone surrogates, U+FFFE/U+FFFF). */
const XML_INVALID = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu;
const xmlClean = (s: string): string => s.replace(XML_INVALID, '\uFFFD');

function xmlText(s: string): string {
  return xmlClean(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Attribute values: also quotes, and tab/LF/CR as character references so parsers do not normalise them to spaces. */
function xmlAttr(s: string): string {
  return xmlText(s).replace(/"/g, '&quot;').replace(/'/g, '&apos;').replace(/\t/g, '&#9;').replace(/\n/g, '&#10;').replace(/\r/g, '&#13;');
}

const attrs = (a: Record<string, string | number>): string =>
  Object.entries(a).map(([k, v]) => ` ${k}="${xmlAttr(String(v))}"`).join('');

const seconds = (ms: number): string => (Number.isFinite(ms) && ms > 0 ? ms / 1000 : 0).toFixed(3);

function isoTimestamp(at: Date | number | string): string {
  const d = at instanceof Date ? at : new Date(at);
  // JUnit's timestamp is xs:dateTime without a zone; it is UTC here.
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().replace(/\.\d{3}Z$/, '');
}

/** At most `max` code points; a cut string ends in `…`. */
function truncate(s: string, max: number): string {
  const cps = Array.from(s);
  return cps.length > max ? `${cps.slice(0, max - 1).join('')}\u2026` : s;
}

export const MAX_PARAM_VALUE = 40;
export const MAX_PARAMS_LABEL = 120;

/** ` [k=v, k2=v2]`, in the row's key order, or empty. Each value is cut at 40 code points, the list at 120. */
function paramsLabel(params: Readonly<Record<string, string>> | undefined): string {
  if (!params) return '';
  const entries = Object.entries(params);
  if (!entries.length) return '';
  return ` [${truncate(entries.map(([k, v]) => `${k}=${truncate(v, MAX_PARAM_VALUE)}`).join(', '), MAX_PARAMS_LABEL)}]`;
}

type Named = { testId: string; params?: Readonly<Record<string, string>> | undefined; file?: string | undefined };

const caseName = (t: Named): string => t.testId + paramsLabel(t.params);
/** The id without its `[row]` suffix (ids carry no `.yaml`), with `/` as `.`: `auth/login[0]` is `auth.login`. */
const className = (t: Named): string => t.testId.replace(/\[\d+\]$/, '').replace(/\.ya?ml$/i, '').replace(/\//g, '.');
/** The test file, repo-relative when the run gives `filePathPrefix`. */
function filePath(t: Named, prefix: string | undefined): string | undefined {
  if (t.file === undefined) return undefined;
  return prefix ? path.posix.join(prefix.replace(/\\/g, '/'), t.file) : t.file;
}
const caseAttrs = (t: Named, prefix: string | undefined, ms: number): Record<string, string> => {
  const file = filePath(t, prefix);
  return { name: caseName(t), classname: className(t), ...(file !== undefined ? { file } : {}), time: seconds(ms) };
};

/**
 * Why a `failed` test failed: `assertion` when an assert decided it, else the failing step's own
 * cause (`stuck`, `verifier`, `max-actions`), else `step`.
 */
export function failureType(t: Pick<ReportTest, 'cause' | 'steps'>): string {
  if (t.cause === 'assertion') return 'assertion';
  const failing = t.steps?.findLast((s) => s.status === 'failed');
  return failing?.result?.cause ?? 'step';
}

/** Why an `error` test has no verdict: its reason (`timeout`, `budget`, `setup`, `cancelled`, `infra`), else `assertion` or `error`. */
export function errorType(t: Pick<ReportTest, 'reason' | 'cause'>): string {
  return t.reason ?? (t.cause === 'assertion' ? 'assertion' : 'error');
}

const reasonText = (t: Pick<ReportTest, 'reason' | 'budgetScope'>): string =>
  t.reason ? `${t.reason}${t.budgetScope ? ` (${t.budgetScope})` : ''}` : '';

const NOT_STARTED_TEXT: Record<NotStartedTest['notStarted'], string> = {
  budget: 'not started: the run reached its cost limit',
  cancelled: 'not started: the run was cancelled',
  aborted: 'not started: the runner stopped on an earlier error',
};
/** Why a test did not start, as the reports say it. */
export const notStartedText = (t: Pick<NotStartedTest, 'notStarted'>): string => NOT_STARTED_TEXT[t.notStarted];
/** What the reports say of a test without a result yet. */
export const notFinishedText = (t: Pick<ReportNotFinished, 'running'>): string =>
  `not finished: it ${t.running ? 'was running' : 'had not started'} when this summary was written`;

/** Every attempt's spend: the last one's (teardown included) plus the earlier ones'. */
export const testCost = (t: ReportTest): number => (t.meteredCostUsd ?? 0) + (t.teardown?.costUsd ?? 0) + (t.retriedCostUsd ?? 0);
/** Every attempt's time. */
export const testDuration = (t: ReportTest): number => t.durationMs + (t.retriedDurationMs ?? 0);

// ---- JUnit XML ----

function detailBody(t: ReportTest): string {
  const lines = [t.message];
  const reason = reasonText(t);
  if (reason) lines.push(`reason: ${reason}`);
  if (t.diff) {
    if (t.diff.selector !== undefined) lines.push(`selector: ${t.diff.selector}`);
    lines.push(`expected: ${t.diff.expected}`, `actual: ${t.diff.actual}`);
  }
  return lines.join('\n');
}

/** One `<system-err>` line per problem: `warning (device): ...` or `problem (sink): ...`. */
const problemLine = (p: RunProblem): string => `${p.warning ? 'warning' : 'problem'} (${p.kind}): ${p.message}`;

function systemErr(problems: readonly RunProblem[] | undefined, indent: string): string[] {
  return problems?.length ? [`${indent}<system-err>${xmlText(problems.map(problemLine).join('\n'))}</system-err>`] : [];
}

/** The run's problems by test id; `undefined` holds those of no test (or of an id with no case). */
function problemsByTest(run: ReportRun): Map<string | undefined, RunProblem[]> {
  const ids = new Set([...run.tests, ...(run.notStarted ?? []), ...(run.notFinished ?? []), ...(run.skipped ?? [])].map((t) => t.testId));
  const by = new Map<string | undefined, RunProblem[]>();
  for (const p of run.problems ?? []) {
    const key = p.testId !== undefined && ids.has(p.testId) ? p.testId : undefined;
    by.set(key, [...(by.get(key) ?? []), p]);
  }
  return by;
}

function testcase(t: ReportTest, prefix: string | undefined, problems?: readonly RunProblem[]): string {
  const out = [`    <testcase${attrs(caseAttrs(t, prefix, testDuration(t)))}>`];
  const props: [string, string][] = [];
  if (t.flaky) props.push(['flaky', 'true']);
  for (const a of t.artifacts ?? []) props.push(['artifact', a]);
  if (props.length) {
    out.push('      <properties>');
    for (const [name, value] of props) out.push(`        <property${attrs({ name, value })}/>`);
    out.push('      </properties>');
  }
  if (t.status === 'failed') {
    out.push(`      <failure${attrs({ message: t.message, type: failureType(t) })}>${xmlText(detailBody(t))}</failure>`);
  } else if (t.status === 'error') {
    out.push(`      <error${attrs({ message: t.message, type: errorType(t) })}>${xmlText(detailBody(t))}</error>`);
  }
  // Surefire: earlier failed attempts of a test that passed on a rerun are `flakyFailure`; of one
  // that still failed, `rerunFailure`.
  const rerun = t.status === 'passed' ? 'flakyFailure' : 'rerunFailure';
  for (const m of t.flakyFailures ?? []) out.push(`      <${rerun}${attrs({ message: m, type: 'flaky' })}>${xmlText(m)}</${rerun}>`);
  if (t.artifacts?.length) {
    // Jenkins (junit-attachments) and GitLab read `[[ATTACHMENT|path]]` lines from system-out.
    const lines = t.artifacts.map((a) => `[[ATTACHMENT|${a.replace(/[\r\n]/g, ' ')}]]`);
    out.push(`      <system-out>${xmlText(lines.join('\n'))}</system-out>`);
  }
  out.push(...systemErr(problems, '      '));
  out.push('    </testcase>');
  return out.join('\n');
}

/** A test that did not run: one that did not start, or one skipped for the run's platform (`message` is why). */
function skippedcase(t: Named, message: string, prefix: string | undefined, problems?: readonly RunProblem[]): string {
  return [
    `    <testcase${attrs(caseAttrs(t, prefix, 0))}>`,
    `      <skipped${attrs({ message })}/>`,
    ...systemErr(problems, '      '),
    '    </testcase>',
  ].join('\n');
}

/**
 * JUnit XML for a run: one `<testsuite>` in a `<testsuites>` root, one `<testcase>` per test or
 * params row (name `<testId> [k=v, ...]`, classname the id with `/` as `.`, `file` the test file
 * (under `filePathPrefix` when given), time in seconds). `failed` becomes
 * `<failure type="assertion|stuck|verifier|max-actions|step">`, `error` becomes
 * `<error type="<reason>">`, a test that did not start becomes `<skipped>`, and so does one skipped
 * for the run's platform (its reason is the message; listed last). A flaky test gets a
 * `flaky` property and a Surefire `<flakyFailure>` per earlier attempt in `flakyFailures`; each
 * artifact gets an `artifact` property and an `[[ATTACHMENT|path]]` line in `<system-out>`. Each
 * run problem (warnings included, such as a device quarantined after its reset failed) is a line
 * `warning (<kind>): ...` or `problem (<kind>): ...` in the `<system-err>` of its test's case, or of
 * the suite when it has no test. No CDATA: text is escaped, and characters XML 1.0 forbids become
 * U+FFFD. runSuite writes it only when a run ends; given a run still going (`notFinished`), the
 * tests without a result are `<skipped>` too.
 */
export function junitXml(run: ReportRun): string {
  const notStarted = run.notStarted ?? [];
  const notFinished = run.notFinished ?? [];
  const skipped = run.skipped ?? [];
  const counts = {
    tests: run.tests.length + notStarted.length + notFinished.length + skipped.length,
    failures: run.tests.filter((t) => t.status === 'failed').length,
    errors: run.tests.filter((t) => t.status === 'error').length,
    skipped: notStarted.length + notFinished.length + skipped.length,
    time: seconds(run.durationMs),
  };
  const timestamp = isoTimestamp(run.startedAt);
  const problems = problemsByTest(run);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites${attrs({ name: run.suiteName, ...counts })}>`,
    `  <testsuite${attrs({ name: run.suiteName, ...counts, ...(timestamp ? { timestamp } : {}) })}>`,
    ...suiteProperties(run),
    ...run.tests.map((t) => testcase(t, run.filePathPrefix, problems.get(t.testId))),
    ...notStarted.map((t) => skippedcase(t, notStartedText(t), run.filePathPrefix, problems.get(t.testId))),
    ...notFinished.map((t) => skippedcase(t, notFinishedText(t), run.filePathPrefix, problems.get(t.testId))),
    ...skipped.map((t) => skippedcase(t, t.reason, run.filePathPrefix, problems.get(t.testId))),
    ...systemErr(problems.get(undefined), '    '),
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}

/** The testsuite's properties: what the suite and the flows call themselves. */
function suiteProperties(run: ReportRun): string[] {
  const named: [string, string | undefined][] = [
    ['suite.name', run.suite?.name],
    ['suite.description', run.suite?.description?.trim()],
    ...(run.flows ?? []).flatMap((f): [string, string | undefined][] => [
      [`flow.${f.flow}.name`, f.name],
      [`flow.${f.flow}.description`, f.description?.trim()],
    ]),
  ];
  const lines = named.flatMap(([name, value]) => (value ? [`      <property${attrs({ name, value })}/>`] : []));
  return lines.length ? ['    <properties>', ...lines, '    </properties>'] : [];
}

// ---- Markdown summary ----

/**
 * One table cell: one line, no HTML, no table or inline markup, no math, and nothing GitHub turns
 * into a mention, issue reference or autolink (`@`, `#`, `://`, `www.` are character references).
 */
function mdCell(s: string): string {
  return s
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\|*_`[\]~$]/g, (c) => `\\${c}`)
    // One pass: the references themselves contain `#`.
    .replace(/[@#]/g, (c) => (c === '@' ? '&#64;' : '&#35;'))
    .replace(/:\/\//g, '&#58;//')
    .replace(/(www)\./gi, '$1&#46;');
}

const MAX_MESSAGE = 200;
const MAX_TEST_CELL = 160;
const MAX_FLOW_LINES = 50;
const MAX_WARNING_LINES = 50;
const shorten = (s: string): string => truncate(s, MAX_MESSAGE);

/** A duration cell; a missing or broken number is `—`, never `no limit`. */
const durationCell = (ms: number): string => (Number.isFinite(ms) ? formatDuration(ms) : '\u2014');

/** A fence longer than any backtick run in `body`, so the body cannot close it. */
function fenced(body: string): string {
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((r) => r.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${body.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => (c === '\n' ? c : ' '))}\n${fence}`;
}

/** A test's status as the reports name it: `flaky` for a pass that needed a retry. */
export function statusLabel(t: Pick<ReportTest, 'status' | 'flaky'>): 'passed' | 'flaky' | 'failed' | 'error' {
  if (t.status === 'passed') return t.flaky ? 'flaky' : 'passed';
  return t.status;
}

function reasonCell(t: ReportTest): string {
  const code = t.status === 'failed' ? [failureType(t), reasonText(t)].filter(Boolean).join(', ') : t.status === 'error' ? reasonText(t) || errorType(t) : '';
  if (!code) return '';
  return `${code}: ${shorten(t.message)}`;
}

/** Table order: failed and errors, then not started, flaky, passed, skipped for the platform; input order within each. */
function rowRank(status: string): number {
  return status === 'failed' || status === 'error' ? 0 : status === 'skipped' ? 1 : status === 'flaky' ? 2 : 3;
}
const PLATFORM_SKIP_RANK = 4;

/** `name: description` of a suite or a flow as one Markdown line, escaped and cut. */
const titled = (...parts: (string | undefined)[]): string =>
  parts.flatMap((part) => (part?.trim() ? [mdCell(truncate(part.trim(), MAX_MESSAGE))] : [])).join(': ');

/** The flows that say what they are, one line each. */
function flowLines(flows: readonly ReportFlow[]): string[] {
  const described = flows.filter((f) => f.name || f.description);
  const lines = described.slice(0, MAX_FLOW_LINES).map((f) => `- ${titled(f.flow, f.name, f.description)}`);
  const hidden = described.length - lines.length;
  return hidden ? [...lines, `- ${hidden} more not shown`] : lines;
}

/**
 * The run's warnings, one line each, as summary.json and junit.xml list them. Over the limit, each
 * message is listed once before any is listed again: a warning many tests share crowds no other out.
 */
function warningLines(problems: readonly RunProblem[]): string[] {
  const warnings = problems.filter((p) => p.warning);
  let ordered = warnings;
  if (warnings.length > MAX_WARNING_LINES) {
    const messages = new Set<string>();
    const first: RunProblem[] = [];
    const again: RunProblem[] = [];
    for (const p of warnings) {
      (messages.has(p.message) ? again : first).push(p);
      messages.add(p.message);
    }
    ordered = [...first, ...again];
  }
  const lines = ordered.slice(0, MAX_WARNING_LINES).map((p) => `- ${p.testId === undefined ? '' : `${mdCell(truncate(p.testId, MAX_TEST_CELL))}: `}${mdCell(shorten(p.message))}`);
  const hidden = warnings.length - lines.length;
  return hidden ? [...lines, `- ${hidden} more not shown`] : lines;
}

/**
 * Markdown for `$GITHUB_STEP_SUMMARY`: a heading, a totals line, a table of tests (status, reason,
 * duration, cost; not-started tests and tests skipped for the platform as `skipped`, the latter
 * with reason `platform: <why>` and counted apart in the totals), the run's warnings, and, when a
 * budget report is given, its formatBudgetSummary lines in a code block. Every cell is one line with `|`, Markdown and HTML
 * escaped, and cut to a fixed length. The table lists failures and errors first and has at most
 * `maxRows` rows (default 200); a line counts the rest, so 5,000 tests stay well under GitHub's
 * 1 MiB step summary limit.
 */
export function runSummaryMarkdown(run: ReportRun & { budget?: RunBudgetReport }, options: ReportOptions = {}): string {
  const maxRows = Math.max(0, Math.floor(options.maxRows ?? DEFAULT_MAX_ROWS));
  const notStarted = run.notStarted ?? [];
  const notFinished = run.notFinished ?? [];
  const skipped = run.skipped ?? [];
  const n = (s: ReportTest['status']): number => run.tests.filter((t) => t.status === s).length;
  const flaky = run.tests.filter((t) => t.status === 'passed' && t.flaky).length;
  const cost = run.tests.reduce((sum, t) => sum + testCost(t), 0);
  const totals = [
    `${n('passed')} passed`,
    ...(flaky ? [`${flaky} flaky`] : []),
    `${n('failed')} failed`,
    `${n('error')} errors`,
    // A platform skip: the run's platform, or one with no usable device (a run with no platform).
    `${notStarted.length + notFinished.length + skipped.length} skipped${skipped.length ? ` (${skipped.length} for their platform)` : ''}`,
  ].join(', ');
  const rows = [
    ...run.tests.map((t) => ({ status: statusLabel(t), rank: rowRank(statusLabel(t)), render: () => `| ${mdCell(truncate(caseName(t), MAX_TEST_CELL))} | ${statusLabel(t)} | ${mdCell(reasonCell(t))} | ${durationCell(testDuration(t))} | ${formatUsd(testCost(t))} |` })),
    ...notStarted.map((t) => ({ status: 'skipped', rank: rowRank('skipped'), render: () => `| ${mdCell(truncate(caseName(t), MAX_TEST_CELL))} | skipped | ${mdCell(notStartedText(t))} | - | - |` })),
    ...notFinished.map((t) => ({ status: 'skipped', rank: rowRank('skipped'), render: () => `| ${mdCell(truncate(caseName(t), MAX_TEST_CELL))} | skipped | ${mdCell(notFinishedText(t))} | - | - |` })),
    ...skipped.map((t) => ({ status: 'skipped', rank: PLATFORM_SKIP_RANK, render: () => `| ${mdCell(truncate(caseName(t), MAX_TEST_CELL))} | skipped | ${mdCell(`${PLATFORM_SKIP_TYPE}: ${shorten(t.reason)}`)} | - | - |` })),
  ].map((r, i) => ({ ...r, i })).sort((a, b) => a.rank - b.rank || a.i - b.i);
  const shown = rows.slice(0, maxRows);
  const hidden = rows.slice(maxRows);
  const lines = [
    `## ${mdCell(truncate(run.suiteName, MAX_MESSAGE))}`,
    '',
    ...(run.suite ? [`Suite ${titled(run.suite.name, run.suite.description)}`, ''] : []),
    `**${run.tests.length + notStarted.length + notFinished.length + skipped.length} tests**: ${totals} in ${durationCell(run.durationMs)}, ${formatUsd(cost)}`,
    '',
    '| Test | Status | Reason | Duration | Cost |',
    '| --- | --- | --- | ---: | ---: |',
    ...shown.map((r) => r.render()),
  ];
  if (hidden.length) {
    const byStatus = new Map<string, number>();
    for (const r of hidden) byStatus.set(r.status, (byStatus.get(r.status) ?? 0) + 1);
    const only = byStatus.size === 1 ? [...byStatus.keys()][0] : undefined;
    lines.push('', only
      ? `${hidden.length} ${only} tests not shown.`
      : `${hidden.length} tests not shown: ${[...byStatus].map(([s, k]) => `${k} ${s}`).join(', ')}.`);
  }
  const flows = flowLines(run.flows ?? []);
  if (flows.length) lines.push('', '### Flows', '', ...flows);
  const warnings = warningLines(run.problems ?? []);
  if (warnings.length) lines.push('', '### Warnings', '', ...warnings);
  if (run.budget) lines.push('', '### Budget', '', fenced(formatBudgetSummary(run.budget)));
  const timings = mergeTimings(run.tests.map((t) => t.timings));
  if (timings) lines.push('', '### Time per action phase', '', fenced(formatTimings(timings).join('\n')));
  lines.push('');
  return lines.join('\n');
}

// ---- JSON summary ----

// The summary's shape is one zod model (summary-schema.ts): these types, the published JSON Schema
// and its descriptions all come from it.
export type { RunSummaryJson, RunSummaryJsonCache, RunSummaryJsonProblem, RunSummaryJsonTest } from './summary-schema.js';

const finite = (n: number): number | null => (Number.isFinite(n) ? n : null);

const cacheCounts = (c: NonNullable<ReportTest['cache']>): RunSummaryJsonCache =>
  ({ hits: c.hits, misses: c.misses, healQueued: c.healQueued, healed: c.healed ?? 0 });

/** The tests' cache counts summed, or null when none read the cache. */
function cacheTotals(tests: readonly ReportTest[]): RunSummaryJsonCache | null {
  const read = tests.flatMap((t) => (t.cache ? [cacheCounts(t.cache)] : []));
  if (!read.length) return null;
  const sum = (k: keyof RunSummaryJsonCache): number => read.reduce((n, c) => n + c[k], 0);
  return { hits: sum('hits'), misses: sum('misses'), healQueued: sum('healQueued'), healed: sum('healed') };
}

/**
 * The run summary as plain data: tests in input order, then the tests that did not start, then
 * (for a run still going) those without a result yet, then those skipped for the platform.
 */
export function runSummaryJson(run: ReportRun & { budget?: RunBudgetReport }): RunSummaryJson {
  const notStarted = run.notStarted ?? [];
  const notFinished = run.notFinished ?? [];
  const skipped = run.skipped ?? [];
  const running = run.state === 'running';
  const n = (s: ReportTest['status']): number => run.tests.filter((t) => t.status === s).length;
  const started = isoTimestamp(run.startedAt);
  const params = (p: Readonly<Record<string, string>> | undefined): Record<string, string> | null =>
    p ? Object.fromEntries(Object.entries(p).map(([k, v]) => [k, String(v)])) : null;
  const tests: RunSummaryJsonTest[] = [
    ...run.tests.map((t): RunSummaryJsonTest => ({
      id: t.testId,
      name: caseName(t),
      file: filePath(t, run.filePathPrefix) ?? null,
      params: params(t.params),
      status: statusLabel(t),
      type: t.status === 'failed' ? failureType(t) : t.status === 'error' ? errorType(t) : null,
      reason: t.reason ?? null,
      budgetScope: t.budgetScope ?? null,
      message: t.message,
      durationMs: finite(testDuration(t)),
      costUsd: finite(testCost(t)),
      retriedCostUsd: finite(t.retriedCostUsd ?? 0),
      attempts: t.attempts ?? 1,
      cache: t.cache ? cacheCounts(t.cache) : null,
      artifacts: [...(t.artifacts ?? [])],
      flakyFailures: [...(t.flakyFailures ?? [])],
    })),
    ...notStarted.map((t): RunSummaryJsonTest => ({
      id: t.testId,
      name: caseName(t),
      file: filePath(t, run.filePathPrefix) ?? null,
      params: params(t.params),
      status: 'skipped',
      type: t.notStarted,
      reason: null,
      budgetScope: null,
      message: notStartedText(t),
      durationMs: null,
      costUsd: null,
      retriedCostUsd: null,
      attempts: null,
      cache: null,
      artifacts: [],
      flakyFailures: [],
    })),
    ...notFinished.map((t): RunSummaryJsonTest => ({
      id: t.testId,
      name: caseName(t),
      file: filePath(t, run.filePathPrefix) ?? null,
      params: params(t.params),
      status: 'skipped',
      type: NOT_FINISHED_TYPE,
      reason: null,
      budgetScope: null,
      message: notFinishedText(t),
      durationMs: null,
      costUsd: null,
      retriedCostUsd: null,
      attempts: null,
      cache: null,
      artifacts: [],
      flakyFailures: [],
    })),
    ...skipped.map((t): RunSummaryJsonTest => ({
      id: t.testId,
      name: caseName(t),
      file: filePath(t, run.filePathPrefix) ?? null,
      params: params(t.params),
      status: 'skipped',
      type: PLATFORM_SKIP_TYPE,
      reason: null,
      budgetScope: null,
      message: t.reason,
      durationMs: null,
      costUsd: null,
      retriedCostUsd: null,
      attempts: null,
      cache: null,
      artifacts: [],
      flakyFailures: [],
      ...(t.noDevice ? { noDevice: true } : {}),
    })),
  ];
  return {
    schemaVersion: SUMMARY_SCHEMA_VERSION,
    state: running ? 'running' : 'done',
    // A run still going has no outcome yet, whatever the caller thinks it will be.
    outcome: run.exitCode !== undefined && !running ? outcomeFor(run.exitCode) : null,
    exitCode: running ? null : run.exitCode ?? null,
    suiteName: run.suiteName,
    ...(run.suite ? { suite: { name: run.suite.name, description: run.suite.description ?? null } } : {}),
    ...(run.flows?.length ? { flows: run.flows.map((f) => ({ flow: f.flow, name: f.name ?? null, description: f.description ?? null })) } : {}),
    startedAt: started ? `${started}Z` : null,
    durationMs: finite(run.durationMs),
    totals: {
      tests: run.tests.length + notStarted.length + notFinished.length + skipped.length,
      passed: n('passed'),
      flaky: run.tests.filter((t) => t.status === 'passed' && t.flaky).length,
      failed: n('failed'),
      errors: n('error'),
      skipped: notStarted.length + notFinished.length + skipped.length,
      platformSkipped: skipped.length,
      notFinished: notFinished.length,
    },
    costUsd: finite(run.tests.reduce((sum, t) => sum + testCost(t), 0)) ?? 0,
    cache: cacheTotals(run.tests),
    timings: mergeTimings(run.tests.map((t) => t.timings)) ?? null,
    tests,
    ...(run.notRerun?.length ? {
      notRerun: run.notRerun.map((t) => ({
        id: t.id, file: t.file, params: t.params ? { ...t.params } : null, status: t.status, type: t.type,
        ...(t.noDevice ? { noDevice: true } : {}),
      })),
    } : {}),
    problems: (run.problems ?? []).map((p) => ({ kind: p.kind, testId: p.testId ?? null, message: p.message, warning: p.warning ?? false })),
    ...(run.budget ? {
      budget: {
        costUsd: run.budget.cost.used,
        limitUsd: finite(run.budget.cost.limit),
        exceeded: run.budget.cost.exceeded,
        actionsUsed: run.budget.actionsUsed,
      },
    } : {}),
  };
}

// ---- Writing ----

export const JUNIT_FILE = 'junit.xml';
export const SUMMARY_FILE = 'summary.md';
export const SUMMARY_JSON_FILE = 'summary.json';

const IGNORED_DIR_SYNC = new Set(['EINVAL', 'EISDIR', 'EPERM', 'EBADF', 'ENOTSUP']);

/** fsync a directory so a rename in it survives a crash. Platforms that cannot (Windows, some FS) are ignored. */
async function syncDir(dir: string): Promise<void> {
  let fh;
  try {
    fh = await open(dir, fsConstants.O_RDONLY);
    await fh.sync();
  } catch (err) {
    if (!IGNORED_DIR_SYNC.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
  } finally {
    await fh?.close();
  }
}

/**
 * Write `data` to `dir/name` atomically: a new temp file in `dir` (opened inside it with
 * O_EXCL|O_NOFOLLOW), fsync'd, then renamed over `name`, then the dir fsync'd. Readers see the old
 * file or the new one, never a partial one. A failure removes the temp file and leaves any old
 * file as it was. rename replaces a symlink at `name` without following it, so whatever it pointed
 * to (inside `dir` or not) is never written. Returns `dir/name` as the caller gave `dir`.
 */
async function writeAtomic(dir: string, name: string, data: string): Promise<string> {
  const realDir = safeJoin(dir, '.');
  const target = path.join(realDir, name);
  const tmp = `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fh = await openInside(dir, [tmp], fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o644);
  try {
    try {
      await fh.writeFile(data, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(path.join(realDir, tmp), target);
  } catch (err) {
    await rm(path.join(realDir, tmp), { force: true });
    throw err;
  }
  await syncDir(realDir);
  return path.join(dir, name);
}

/** `summary.json`'s text for `run`: two-space indentation and a final newline. */
const summaryJsonText = (run: ReportRun & { budget?: RunBudgetReport }): string => `${JSON.stringify(runSummaryJson(run), null, 2)}\n`;

/**
 * A run got past configuration: make its artifacts dir `dir` the new run's. The dir is created if
 * missing, the previous run's `junit.xml` and `summary.md` are removed (neither can say that a run
 * is still going, so there is none until it ends) and then `summary.json` is replaced atomically
 * with `run`'s (`state: running`). In that order, so `summary.json` never describes this run while
 * the other two still describe the previous one. Returns `summary.json`'s path.
 */
export async function startReports(dir: string, run: ReportRun & { budget?: RunBudgetReport }): Promise<string> {
  await mkdir(dir, { recursive: true });
  const realDir = safeJoin(dir, '.');
  // Not recursive: a directory at one of these names is left for the final write to report.
  for (const name of [JUNIT_FILE, SUMMARY_FILE]) await rm(path.join(realDir, name), { force: true });
  return writeAtomic(dir, SUMMARY_JSON_FILE, summaryJsonText(run));
}

/**
 * Replace `summary.json` in `dir` with `run`'s, atomically: what runSuite does after each test
 * while a run goes. Returns its path.
 */
export function writeSummaryJson(dir: string, run: ReportRun & { budget?: RunBudgetReport }): Promise<string> {
  return writeAtomic(dir, SUMMARY_JSON_FILE, summaryJsonText(run));
}

/**
 * Write `junit.xml`, `summary.md` and `summary.json` into the artifacts dir `dir` (created if
 * missing), each atomically. Returns their paths (under `dir` as given). A symlink at one of those
 * names is replaced, not followed. runSuite does not call it for a run whose configuration failed:
 * such a run writes nothing.
 */
export async function writeReports(
  dir: string,
  run: ReportRun & { budget?: RunBudgetReport },
  options: ReportOptions = {},
): Promise<{ junit: string; summary: string; json: string }> {
  await mkdir(dir, { recursive: true });
  const junit = await writeAtomic(dir, JUNIT_FILE, junitXml(run));
  const summary = await writeAtomic(dir, SUMMARY_FILE, runSummaryMarkdown(run, options));
  const json = await writeAtomic(dir, SUMMARY_JSON_FILE, summaryJsonText(run));
  return { junit, summary, json };
}
