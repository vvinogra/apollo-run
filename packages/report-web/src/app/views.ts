// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by appolo-run.
// Source: packages/report-web/src/ui/pages/RunIndexView.tsx, src/ui/pages/RunDetailView.tsx,
// src/ui/components/TestDetailSection.tsx, StepButton.tsx and StatusPill.tsx (layout and class names).
// Changes: plain DOM instead of React; every value from the artifacts goes into a text node (no
// innerHTML or dangerouslySetInnerHTML, finalrun #129); step selection is a hash route instead of a
// DOM controller; a retried test has one tab per attempt; no video, device log, YAML snapshot or run
// context panels yet.
import {
  defaultStep,
  fileUrl,
  formatDuration,
  formatStepDuration,
  runOutcome,
  runRoute,
  runsRoute,
  statusLabel,
  statusTone,
  testRoute,
  truncate,
  type Attempt,
  type RunListEntry,
  type RunSummary,
  type Shot,
  type SummaryTest,
  type TestTimeline,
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

function metaCard(doc: Doc, label: string, value: string): HTMLElement {
  return h(doc, 'div', { class: 'detail-meta-card' }, h(doc, 'strong', {}, label), h(doc, 'span', {}, value));
}

function header(doc: Doc, back: { href: string; label: string } | undefined, eyebrow: string, title: string, subtitle: string, status?: string): HTMLElement {
  return h(doc, 'section', { class: 'report-header' },
    h(doc, 'div', { class: 'report-header-main' },
      back ? h(doc, 'a', { class: 'back-button', href: back.href, 'aria-label': back.label, title: back.label }, '←') : null,
      h(doc, 'div', {},
        h(doc, 'div', { class: 'report-eyebrow' }, eyebrow),
        h(doc, 'h1', { class: 'report-title' }, title),
        h(doc, 'p', { class: 'report-subtitle' }, subtitle))),
    status ? pill(doc, status) : null);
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

export function renderMessage(doc: Doc, text: string): HTMLElement {
  return h(doc, 'div', { class: 'page report-page' }, h(doc, 'div', { class: 'empty-panel' }, text));
}

// ---- Run list ----

export function renderRunList(doc: Doc, runs: readonly RunListEntry[]): HTMLElement {
  const rows = runs.map((r) =>
    h(doc, 'tr', { class: 'history-row' },
      nameCell(doc, runRoute(r.id), r.suiteName || 'Run', r.id === '.' ? '' : r.id),
      h(doc, 'td', {}, formatStarted(r.startedAt)),
      h(doc, 'td', {}, formatDuration(r.durationMs)),
      // `passed` counts flaky tests too (as summary.md does).
      h(doc, 'td', {}, `${r.totals.passed} / ${r.totals.tests}`),
      // TODO(appolo-gqi.2): run cost.
      h(doc, 'td', {}, pill(doc, runOutcome(r.totals)))));
  return h(doc, 'main', { class: 'page report-page' },
    header(doc, undefined, 'appolo-run', 'Test runs', 'Runs found in this artifacts directory.'),
    h(doc, 'section', { class: 'runs-shell' },
      runs.length === 0
        ? h(doc, 'div', { class: 'empty-state' }, 'No summary.json found in this directory or its subdirectories.')
        : table(doc, ['Suite', 'Started', 'Duration', 'Passed', 'Status'], rows)));
}

// ---- One run ----

export function renderRun(doc: Doc, runId: string, s: RunSummary): HTMLElement {
  const t = s.totals;
  const rows = s.tests.map((test) =>
    h(doc, 'tr', { class: 'suite-row' },
      nameCell(doc, testRoute(runId, test.id), test.name, test.file ?? ''),
      h(doc, 'td', {}, formatDuration(test.durationMs)),
      h(doc, 'td', {}, pill(doc, test.status)),
      h(doc, 'td', { class: 'message-cell' }, truncate(test.message, MAX_CELL_MESSAGE))));
  return h(doc, 'main', { class: 'page report-page' },
    header(doc, { href: runsRoute(), label: 'Back to runs' }, 'Run', s.suiteName || 'Run', `Started ${formatStarted(s.startedAt)} · ${formatDuration(s.durationMs)}`, runOutcome(t)),
    h(doc, 'section', { class: 'detail-meta' },
      metaCard(doc, 'Tests', String(t.tests)),
      metaCard(doc, 'Passed', String(t.passed)),
      metaCard(doc, 'Flaky', String(t.flaky)),
      metaCard(doc, 'Failed', String(t.failed)),
      metaCard(doc, 'Errors', String(t.errors)),
      metaCard(doc, 'Not executed', String(t.skipped))),
    h(doc, 'section', { class: 'suite-list-shell' },
      h(doc, 'h2', {}, 'Tests'),
      s.tests.length === 0 ? h(doc, 'div', { class: 'empty-state' }, 'This run has no tests.') : table(doc, ['Test', 'Duration', 'Status', 'Message'], rows)));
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
  return h(doc, 'a', { class: `step-button${selected ? ' is-selected' : ''}`, href, 'data-step-index': String(step.index) },
    h(doc, 'div', { class: 'step-row' },
      h(doc, 'span', { class: `step-icon ${statusTone(step.status)}`, title: statusLabel(step.status) }, glyph),
      h(doc, 'div', { class: 'step-copy' },
        h(doc, 'div', { class: 'step-kind' }, `${step.index + 1} · ${step.kind}`),
        h(doc, 'div', { class: 'step-title' }, step.text || '(no text)')),
      step.durationMs !== null && step.durationMs > 0 ? h(doc, 'div', { class: 'duration-chip' }, formatStepDuration(step.durationMs)) : null),
    selected ? stepDetail(doc, step) : null);
}

function stepDetail(doc: Doc, step: TimelineStep): HTMLElement {
  // TODO(appolo-gqi.2): verdict source, cost and cache hit or live for the step.
  return h(doc, 'div', { class: 'step-expanded' },
    step.message ? h(doc, 'div', { class: 'step-message' }, step.message) : null,
    step.reasoning ? h(doc, 'div', { class: 'step-reasoning-copy' }, step.reasoning) : null,
    step.actions.length ? h(doc, 'ol', { class: 'step-actions' }, ...step.actions.map((a) => h(doc, 'li', {}, a))) : null,
    step.assertions.length
      ? h(doc, 'ul', { class: 'step-assertions' }, ...step.assertions.map((a) =>
        h(doc, 'li', {}, pill(doc, a.status), ' ', a.text, a.message ? ` — ${a.message}` : '')))
      : null);
}

export function renderTest(doc: Doc, v: TestViewInput): HTMLElement {
  const { runId, test, events } = v;
  const steps = events?.timeline.steps ?? [];
  const selectedIndex = v.step !== undefined && steps.some((s) => s.index === v.step) ? v.step : (events ? defaultStep(events.timeline) : undefined);
  const selected = steps.find((s) => s.index === selectedIndex);
  // Links within a retried test name the attempt, so they stay on it.
  const attempt = (v.attempts?.length ?? 0) > 1 ? v.attempt : undefined;
  const messages = [test.message, ...test.flakyFailures.map((m, i) => `Attempt ${i + 1}: ${m}`)].filter((m) => m !== '');
  return h(doc, 'main', { class: 'page report-page' },
    header(doc, { href: runRoute(runId), label: 'Back to run' }, v.suiteName || 'Run', test.name, test.file ?? '', test.status),
    h(doc, 'section', { class: 'detail-meta' },
      metaCard(doc, 'Status', statusLabel(test.status) + (test.type ? ` (${test.type})` : '')),
      metaCard(doc, 'Duration', formatDuration(test.durationMs)),
      metaCard(doc, 'Steps', `${steps.length} recorded`),
      metaCard(doc, 'File', test.file ?? 'NA')),
    messages.length ? h(doc, 'section', { class: `analysis-card ${statusTone(test.status)}` }, ...messages.map((m) => h(doc, 'p', { class: 'analysis-copy' }, m))) : null,
    attemptTabs(doc, v),
    events?.badLines ? h(doc, 'div', { class: 'empty-panel' }, `${events.badLines} line(s) of events.jsonl could not be read.`) : null,
    // TODO(appolo-gqi.3): live progress (server-sent events) while the test runs; today a reload shows new steps.
    !events
      ? h(doc, 'div', { class: 'empty-panel' }, v.eventsError !== undefined
        ? `The events of this test could not be loaded: ${v.eventsError}`
        : 'No events were recorded for this test.')
      : h(doc, 'section', { class: 'workspace' },
        shotPanel(doc, runId, events.dir, selected, v.shot, (i) => testRoute(runId, test.id, { attempt, step: selected?.index ?? 0, shot: i })),
        h(doc, 'div', { class: 'tabs-panel' },
          h(doc, 'div', { class: 'timeline-scroll' },
            steps.length === 0 ? h(doc, 'div', { class: 'empty-panel' }, 'No steps were recorded for this test.') : null,
            ...steps.map((s) => stepButton(doc, testRoute(runId, test.id, { attempt, step: s.index }), s, s.index === selectedIndex))))));
}
