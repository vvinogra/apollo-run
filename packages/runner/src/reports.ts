import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { openInside, safeJoin } from '@appolo/security';
import { formatBudgetSummary, formatDuration, formatUsd, type NotStartedTest, type RunBudgetReport } from './budget-report.js';
import type { TestResult } from './run-test.js';

/**
 * Run reports for CI: JUnit XML (`junit.xml`) and a Markdown summary for the GitHub step summary
 * (`summary.md`).
 *
 * What goes in: test ids, file paths and params rows (from the compiled spec), fixed codes (status,
 * reason, budget scope, cause), numbers, artifact paths the runner wrote, and the result's
 * `message` and assertion `diff`, which runTest has already scrubbed. Step text and step messages
 * are never copied. Output is a pure function of the input (no clock, no environment), in the
 * order the tests are given, so it can be snapshotted and shards can be merged before rendering.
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
  /** The test file, relative to the tests dir (CompiledTest.relativePath). The JUnit classname. */
  file?: string;
  /** The params row this case ran with (CompiledTest.params). */
  params?: Readonly<Record<string, string>>;
  /** Paths of the test's artifacts (screenshots, logs, video), as CI should resolve them. */
  artifacts?: readonly string[];
  /** Failed, then passed on a retry. */
  flaky?: boolean;
}

/** A test the run did not start. */
export interface ReportNotStarted extends NotStartedTest {
  file?: string;
  params?: Readonly<Record<string, string>>;
}

export interface ReportRun {
  suiteName: string;
  tests: readonly ReportTest[];
  /** When the run started: a Date, epoch ms or an ISO string. */
  startedAt: Date | number | string;
  durationMs: number;
  notStarted?: readonly ReportNotStarted[];
}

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

/** ` [k=v, k2=v2]`, in the row's key order, or empty. */
function paramsLabel(params: Readonly<Record<string, string>> | undefined): string {
  if (!params) return '';
  const entries = Object.entries(params);
  return entries.length ? ` [${entries.map(([k, v]) => `${k}=${v}`).join(', ')}]` : '';
}

const caseName = (t: { testId: string; params?: Readonly<Record<string, string>> | undefined }): string => t.testId + paramsLabel(t.params);
/** The file path, or the id without its `[row]` suffix. */
const className = (t: { testId: string; file?: string | undefined }): string => t.file ?? t.testId.replace(/\[\d+\]$/, '');

/**
 * Why a `failed` test failed: `assertion` when an assert decided it, else the failing step's own
 * cause (`stuck`, `verifier`, `max-actions`), else `step`.
 */
export function failureType(t: Pick<ReportTest, 'cause' | 'steps'>): string {
  if (t.cause === 'assertion') return 'assertion';
  const failing = t.steps?.findLast((s) => s.status === 'failed');
  return failing?.result?.cause ?? 'step';
}

/** Why an `error` test has no verdict: its reason (`timeout`, `budget`, `setup`, `cancelled`), else `assertion` or `error`. */
export function errorType(t: Pick<ReportTest, 'reason' | 'cause'>): string {
  return t.reason ?? (t.cause === 'assertion' ? 'assertion' : 'error');
}

const reasonText = (t: Pick<ReportTest, 'reason' | 'budgetScope'>): string =>
  t.reason ? `${t.reason}${t.budgetScope ? ` (${t.budgetScope})` : ''}` : '';

const notStartedText = (t: NotStartedTest): string =>
  t.notStarted === 'budget' ? 'not started: the run reached its cost limit' : 'not started: the run was cancelled';

const testCost = (t: ReportTest): number => (t.meteredCostUsd ?? 0) + (t.teardown?.costUsd ?? 0);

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

function testcase(t: ReportTest): string {
  const out = [`    <testcase${attrs({ name: caseName(t), classname: className(t), time: seconds(t.durationMs) })}>`];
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
  if (t.artifacts?.length) {
    // Jenkins (junit-attachments) and GitLab read `[[ATTACHMENT|path]]` lines from system-out.
    const lines = t.artifacts.map((a) => `[[ATTACHMENT|${a.replace(/[\r\n]/g, ' ')}]]`);
    out.push(`      <system-out>${xmlText(lines.join('\n'))}</system-out>`);
  }
  out.push('    </testcase>');
  return out.join('\n');
}

function skippedcase(t: ReportNotStarted): string {
  return [
    `    <testcase${attrs({ name: caseName(t), classname: className(t), time: seconds(0) })}>`,
    `      <skipped${attrs({ message: notStartedText(t) })}/>`,
    '    </testcase>',
  ].join('\n');
}

/**
 * JUnit XML for a run: one `<testsuite>` in a `<testsuites>` root, one `<testcase>` per test or
 * params row (name `<testId> [k=v, ...]`, classname the test file, time in seconds). `failed`
 * becomes `<failure type="assertion|stuck|verifier|max-actions|step">`, `error` becomes
 * `<error type="<reason>">`, a test that did not start becomes `<skipped>`. A flaky test gets a
 * `flaky` property; each artifact gets an `artifact` property and an `[[ATTACHMENT|path]]` line in
 * `<system-out>`. No CDATA: text is escaped, and characters XML 1.0 forbids become U+FFFD.
 */
export function junitXml(run: ReportRun): string {
  const notStarted = run.notStarted ?? [];
  const counts = {
    tests: run.tests.length + notStarted.length,
    failures: run.tests.filter((t) => t.status === 'failed').length,
    errors: run.tests.filter((t) => t.status === 'error').length,
    skipped: notStarted.length,
    time: seconds(run.durationMs),
  };
  const timestamp = isoTimestamp(run.startedAt);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites${attrs({ name: run.suiteName, ...counts })}>`,
    `  <testsuite${attrs({ name: run.suiteName, ...counts, ...(timestamp ? { timestamp } : {}) })}>`,
    ...run.tests.map(testcase),
    ...notStarted.map(skippedcase),
    '  </testsuite>',
    '</testsuites>',
    '',
  ].join('\n');
}

// ---- Markdown summary ----

/** One table cell: one line, no HTML, no table or inline markup. */
function mdCell(s: string): string {
  return s
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\|*_`[\]~]/g, (c) => `\\${c}`);
}

const MAX_MESSAGE = 200;
const shorten = (s: string): string => {
  const cps = Array.from(s);
  return cps.length > MAX_MESSAGE ? `${cps.slice(0, MAX_MESSAGE - 1).join('')}\u2026` : s;
};

/** A fence longer than any backtick run in `body`, so the body cannot close it. */
function fenced(body: string): string {
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((r) => r.length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}text\n${body.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => (c === '\n' ? c : ' '))}\n${fence}`;
}

function statusLabel(t: ReportTest): string {
  if (t.status === 'passed') return t.flaky ? 'flaky' : 'passed';
  return t.status;
}

function reasonCell(t: ReportTest): string {
  const code = t.status === 'failed' ? [failureType(t), reasonText(t)].filter(Boolean).join(', ') : t.status === 'error' ? reasonText(t) || errorType(t) : '';
  if (!code) return '';
  return `${code}: ${shorten(t.message)}`;
}

/**
 * Markdown for `$GITHUB_STEP_SUMMARY`: a heading, a totals line, a table of tests (status, reason,
 * duration, cost; not-started tests as `skipped`), and, when a budget report is given, its
 * formatBudgetSummary lines in a code block. Every cell is one line with `|`, Markdown and HTML
 * escaped.
 */
export function runSummaryMarkdown(run: ReportRun & { budget?: RunBudgetReport }): string {
  const notStarted = run.notStarted ?? [];
  const n = (s: ReportTest['status']): number => run.tests.filter((t) => t.status === s).length;
  const flaky = run.tests.filter((t) => t.status === 'passed' && t.flaky).length;
  const cost = run.tests.reduce((sum, t) => sum + testCost(t), 0);
  const totals = [
    `${n('passed')} passed`,
    ...(flaky ? [`${flaky} flaky`] : []),
    `${n('failed')} failed`,
    `${n('error')} errors`,
    `${notStarted.length} skipped`,
  ].join(', ');
  const lines = [
    `## ${mdCell(run.suiteName)}`,
    '',
    `**${run.tests.length + notStarted.length} tests**: ${totals} in ${formatDuration(run.durationMs)}, ${formatUsd(cost)}`,
    '',
    '| Test | Status | Reason | Duration | Cost |',
    '| --- | --- | --- | ---: | ---: |',
    ...run.tests.map((t) => `| ${mdCell(caseName(t))} | ${statusLabel(t)} | ${mdCell(reasonCell(t))} | ${formatDuration(t.durationMs)} | ${formatUsd(testCost(t))} |`),
    ...notStarted.map((t) => `| ${mdCell(caseName(t))} | skipped | ${mdCell(notStartedText(t))} | - | - |`),
  ];
  if (run.budget) lines.push('', '### Budget', '', fenced(formatBudgetSummary(run.budget)));
  lines.push('');
  return lines.join('\n');
}

// ---- Writing ----

export const JUNIT_FILE = 'junit.xml';
export const SUMMARY_FILE = 'summary.md';

/**
 * Write `data` to `dir/name` atomically: a new temp file in `dir` (opened inside it with
 * O_EXCL|O_NOFOLLOW), fsync'd, then renamed over `name`. Readers see the old file or the new one,
 * never a partial one. A failure removes the temp file and leaves any old file as it was.
 */
async function writeAtomic(dir: string, name: string, data: string): Promise<string> {
  const target = safeJoin(dir, name);
  const tmp = `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  const fh = await openInside(dir, [tmp], fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o644);
  try {
    try {
      await fh.writeFile(data, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(safeJoin(dir, tmp), target);
  } catch (err) {
    await rm(safeJoin(dir, tmp), { force: true });
    throw err;
  }
  return target;
}

/**
 * Write `junit.xml` and `summary.md` into the artifacts dir `dir` (created if missing), each
 * atomically. Returns their paths. A path that leaves `dir` (a symlink planted at `junit.xml`)
 * is a PathEscapeError.
 */
export async function writeReports(
  dir: string,
  run: ReportRun & { budget?: RunBudgetReport },
): Promise<{ junit: string; summary: string }> {
  await mkdir(dir, { recursive: true });
  const junit = await writeAtomic(dir, JUNIT_FILE, junitXml(run));
  const summary = await writeAtomic(dir, SUMMARY_FILE, runSummaryMarkdown(run));
  return { junit, summary };
}
