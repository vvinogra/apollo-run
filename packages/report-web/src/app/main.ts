// Browser entry of the report viewer: reads the hash route, fetches the run's files from the local
// report server (same origin, session cookie) and renders a view. Loaded as
// <script type="module" src="/app/main.js">; no inline script, so the CSP can forbid them.
// A run with no summary.json yet is in progress: its views come from `/api/progress` and follow
// its event stream (`/api/events`, server-sent events), re-rendering in place as steps finish.
import {
  SUMMARY_FILE,
  attemptDir,
  attemptEventsPath,
  buildTimeline,
  fileUrl,
  findReportedAttempt,
  liveAttempts,
  liveSummaryTest,
  liveUrl,
  parseJsonl,
  parseLiveEvent,
  parseProgress,
  parseRoute,
  parseRunList,
  parseSummary,
  progressUrl,
  testAttempts,
  type Attempt,
  type RunListEntry,
  type RunProgress,
  type RunSummary,
  type TestTimeline,
} from './model.js';
import { renderLiveRun, renderMessage, renderRun, renderRunList, renderTest, type TestViewInput } from './views.js';

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function get(url: string): Promise<Response> {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
  if (!res.ok) throw new HttpError(res.status, `${url}: ${res.status} ${res.statusText}`);
  return res;
}

/** One promise per key; a rejected one is dropped so the next view tries again. */
function cached<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let p = cache.get(key);
  if (!p) {
    p = load();
    p.catch(() => cache.delete(key));
    cache.set(key, p);
  }
  return p;
}

// Artifacts of a finished run do not change, so a page load fetches each file once. For a run in
// progress, the stream's events drop what changed (onLiveEvent).
const texts = new Map<string, Promise<string>>();
const getText = (url: string): Promise<string> => cached(texts, url, () => get(url).then((r) => r.text()));

interface LoadedEvents {
  timeline: TestTimeline;
  badLines: number;
}
const events = new Map<string, Promise<LoadedEvents>>();
/**
 * An attempt's events.jsonl, parsed once (picking the reported attempt reads it too). `partial`:
 * the run is in progress, so a last line without its newline is still being written and is left out.
 */
function getEvents(runId: string, a: Attempt, partial = false): Promise<LoadedEvents> {
  const url = fileUrl(runId, a.events);
  return cached(events, url, async () => {
    const { records, badLines } = parseJsonl(await (await get(url)).text(), { partial });
    return { timeline: buildTimeline(records), badLines };
  });
}

const progress = new Map<string, Promise<RunProgress>>();
function getProgress(runId: string): Promise<RunProgress> {
  return cached(progress, runId, async () => {
    const p = parseProgress(await (await get(progressUrl(runId))).json());
    if (!p) throw new Error(`the progress of run ${runId} could not be read`);
    return p;
  });
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * Runs seen in progress (the run list's `inProgress`, or a summary.json that was not there): their
 * views ask `/api/progress` first, which says when summary.json is there, instead of fetching a
 * summary.json that is not there yet on every update.
 */
const inProgress = new Set<string>();

async function loadRuns(): Promise<RunListEntry[]> {
  const runs = parseRunList(await (await get('/api/runs')).json());
  for (const r of runs) {
    if (r.inProgress) inProgress.add(r.id);
    else inProgress.delete(r.id);
  }
  return runs;
}

async function loadSummary(runId: string): Promise<RunSummary> {
  const summary = parseSummary(JSON.parse(await getText(fileUrl(runId, SUMMARY_FILE))));
  if (!summary) throw new Error(`${SUMMARY_FILE} of run ${runId} is not a summary appolo-run wrote`);
  return summary;
}

/** The run's summary, or its progress when it has no summary.json yet (in progress). */
async function loadRun(runId: string): Promise<{ summary: RunSummary } | { progress: RunProgress }> {
  if (!inProgress.has(runId)) {
    try {
      return { summary: await loadSummary(runId) };
    } catch (err) {
      if (!(err instanceof HttpError && err.status === 404)) throw err;
    }
  }
  const p = await getProgress(runId);
  if (!p.complete) {
    inProgress.add(runId);
    return { progress: p };
  }
  // Written in between: show the finished run.
  inProgress.delete(runId);
  return { summary: await loadSummary(runId) };
}

// ---- Following a run in progress ----

interface Feed {
  runId: string;
  source: EventSource;
  /** Set while waiting to open the stream again after the server closed it (or refused it: 503). */
  retry?: ReturnType<typeof setTimeout>;
}

let feed: Feed | undefined;
let feedState: { state: string; text: string } = { state: 'connecting', text: 'Live' };
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
/** Events that arrive close together make one refresh. */
const REFRESH_DELAY_MS = 200;
/** How long to wait before opening a stream the server closed or refused. */
const REOPEN_DELAY_MS = 5000;

function showFeedState(state: string, text: string): void {
  feedState = { state, text };
  for (const el of document.querySelectorAll('.live-indicator')) {
    el.textContent = text;
    el.setAttribute('data-state', state);
  }
}

function scheduleRefresh(): void {
  if (refreshTimer !== undefined || !root) return;
  const el = root;
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void show(el, true);
  }, REFRESH_DELAY_MS);
}

function unfollow(): void {
  if (!feed) return;
  feed.source.close();
  clearTimeout(feed.retry);
  feed = undefined;
}

/** Drop what an event says changed, then re-render the page in place. */
function onLiveEvent(runId: string, type: string, data: string): void {
  const e = parseLiveEvent(type, data);
  if (!e) return;
  progress.delete(runId);
  if (e.event === 'run-updated') {
    texts.delete(fileUrl(runId, SUMMARY_FILE));
    if (e.data.complete) {
      // Done: every file is final now. Load them again once, and stop following.
      texts.clear();
      events.clear();
      unfollow();
    }
  } else {
    try {
      events.delete(fileUrl(runId, attemptEventsPath(e.data.testId, e.data.attempt)));
    } catch {
      return;
    }
  }
  scheduleRefresh();
}

/** Follow `runId`'s event stream, keep following it, or (undefined) stop following. */
function follow(runId: string | undefined): void {
  if (feed?.runId === runId) return;
  unfollow();
  if (runId === undefined) return;
  // Same origin: EventSource sends the session cookie, so no token goes in the URL.
  const source = new EventSource(liveUrl(runId));
  const mine: Feed = { runId, source };
  feed = mine;
  showFeedState('connecting', 'Live');
  for (const type of ['run-updated', 'test-progress']) {
    source.addEventListener(type, (ev) => onLiveEvent(runId, type, (ev as MessageEvent<string>).data));
  }
  source.addEventListener('open', () => showFeedState('open', 'Live'));
  source.addEventListener('error', () => {
    if (source.readyState !== EventSource.CLOSED) {
      showFeedState('reconnecting', 'Reconnecting…');
      return;
    }
    // Refused (503: too many streams) or gone for good: try again later, and refresh then.
    showFeedState('offline', 'Offline');
    clearTimeout(mine.retry);
    mine.retry = setTimeout(() => {
      if (feed !== mine) return;
      unfollow();
      follow(runId);
      progress.delete(runId);
      scheduleRefresh();
    }, REOPEN_DELAY_MS);
  });
}

// ---- Views ----

let generation = 0;

/** Render the route's view. `refresh`: the same page again, after live events: keep the scroll positions. */
async function show(root: HTMLElement, refresh = false): Promise<void> {
  const mine = ++generation;
  const route = parseRoute(location.hash);
  let view: HTMLElement;
  /** The run in progress this view follows. */
  let liveRun: string | undefined;
  try {
    if (route.view === 'runs') {
      view = renderRunList(document, await loadRuns());
      document.title = 'appolo report';
    } else if (route.view === 'run') {
      const run = await loadRun(route.runId);
      if ('summary' in run) {
        view = renderRun(document, route.runId, run.summary);
        document.title = `${run.summary.suiteName} · appolo report`;
      } else {
        liveRun = route.runId;
        view = renderLiveRun(document, route.runId, run.progress);
        document.title = 'Run in progress · appolo report';
      }
    } else if (route.view === 'test') {
      const runId = route.runId;
      const run = await loadRun(runId);
      if ('progress' in run) {
        liveRun = runId;
        const t = run.progress.tests.find((x) => x.id === route.testId);
        if (!t) {
          view = renderMessage(document, `Test ${route.testId} has not started yet. This page updates when it does.`, true);
        } else {
          const attempts = liveAttempts(t);
          // The latest attempt unless the route names one.
          const shown = route.attempt === undefined ? attempts[attempts.length - 1] : attempts.find((a) => a.n === route.attempt);
          const input: TestViewInput = { runId, suiteName: '', test: liveSummaryTest(t), attempts, attempt: route.attempt ?? shown?.n, step: route.step, shot: route.shot, live: true };
          try {
            if (!shown) throw new Error(`this test has no attempt ${route.attempt} yet`);
            input.events = { ...(await getEvents(runId, shown, true)), dir: attemptDir(shown) };
          } catch (err) {
            input.eventsError = errorText(err);
          }
          view = renderTest(document, input);
        }
        document.title = `${route.testId} · appolo report`;
      } else {
        const summary = run.summary;
        const test = summary.tests.find((t) => t.id === route.testId);
        if (!test) throw new Error(`run ${route.runId} has no test ${route.testId}`);
        const attempts = testAttempts(test);
        const input: TestViewInput = { runId, suiteName: summary.suiteName, test, attempts, step: route.step, shot: route.shot };
        if (attempts.length > 0) {
          const reported = await findReportedAttempt(test.status, attempts, async (a) => (await getEvents(runId, a)).timeline.result?.status);
          const shown = route.attempt === undefined ? reported : attempts.find((a) => a.n === route.attempt);
          input.attempt = route.attempt ?? shown?.n;
          input.reportedAttempt = reported?.n;
          // The test view still shows the summary's result and the attempt tabs when the events do not load.
          try {
            if (!shown) throw new Error(`this test has no attempt ${route.attempt}`);
            input.events = { ...(await getEvents(runId, shown)), dir: attemptDir(shown) };
          } catch (err) {
            input.eventsError = errorText(err);
          }
        }
        view = renderTest(document, input);
        document.title = `${test.name} · appolo report`;
      }
    } else {
      view = renderMessage(document, 'Page not found.');
    }
  } catch (err) {
    view = renderMessage(document, `Could not load the report: ${errorText(err)}`);
  }
  if (mine !== generation) return;
  follow(liveRun);
  const before = root.querySelector('.timeline-scroll')?.scrollTop;
  const selectedBefore = root.querySelector('.step-button.is-selected')?.getAttribute('data-step-index');
  root.replaceChildren(view);
  if (liveRun !== undefined) showFeedState(feedState.state, feedState.text);
  const selected = view.querySelector('.step-button.is-selected');
  const timeline = view.querySelector('.timeline-scroll');
  if (refresh && timeline && before !== undefined) timeline.scrollTop = before;
  // A refresh scrolls only when the selected step changed (the running one moved on); a new page always.
  if (!refresh || selected?.getAttribute('data-step-index') !== selectedBefore) selected?.scrollIntoView({ block: 'nearest' });
}

const root = document.getElementById('app');
if (root) {
  window.addEventListener('hashchange', () => void show(root));
  void show(root);
}
