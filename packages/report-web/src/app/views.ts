// Licensed under Apache-2.0. Modified by apollo-run.
// Changes: plain DOM instead of React; every value from the artifacts goes into a text node (no
// innerHTML or dangerouslySetInnerHTML); step selection is a hash route instead of a
// DOM controller; a retried test has one tab per attempt; verdict source, cost and replay-cache
// badges per test, attempt and step; a multi-device step's role; `remember` steps by key, never
// their value; a run still in progress gets a live run view and a live indicator; the video panel
// plays the attempt's recording from the selected step (video-sync.ts does the seeking, with the
// step's screenshot over the video until the frame is there, and the highlight of the step being
// played); no device log, YAML snapshot or run context panels yet.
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
  videoForStep,
  type Attempt,
  type NetworkInfo,
  type RunBudget,
  type RunListEntry,
  type RunProgress,
  type RunSummary,
  type RunTotals,
  type Shot,
  type StepCache,
  type SummaryTest,
  type TestTimeline,
  type TimelineResult,
  type TimelineStep,
  type TimelineVideo,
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

const MAX_FLOW_LINES = 50;

/** What the run's suite and flows call themselves, one line each. */
function aboutLines(s: RunSummary): string[] {
  const line = (label: string, ...parts: string[]): string => `${label}: ${parts.filter(Boolean).join(' · ')}`;
  const flows = s.flows ?? [];
  return [
    ...(s.suite ? [line('Suite', s.suite.name, s.suite.description)] : []),
    ...flows.slice(0, MAX_FLOW_LINES).map((f) => line(`Flow ${f.flow}`, f.name, f.description)),
    ...(flows.length > MAX_FLOW_LINES ? [`${flows.length - MAX_FLOW_LINES} more flows not shown`] : []),
  ];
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

/** `passed / tests`, with the tests skipped for the platform apart: `1 / 1 · 1 skipped for the platform`. */
function passedText(t: RunTotals): string {
  const ran = `${t.passed} / ${t.tests - t.platformSkipped}`;
  return t.platformSkipped > 0 ? `${ran} · ${t.platformSkipped} skipped for the platform` : ran;
}

export function renderRunList(doc: Doc, runs: readonly RunListEntry[]): HTMLElement {
  const rows = runs.map((r) =>
    h(doc, 'tr', { class: 'history-row' },
      nameCell(doc, runRoute(r.id), r.suiteName || (r.inProgress ? 'Run in progress' : r.unfinished ? 'Unfinished run' : 'Run'), r.id === '.' ? '' : r.id),
      h(doc, 'td', {}, formatStarted(r.startedAt)),
      h(doc, 'td', {}, formatDuration(r.durationMs)),
      // `passed` counts flaky tests too (as summary.md does). A run in progress only knows what started.
      h(doc, 'td', {}, r.inProgress || r.unfinished ? `${r.totals.tests} started` : passedText(r.totals)),
      h(doc, 'td', { class: r.budget?.exceeded ? 'cost-cell over-budget' : 'cost-cell' }, formatRunCost(r.costUsd, r.budget)),
      h(doc, 'td', {}, pill(doc, r.inProgress ? 'running' : r.unfinished ? 'unfinished' : runOutcome(r.totals)))));
  return h(doc, 'main', { class: 'page report-page' },
    header(doc, undefined, 'apollo-run', 'Test runs', 'Runs found in this artifacts directory.'),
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
  const about = aboutLines(s);
  return h(doc, 'main', { class: 'page report-page' },
    header(doc, { href: runsRoute(), label: 'Back to runs' }, 'Run', s.suiteName || 'Run', `Started ${formatStarted(s.startedAt)} · ${formatDuration(s.durationMs)}`, runOutcome(t)),
    about.length ? h(doc, 'section', { class: 'analysis-card' }, ...about.map((line) => h(doc, 'p', { class: 'analysis-copy' }, line))) : null,
    h(doc, 'section', { class: 'detail-meta' },
      metaCard(doc, 'Tests', String(t.tests)),
      metaCard(doc, 'Passed', String(t.passed)),
      metaCard(doc, 'Flaky', String(t.flaky)),
      metaCard(doc, 'Failed', String(t.failed)),
      metaCard(doc, 'Errors', String(t.errors)),
      metaCard(doc, 'Not executed', String(t.skipped)),
      t.platformSkipped > 0 ? metaCard(doc, 'Skipped for the platform', String(t.platformSkipped)) : null,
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

/** The URL of a screenshot of the attempt in `dir`; undefined for one left out (a secret or remembered value may be on screen). */
function shotUrl(runId: string, dir: string, s: Shot): string | undefined {
  if (!('file' in s)) return undefined;
  try {
    return fileUrl(runId, `${dir}/${s.file}`);
  } catch {
    return undefined;
  }
}

/** What the media panel shows for the selected step: its screenshots, and the attempt's video when there is one. */
interface MediaInput {
  runId: string;
  dir: string;
  step: TimelineStep | undefined;
  /** The screenshot chosen in the route: shown instead of the video. */
  shotIndex: number | undefined;
  /** The route of the step's screenshot `i`, or of the step itself (its video). */
  route: (shot?: number) => string;
  /** The video for the step (videoForStep), when the attempt was recorded. */
  video: TimelineVideo | undefined;
  /** Its URL, when it can be played. */
  videoUrl: string | undefined;
  /** Shown over the video until it has the step's frame: the step's first screenshot, else the last one before it. */
  overlayUrl: string | undefined;
  /** Why the step's device has no video (`recording` events). */
  warnings: readonly string[];
}

function mediaPanel(doc: Doc, m: MediaInput): HTMLElement {
  const { step, runId, dir } = m;
  const shots = step?.shots ?? [];
  const showVideo = m.videoUrl !== undefined && m.shotIndex === undefined;
  const selected = showVideo ? -1 : m.shotIndex !== undefined && m.shotIndex < shots.length ? m.shotIndex : shots.length - 1;
  const shot = shots[selected];
  const main = (s: Shot | undefined): HTMLElement => {
    if (!s) return h(doc, 'div', { class: 'empty-shot' }, step ? 'No screenshot was recorded for this step.' : 'Select a step.');
    const url = shotUrl(runId, dir, s);
    if (!url) return h(doc, 'div', { class: 'empty-shot' }, 'Screenshot left out: a secret or remembered value may be on screen.');
    return h(doc, 'img', { class: 'shot', src: url, alt: `Screenshot ${selected + 1} of step ${(step?.index ?? 0) + 1}` });
  };
  let media: HTMLElement;
  if (showVideo && m.video && 'file' in m.video) {
    const label = step ? `Recording, from step ${step.index + 1}` : 'Recording';
    // The times the player needs to place the steps once it knows the video's duration (VideoSync).
    const attrs: Record<string, string> = {
      class: 'step-video', src: m.videoUrl!, preload: 'metadata', controls: '', 'aria-label': label, 'data-started-at': String(m.video.startedAt),
    };
    if (m.video.startRequestedAt !== undefined) attrs['data-start-requested-at'] = String(m.video.startRequestedAt);
    if (m.video.stopRequestedAt !== undefined) attrs['data-stop-requested-at'] = String(m.video.stopRequestedAt);
    if (step?.startedAt !== undefined) attrs['data-step-at'] = String(step.startedAt);
    media = h(doc, 'div', { class: 'media-shell has-video' },
      h(doc, 'video', attrs),
      m.overlayUrl
        ? h(doc, 'img', { class: 'video-overlay', src: m.overlayUrl, alt: '' })
        : h(doc, 'div', { class: 'video-overlay empty-shot' }, 'Loading the video…'));
  } else {
    media = h(doc, 'div', { class: 'media-shell' }, main(shot));
  }
  const notes = [
    m.videoUrl !== undefined && !showVideo ? h(doc, 'a', { class: 'media-note', href: m.route() }, 'Play the recording from this step') : null,
    m.video && !('file' in m.video)
      ? h(doc, 'div', { class: 'media-note' }, 'memory' in m.video ? 'Recording left out: a remembered value was on screen.' : 'Recording left out: a secret may have been on screen.')
      : null,
    ...(m.video ? [] : m.warnings.map((w) => h(doc, 'div', { class: 'media-note' }, `No recording: ${w}`))),
  ].filter((n): n is HTMLElement => n !== null);
  return h(doc, 'div', { class: 'video-panel' },
    media,
    shots.length > 1 || (showVideo && shots.length > 0)
      ? h(doc, 'div', { class: 'shot-strip' }, ...shots.map((s, i) =>
        h(doc, 'a', { class: `shot-thumb${i === selected ? ' is-selected' : ''}`, href: m.route(i), 'aria-label': `Screenshot ${i + 1}` },
          shotUrl(runId, dir, s) ? h(doc, 'img', { src: shotUrl(runId, dir, s)!, alt: '' }) : h(doc, 'span', {}, '•'))))
      : null,
    ...notes);
}

/** `timed`: the step's start is given (ms, `data-step-at`), for the player's highlight of the step being played. */
function stepButton(doc: Doc, href: string, step: TimelineStep, selected: boolean, timed = false): HTMLElement {
  const glyph = step.status === 'passed' ? '✓' : step.status === 'unfinished' ? '…' : '!';
  const badges = [
    step.cache ? cacheBadgeEl(doc, step.cache) : null,
    step.cost.usd !== null ? h(doc, 'span', { class: 'cost-chip' }, formatUsd(step.cost.usd)) : null,
  ].filter((b): b is HTMLElement => b !== null);
  const attrs: Record<string, string> = { class: `step-button${selected ? ' is-selected' : ''}`, href, 'data-step-index': String(step.index) };
  if (timed && step.startedAt !== undefined) attrs['data-step-at'] = String(step.startedAt);
  return h(doc, 'a', attrs,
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

/** Said under an empty capture: it holds only the finished requests the app sent through the proxy. */
const NOT_IN_CAPTURE = 'A request never answered is not recorded, and an app that ignores the system proxy (Dart/Flutter HttpClient does) is not seen, so this does not mean it sent none.';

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
  const hostTable = (caption: string, counted: string, rows: { host: string; count: number }[], more: number): HTMLElement =>
    h(doc, 'table', { class: 'network-table' },
      h(doc, 'caption', {}, caption),
      h(doc, 'thead', {}, h(doc, 'tr', {}, h(doc, 'th', {}, 'Host'), h(doc, 'th', {}, counted))),
      h(doc, 'tbody', {}, ...rows.map((x) => h(doc, 'tr', {}, h(doc, 'td', { class: 'network-url' }, x.host), h(doc, 'td', {}, String(x.count)))),
        more > 0 ? h(doc, 'tr', {}, h(doc, 'td', { colspan: '2', class: 'network-more' }, `and ${more} more host(s)`)) : null));
  return h(doc, 'section', { class: 'network-panel', 'aria-label': 'Network' },
    h(doc, 'div', { class: 'network-head' },
      h(doc, 'strong', { class: 'network-title' }, 'Network'),
      fact(doc, 'Requests', String(n.total), 'attempt-fact'),
      fact(doc, 'Failed', String(n.failed), `attempt-fact${n.failed > 0 ? ' network-failed' : ''}`),
      harUrl ? h(doc, 'a', { class: 'network-har', href: harUrl, download: n.har! }, 'Download HAR') : null),
    n.problem !== null ? h(doc, 'p', { class: 'network-problem' }, `Capture incomplete: ${n.problem}`) : null,
    n.devicesNotCaptured.length ? h(doc, 'p', { class: 'network-problem' }, `Not captured: the device${n.devicesNotCaptured.length > 1 ? 's' : ''} of role${n.devicesNotCaptured.length > 1 ? 's' : ''} ${n.devicesNotCaptured.join(', ')}.`) : null,
    n.httpsNotCaptured.length ? h(doc, 'p', { class: 'network-note' }, 'HTTPS was not captured: the app does not trust the capture\'s certificate, so its TLS connections passed through undecrypted.') : null,
    n.total === 0 && n.problem === null
      ? h(doc, 'p', { class: 'network-empty' }, `No finished ${n.httpsNotCaptured.length ? 'plain HTTP ' : ''}request was recorded. ${NOT_IN_CAPTURE}`)
      : null,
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
    n.byHost.length ? hostTable('Requests by host', 'Requests', n.byHost, n.moreHosts) : null,
    n.httpsNotCaptured.length ? hostTable('HTTPS not captured', 'Connections', n.httpsNotCaptured, n.moreHttpsNotCaptured) : null);
}

/** What the media panel needs of the attempt's recording for the selected step, and the steps' start in it. */
function videoFor(v: TestViewInput, selected: TimelineStep | undefined): Pick<MediaInput, 'video' | 'videoUrl' | 'overlayUrl' | 'warnings'> & { timed?: boolean } {
  const events = v.events;
  if (!events) return { video: undefined, videoUrl: undefined, overlayUrl: undefined, warnings: [] };
  const t = events.timeline;
  const video = videoForStep(t, selected);
  const warnings = (t.recordingWarnings ?? []).filter((w) => w.device === undefined || w.device === selected?.device).map((w) => w.message);
  let videoUrl: string | undefined;
  if (video && 'file' in video) {
    try {
      videoUrl = fileUrl(v.runId, `${events.dir}/${video.file}`);
    } catch {
      videoUrl = undefined;
    }
  }
  if (!video || videoUrl === undefined || v.shot !== undefined) return { video, videoUrl, overlayUrl: undefined, warnings };
  // The screen as the step started: its first screenshot, else the last one of an earlier step.
  const before = t.steps.filter((s) => selected && s.index <= selected.index).reverse();
  let overlayUrl: string | undefined;
  for (const s of before) {
    const shots = s === selected ? s.shots : [...s.shots].reverse();
    const found = shots.map((x) => shotUrl(v.runId, events.dir, x)).find((u) => u !== undefined);
    if (found) {
      overlayUrl = found;
      break;
    }
  }
  return { video, videoUrl, overlayUrl, warnings, timed: true };
}

export function renderTest(doc: Doc, v: TestViewInput): HTMLElement {
  const { runId, test, events } = v;
  const steps = events?.timeline.steps ?? [];
  const selectedIndex = v.step !== undefined && steps.some((s) => s.index === v.step) ? v.step : (events ? defaultStep(events.timeline) : undefined);
  const selected = steps.find((s) => s.index === selectedIndex);
  // Links within a retried test name the attempt, so they stay on it.
  const attempt = (v.attempts?.length ?? 0) > 1 ? v.attempt : undefined;
  const { timed, ...recording } = videoFor(v, selected);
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
        mediaPanel(doc, {
          runId, dir: events.dir, step: selected, shotIndex: v.shot, ...recording,
          route: (i) => testRoute(runId, test.id, { attempt, step: selected?.index ?? 0, ...(i !== undefined ? { shot: i } : {}) }),
        }),
        h(doc, 'div', { class: 'tabs-panel' },
          h(doc, 'div', { class: 'timeline-scroll' },
            steps.length === 0 ? h(doc, 'div', { class: 'empty-panel' }, v.live ? 'No steps were recorded yet.' : 'No steps were recorded for this test.') : null,
            ...steps.map((s) => stepButton(doc, testRoute(runId, test.id, { attempt, step: s.index }), s, s.index === selectedIndex, timed))))));
}
