// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by appolo-run.
// Source: packages/report-web/src/ui/pages/RunIndexView.tsx, src/ui/pages/RunDetailView.tsx,
// src/ui/components/TestDetailSection.tsx, StepButton.tsx and StatusPill.tsx (layout and class names).
// Changes: plain DOM instead of React; every value from the artifacts goes into a text node (no
// innerHTML or dangerouslySetInnerHTML, finalrun #129); step selection is a hash route instead of a
// DOM controller; a retried test has one tab per attempt; verdict source, cost and replay-cache
// badges per test, attempt and step; a multi-device step's role; `remember` steps by key, never
// their value; a run still in progress gets a live run view and a live indicator; no video, device
// log, YAML snapshot or run context panels yet.
import {
  cacheBadge,
  defaultStep,
  describeCache,
  describeStepCost,
  fileUrl,
  formatCache,
  formatDuration,
  formatRunCost,
  formatStepDuration,
  formatUsd,
  liveTestStatus,
  runOutcome,
  runRoute,
  runsRoute,
  statusLabel,
  statusTone,
  testRoute,
  testVerdict,
  truncate,
  verdictLabel,
  type Attempt,
  type NetworkInfo,
  type RunBudget,
  type RunListEntry,
  type RunProgress,
  type RunSummary,
  type Shot,
  type StepCache,
  type SummaryTest,
  type TestTimeline,
  type TimelineResult,
  type TimelineStep,
} from './model.js';

/** The two factory methods the views use, so tests can pass a fake document. */
export type Doc = Pick<Document, 'createElement' | 'createTextNode'>;
type Child = Node | string | null | undefined | false;

/**
 * Build an element. Strings become text nodes, so data is never parsed as HTML. Attribute names
 * are fixed in this file; `href` and `src` values come only from the route and file URL builders.
 */
export function h(doc: Doc, tag: string, attrs: Record<string, string> = {}, ...children: Child[]): HTMLElement {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(typeof c === 'string' ? doc.createTextNode(c) : c);
  }
  return el;
}

const MAX_CELL_MESSAGE = 200;

function formatStarted(iso: string | null): string {
  if (!iso) return 'NA';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? 'NA' : d.toLocaleString();
}

function pill(doc: Doc, status: string): HTMLElement {
  return h(doc, 'span', { class: `status-pill ${statusTone(status)}` }, statusLabel(status));
}

function metaCard(doc: Doc, label: string, value: string, extraClass = ''): HTMLElement {
  return h(doc, 'div', { class: `detail-meta-card${extraClass ? ` ${extraClass}` : ''}` }, h(doc, 'strong', {}, label), h(doc, 'span', {}, value));
}

/** The run's spend (against its limit when it has one, or `NA` when that is unknown); flagged once the limit was reached. */
function runCostCard(doc: Doc, costUsd: number | null, budget: RunBudget | null): HTMLElement {
  return metaCard(doc, budget && budget.limitUsd !== null ? 'Cost / budget' : 'Cost', formatRunCost(costUsd, budget), budget?.exceeded ? 'over-budget' : '');
}

/** A test's spend over every attempt, and the other attempts' share when it was retried. */
function testCostText(t: SummaryTest): string {
  const total = formatUsd(t.costUsd);
  if (t.retriedCostUsd === null || t.retriedCostUsd <= 0 || t.costUsd === null) return total;
  const others = t.attempts !== null && t.attempts > 1 ? `${t.attempts - 1} other attempt${t.attempts === 2 ? '' : 's'}` : 'other attempts';
  return `${total} (${others} ${formatUsd(t.retriedCostUsd)})`;
}

function cacheBadgeEl(doc: Doc, c: StepCache): HTMLElement {
  const b = cacheBadge(c);
  return h(doc, 'span', { class: `cache-badge ${b.tone}` }, b.label);
}

/**
 * Marks a page that follows a run in progress. main.ts sets its text and `data-state` as the
 * event stream connects and drops (`Live`, `Reconnecting…`).
 */
export function liveIndicator(doc: Doc): HTMLElement {
  return h(doc, 'span', { class: 'live-indicator', role: 'status', 'data-state': 'connecting', title: 'This page updates as the run progresses' }, 'Live');
}

function header(doc: Doc, back: { href: string; label: string } | undefined, eyebrow: string, title: string, subtitle: string, status?: string, live = false): HTMLElement {
  const statusPill = status ? pill(doc, status) : null;
  return h(doc, 'section', { class: 'report-header' },
    h(doc, 'div', { class: 'report-header-main' },
      back ? h(doc, 'a', { class: 'back-button', href: back.href, 'aria-label': back.label, title: back.label }, '←') : null,
      h(doc, 'div', {},
        h(doc, 'div', { class: 'report-eyebrow' }, eyebrow),
        h(doc, 'h1', { class: 'report-title' }, title),
        h(doc, 'p', { class: 'report-subtitle' }, subtitle))),
    live ? h(doc, 'div', { class: 'report-header-status' }, liveIndicator(doc), statusPill) : statusPill);
}

function table(doc: Doc, heads: string[], rows: HTMLElement[]): HTMLElement {
  return h(doc, 'table', {},
    h(doc, 'thead', {}, h(doc, 'tr', {}, ...heads.map((t) => h(doc, 'th', {}, t)))),
    h(doc, 'tbody', {}, ...rows));
}

function nameCell(doc: Doc, href: string, name: string, secondary: string): HTMLElement {
  return h(doc, 'td', {},
    h(doc, 'div', { class: 'run-name-copy' },
      h(doc, 'a', { class: 'run-name-link', href }, name),
      secondary ? h(doc, 'div', { class: 'run-secondary' }, secondary) : null));
}

/** A page with one message; `live` adds the live indicator (a page that waits for a run in progress). */
export function renderMessage(doc: Doc, text: string, live = false): HTMLElement {
  return h(doc, 'div', { class: 'page report-page' }, live ? h(doc, 'div', { class: 'report-header-status' }, liveIndicator(doc)) : null, h(doc, 'div', { class: 'empty-panel' }, text));
}

// ---- Run list ----

export function renderRunList(doc: Doc, runs: readonly RunListEntry[]): HTMLElement {
  const rows = runs.map((r) =>
    h(doc, 'tr', { class: 'history-row' },
      nameCell(doc, runRoute(r.id), r.suiteName || (r.inProgress ? 'Run in progress' : r.unfinished ? 'Unfinished run' : 'Run'), r.id === '.' ? '' : r.id),
      h(doc, 'td', {}, formatStarted(r.startedAt)),
      h(doc, 'td', {}, formatDuration(r.durationMs)),
      // `passed` counts flaky tests too (as summary.md does). A run in progress only knows what started.
      h(doc, 'td', {}, r.inProgress || r.unfinished ? `${r.totals.tests} started` : `${r.totals.passed} / ${r.totals.tests}`),
      h(doc, 'td', { class: r.budget?.exceeded ? 'cost-cell over-budget' : 'cost-cell' }, formatRunCost(r.costUsd, r.budget)),
      h(doc, 'td', {}, pill(doc, r.inProgress ? 'running' : r.unfinished ? 'unfinished' : runOutcome(r.totals)))));
  return h(doc, 'main', { class: 'page report-page' },
    header(doc, undefined, 'appolo-run', 'Test runs', 'Runs found in this artifacts directory.'),
    h(doc, 'section', { class: 'runs-shell' },
      runs.length === 0
        ? h(doc, 'div', { class: 'empty-state' }, 'No summary.json found in this directory or its subdirectories.')
        : table(doc, ['Suite', 'Started', 'Duration', 'Passed', 'Cost', 'Status'], rows)));
}

// ---- One run ----

export function renderRun(doc: Doc, runId: string, s: RunSummary): HTMLElement {
  const t = s.totals;
  const rows = s.tests.map((test) =>
    h(doc, 'tr', { class: 'suite-row' },
      nameCell(doc, testRoute(runId, test.id), test.name, test.file ?? ''),
      h(doc, 'td', {}, formatDuration(test.durationMs)),
      h(doc, 'td', {}, pill(doc, test.status)),
      h(doc, 'td', { class: 'verdict-cell' }, verdictLabel(testVerdict(test))),
      h(doc, 'td', { class: 'cost-cell' }, testCostText(test)),
      h(doc, 'td', { class: 'message-cell' }, truncate(test.message, MAX_CELL_MESSAGE))));
  return h(doc, 'main', { class: 'page report-page' },
    header(doc, { href: runsRoute(), label: 'Back to runs' }, 'Run', s.suiteName || 'Run', `Started ${formatStarted(s.startedAt)} · ${formatDuration(s.durationMs)}`, runOutcome(t)),
    h(doc, 'section', { class: 'detail-meta' },
      metaCard(doc, 'Tests', String(t.tests)),
      metaCard(doc, 'Passed', String(t.passed)),
      metaCard(doc, 'Flaky', String(t.flaky)),
      metaCard(doc, 'Failed', String(t.failed)),
      metaCard(doc, 'Errors', String(t.errors)),
      metaCard(doc, 'Not executed', String(t.skipped)),
      runCostCard(doc, s.costUsd, s.budget),
      s.cache ? metaCard(doc, 'Replay cache', formatCache(s.cache)) : null),
    h(doc, 'section', { class: 'suite-list-shell' },
      h(doc, 'h2', {}, 'Tests'),
      s.tests.length === 0
        ? h(doc, 'div', { class: 'empty-state' }, 'This run has no tests.')
        : table(doc, ['Test', 'Duration', 'Status', 'Decided by', 'Cost', 'Message'], rows)));
}

/**
 * A run that has no summary.json yet: the tests that have started, each one's latest attempt, its
 * finished steps and its status (`running` until that attempt's result line is written). An
 * unfinished run (`p.unfinished`: no events for a while) is shown the same way, as stopped and
 * without the live indicator.
 */
export function renderLiveRun(doc: Doc, runId: string, p: RunProgress): HTMLElement {
  const rows = p.tests.map((t) => {
    const last = t.attempts[t.attempts.length - 1];
    return h(doc, 'tr', { class: 'suite-row' },
      nameCell(doc, testRoute(runId, t.id), t.id, ''),
      h(doc, 'td', {}, last ? String(last.n) : 'NA'),
      h(doc, 'td', {}, `${last?.steps ?? 0} finished`),
      h(doc, 'td', {}, pill(doc, liveTestStatus(t, p.unfinished))));
  });
  const count = `${p.tests.length} test${p.tests.length === 1 ? '' : 's'}`;
  const head = p.unfinished
    ? header(doc, { href: runsRoute(), label: 'Back to runs' }, 'Run', 'Unfinished run', `${count} started; no events for a while and no summary.json, so the run most likely stopped`, 'unfinished')
    : header(doc, { href: runsRoute(), label: 'Back to runs' }, 'Run', 'Run in progress', `${count} started so far`, 'running', true);
  return h(doc, 'main', { class: 'page report-page' },
    head,
    h(doc, 'section', { class: 'suite-list-shell' },
      h(doc, 'h2', {}, 'Tests'),
      rows.length === 0
        ? h(doc, 'div', { class: 'empty-state' }, 'No test has started yet.')
        : table(doc, ['Test', 'Attempt', 'Steps', 'Status'], rows)));
}

// ---- One test ----

export interface TestViewInput {
  runId: string;
  suiteName: string;
  test: SummaryTest;
  /** The test's attempts that left an events.jsonl, in order (testAttempts). */
  attempts?: readonly Attempt[];
  /** The attempt shown (Attempt.n): its events are `events`. */
  attempt?: number;
  /** The attempt the summary's result comes from (findReportedAttempt), when known. */
  reportedAttempt?: number;
  /** Undefined when the test has no events file (not started, or written without the CLI sink). */
  events?: {
    timeline: TestTimeline;
    /** The run-relative dir of events.jsonl; the screenshots sit next to it. */
    dir: string;
    /** Lines of events.jsonl that did not parse. */
    badLines: number;
  };
  /** Set when the shown attempt's events.jsonl could not be loaded: why. */
  eventsError?: string;
  step?: number;
  shot?: number;
  /**
   * The run has no summary.json yet: `test` is liveSummaryTest's placeholder, so the view shows the
   * test as running with the live indicator, and no status, verdict, duration or cost from `test`.
   */
  live?: boolean;
  /** With `live`: the run stopped before it finished (RunProgress.unfinished): shown as unfinished, without the live indicator. */
  unfinished?: boolean;
}

/** One link per attempt when the test ran more than once; nothing otherwise. */
function attemptTabs(doc: Doc, v: TestViewInput): HTMLElement | null {
  const attempts = v.attempts ?? [];
  if (attempts.length < 2) return null;
  return h(doc, 'nav', { class: 'attempt-tabs', 'aria-label': 'Attempts' }, ...attempts.map((a) => {
    const selected = a.n === v.attempt;
    const attrs: Record<string, string> = { class: `attempt-tab${selected ? ' is-selected' : ''}`, href: testRoute(v.runId, v.test.id, { attempt: a.n }) };
    if (selected) attrs['aria-current'] = 'page';
    return h(doc, 'a', attrs, `Attempt ${a.n}`, a.n === v.reportedAttempt ? ' (reported)' : '');
  }));
}

function shotPanel(doc: Doc, runId: string, dir: string, step: TimelineStep | undefined, shotIndex: number | undefined, route: (shot: number) => string): HTMLElement {
  const shots = step?.shots ?? [];
  const selected = shotIndex !== undefined && shotIndex < shots.length ? shotIndex : shots.length - 1;
  const shot = shots[selected];
  const src = (s: Shot): string | undefined => {
    if (!('file' in s)) return undefined;
    try {
      return fileUrl(runId, `${dir}/${s.file}`);
    } catch {
      return undefined;
    }
  };
  const main = (s: Shot | undefined): HTMLElement => {
    if (!s) return h(doc, 'div', { class: 'empty-shot' }, step ? 'No screenshot was recorded for this step.' : 'Select a step.');
    const url = src(s);
    if (!url) return h(doc, 'div', { class: 'empty-shot' }, 'Screenshot left out: a secret may be on screen.');
    return h(doc, 'img', { class: 'shot', src: url, alt: `Screenshot ${selected + 1} of step ${(step?.index ?? 0) + 1}` });
  };
  // TODO(appolo-gqi.4): video recording synced to steps (and its seek fix) once runs record video.
  return h(doc, 'div', { class: 'video-panel' },
    h(doc, 'div', { class: 'media-shell' }, main(shot)),
    shots.length > 1
      ? h(doc, 'div', { class: 'shot-strip' }, ...shots.map((s, i) =>
        h(doc, 'a', { class: `shot-thumb${i === selected ? ' is-selected' : ''}`, href: route(i), 'aria-label': `Screenshot ${i + 1}` },
          src(s) ? h(doc, 'img', { src: src(s)!, alt: '' }) : h(doc, 'span', {}, '•'))))
      : null);
}

function stepButton(doc: Doc, href: string, step: TimelineStep, selected: boolean): HTMLElement {
  const glyph = step.status === 'passed' ? '✓' : step.status === 'unfinished' ? '…' : '!';
  const badges = [
    step.cache ? cacheBadgeEl(doc, step.cache) : null,
    step.cost.usd !== null ? h(doc, 'span', { class: 'cost-chip' }, formatUsd(step.cost.usd)) : null,
  ].filter((b): b is HTMLElement => b !== null);
  return h(doc, 'a', { class: `step-button${selected ? ' is-selected' : ''}`, href, 'data-step-index': String(step.index) },
    h(doc, 'div', { class: 'step-row' },
      h(doc, 'span', { class: `step-icon ${statusTone(step.status)}`, title: statusLabel(step.status) }, glyph),
      h(doc, 'div', { class: 'step-copy' },
        h(doc, 'div', { class: 'step-kind' }, `${step.index + 1} · ${step.kind}`,
          step.device ? ' · ' : null, step.device ? h(doc, 'span', { class: 'device-chip', title: 'Device role' }, step.device) : null),
        h(doc, 'div', { class: 'step-title' }, step.text || '(no text)'),
        badges.length ? h(doc, 'div', { class: 'step-badges' }, ...badges) : null),
      step.durationMs !== null && step.durationMs > 0 ? h(doc, 'div', { class: 'duration-chip' }, formatStepDuration(step.durationMs)) : null),
    selected ? stepDetail(doc, step) : null);
}

function fact(doc: Doc, label: string, value: string, cls = 'step-fact'): HTMLElement {
  return h(doc, 'div', { class: cls }, h(doc, 'span', { class: 'fact-label' }, label), ' ', value);
}

function stepDetail(doc: Doc, step: TimelineStep): HTMLElement {
  const showCost = step.cost.usd !== null || step.cost.modelCalls > 0;
  return h(doc, 'div', { class: 'step-expanded' },
    step.message ? h(doc, 'div', { class: 'step-message' }, step.message) : null,
    step.memoryKey !== undefined ? fact(doc, 'Remembers', `\${memory.${step.memoryKey}}`) : null,
    step.verdict ? fact(doc, 'Decided by', verdictLabel(step.verdict)) : null,
    step.verify ? fact(doc, 'Verifier', step.verify.verdict + (step.verify.reason ? `: ${step.verify.reason}` : '')) : null,
    showCost ? fact(doc, 'Cost', describeStepCost(step.cost)) : null,
    step.cache ? fact(doc, 'Cache', describeCache(step.cache)) : null,
    step.reasoning ? h(doc, 'div', { class: 'step-reasoning-copy' }, step.reasoning) : null,
    step.actions.length
      ? h(doc, 'ol', { class: 'step-actions' }, ...step.actions.map((a) =>
        h(doc, 'li', {}, a.cached ? h(doc, 'span', { class: 'cache-badge replayed' }, 'cache') : null, a.cached ? ' ' : null, a.text)))
      : null,
    step.assertions.length
      ? h(doc, 'ul', { class: 'step-assertions' }, ...step.assertions.map((a) =>
        h(doc, 'li', {}, pill(doc, a.status), ' ', a.text, a.message ? ` — ${a.message}` : '')))
      : null);
}

/** The shown attempt's own result line: what decided it, its spend (teardown and roles apart) and cache use. */
function attemptSummary(doc: Doc, v: TestViewInput, r: TimelineResult): HTMLElement {
  const title = (v.attempts?.length ?? 0) > 1 && v.attempt !== undefined ? `Attempt ${v.attempt}` : 'This run';
  const cost = r.costUsd === null ? null
    : formatUsd(r.costUsd) + (r.teardownCostUsd !== null ? ` + teardown ${formatUsd(r.teardownCostUsd)}` : '');
  const roles = r.costByRole.map((x) => `${x.role} ${formatUsd(x.usd)}`).join(' · ');
  return h(doc, 'section', { class: 'attempt-summary', 'aria-label': `${title} result` },
    h(doc, 'strong', { class: 'attempt-summary-title' }, title),
    pill(doc, r.status),
    fact(doc, 'Decided by', verdictLabel(testVerdict(r)), 'attempt-fact'),
    cost !== null ? fact(doc, 'Cost', cost, 'attempt-fact') : null,
    roles ? fact(doc, 'By role', roles, 'attempt-fact') : null,
    r.cache ? fact(doc, 'Cache', formatCache(r.cache), 'attempt-fact') : null);
}

/** The shown attempt's network capture: counts, the slowest requests, requests per host and the HAR link. */
function networkPanel(doc: Doc, runId: string, dir: string, n: NetworkInfo): HTMLElement {
  let harUrl: string | undefined;
  if (n.har !== null) {
    try {
      harUrl = fileUrl(runId, `${dir}/${n.har}`);
    } catch {
      harUrl = undefined;
    }
  }
  const ms = (t: number): string => `${Math.round(t)} ms`;
  return h(doc, 'section', { class: 'network-panel', 'aria-label': 'Network' },
    h(doc, 'div', { class: 'network-head' },
      h(doc, 'strong', { class: 'network-title' }, 'Network'),
      fact(doc, 'Requests', String(n.total), 'attempt-fact'),
      fact(doc, 'Failed', String(n.failed), `attempt-fact${n.failed > 0 ? ' network-failed' : ''}`),
      harUrl ? h(doc, 'a', { class: 'network-har', href: harUrl, download: n.har! }, 'Download HAR') : null),
    n.problem !== null ? h(doc, 'p', { class: 'network-problem' }, `Capture incomplete: ${n.problem}`) : null,
    n.total === 0 && n.problem === null ? h(doc, 'p', { class: 'network-empty' }, 'No requests went through the capture proxy.') : null,
    n.slowest.length
      ? h(doc, 'table', { class: 'network-table' },
        h(doc, 'caption', {}, 'Slowest requests'),
        h(doc, 'thead', {}, h(doc, 'tr', {}, h(doc, 'th', {}, 'Method'), h(doc, 'th', {}, 'URL'), h(doc, 'th', {}, 'Status'), h(doc, 'th', {}, 'Time'))),
        h(doc, 'tbody', {}, ...n.slowest.map((r) => h(doc, 'tr', {},
          h(doc, 'td', {}, r.method),
          h(doc, 'td', { class: 'network-url' }, r.url),
          h(doc, 'td', { class: r.status >= 400 || r.status === 0 ? 'network-failed' : '' }, r.status === 0 ? 'no response' : String(r.status)),
          h(doc, 'td', { class: 'network-time' }, ms(r.timeMs))))))
      : null,
    n.byHost.length
      ? h(doc, 'table', { class: 'network-table' },
        h(doc, 'caption', {}, 'Requests by host'),
        h(doc, 'thead', {}, h(doc, 'tr', {}, h(doc, 'th', {}, 'Host'), h(doc, 'th', {}, 'Requests'))),
        h(doc, 'tbody', {}, ...n.byHost.map((x) => h(doc, 'tr', {}, h(doc, 'td', { class: 'network-url' }, x.host), h(doc, 'td', {}, String(x.count)))),
          n.moreHosts > 0 ? h(doc, 'tr', {}, h(doc, 'td', { colspan: '2', class: 'network-more' }, `and ${n.moreHosts} more host(s)`)) : null))
      : null);
}

export function renderTest(doc: Doc, v: TestViewInput): HTMLElement {
  const { runId, test, events } = v;
  const steps = events?.timeline.steps ?? [];
  const selectedIndex = v.step !== undefined && steps.some((s) => s.index === v.step) ? v.step : (events ? defaultStep(events.timeline) : undefined);
  const selected = steps.find((s) => s.index === selectedIndex);
  // Links within a retried test name the attempt, so they stay on it.
  const attempt = (v.attempts?.length ?? 0) > 1 ? v.attempt : undefined;
  const messages = v.live ? [] : [test.message, ...test.flakyFailures.map((m, i) => `Attempt ${i + 1}: ${m}`)].filter((m) => m !== '');
  const liveStatus = v.unfinished ? 'unfinished' : 'running';
  const meta = v.live
    ? [metaCard(doc, 'Status', statusLabel(liveStatus)), metaCard(doc, 'Steps', `${steps.length} recorded`)]
    : [
      metaCard(doc, 'Status', statusLabel(test.status)),
      metaCard(doc, 'Decided by', verdictLabel(testVerdict(test))),
      metaCard(doc, 'Duration', formatDuration(test.durationMs)),
      metaCard(doc, 'Cost', testCostText(test)),
      test.cache ? metaCard(doc, 'Replay cache', formatCache(test.cache)) : null,
      metaCard(doc, 'Steps', `${steps.length} recorded`),
      metaCard(doc, 'File', test.file ?? 'NA'),
    ];
  return h(doc, 'main', { class: 'page report-page' },
    header(doc, { href: runRoute(runId), label: 'Back to run' }, v.live ? (v.unfinished ? 'Unfinished run' : 'Run in progress') : v.suiteName || 'Run', test.name, test.file ?? '', v.live ? liveStatus : test.status, v.live && !v.unfinished),
    h(doc, 'section', { class: 'detail-meta' }, ...meta),
    messages.length ? h(doc, 'section', { class: `analysis-card ${statusTone(test.status)}` }, ...messages.map((m) => h(doc, 'p', { class: 'analysis-copy' }, m))) : null,
    attemptTabs(doc, v),
    events?.timeline.result ? attemptSummary(doc, v, events.timeline.result) : null,
    events?.timeline.result?.network ? networkPanel(doc, runId, events.dir, events.timeline.result.network) : null,
    events?.badLines ? h(doc, 'div', { class: 'empty-panel' }, `${events.badLines} line(s) of events.jsonl could not be read.`) : null,
    !events
      ? h(doc, 'div', { class: 'empty-panel' }, v.eventsError !== undefined
        ? `The events of this test could not be loaded: ${v.eventsError}`
        : v.live ? 'No events were recorded for this attempt yet.' : 'No events were recorded for this test.')
      : h(doc, 'section', { class: 'workspace' },
        shotPanel(doc, runId, events.dir, selected, v.shot, (i) => testRoute(runId, test.id, { attempt, step: selected?.index ?? 0, shot: i })),
        h(doc, 'div', { class: 'tabs-panel' },
          h(doc, 'div', { class: 'timeline-scroll' },
            steps.length === 0 ? h(doc, 'div', { class: 'empty-panel' }, v.live ? 'No steps were recorded yet.' : 'No steps were recorded for this test.') : null,
            ...steps.map((s) => stepButton(doc, testRoute(runId, test.id, { attempt, step: s.index }), s, s.index === selectedIndex))))));
}
