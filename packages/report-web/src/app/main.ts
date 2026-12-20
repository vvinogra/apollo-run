// Browser entry of the report viewer: reads the hash route, fetches the run's files from the local
// report server (same origin, session cookie) and renders a view. Loaded as
// <script type="module" src="/app/main.js">; no inline script, so the CSP can forbid them.
// A run with no summary.json yet is in progress: its views come from `/api/progress` and follow
// its event stream (`/api/events`, server-sent events, through LiveFeed), re-rendering in place as
// steps finish, each attempt's events.jsonl fetched a byte range at a time (EventsTail). One that
// stopped writing (unfinished) is shown the same way, without following it, and asked about again
// every minute while the tab is visible (RefreshController): written to again, it is followed
// again. A load the server cannot answer for now is tried again, later each time. A test view with
// a recording plays it in step with the steps (attachVideo, VideoSync).
import { EventsTail, type RangeGet } from './events-tail.js';
import { LiveFeed, type FeedState } from './live-feed.js';
import {
  SUMMARY_FILE,
  attemptDir,
  attemptEventsPath,
  buildTimeline,
  fileUrl,
  findReportedAttempt,
  isRunningSummary,
  liveAttempts,
  liveSummaryTest,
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
import { RefreshController } from './refresh-controller.js';
import { VideoSync } from './video-sync.js';
import { renderLiveRun, renderMessage, renderRun, renderRunList, renderTest, type TestViewInput } from './views.js';

class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** The server could not be reached (fetch rejected). */
class Unreachable extends Error {}

async function get(url: string): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
  } catch (err) {
    throw new Unreachable(`${url}: ${errorText(err)}`);
  }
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

/** `fetch` for EventsTail: 200, 206 and 416 come back, other statuses throw as `get` does. */
const rangeGet: RangeGet = async (url, headers) => {
  let res: Response;
  try {
    res = await fetch(url, { headers: { Accept: 'application/x-ndjson', ...headers }, credentials: 'same-origin' });
  } catch (err) {
    throw new Unreachable(`${url}: ${errorText(err)}`);
  }
  if (!res.ok && res.status !== 416) {
    void res.body?.cancel();
    throw new HttpError(res.status, `${url}: ${res.status} ${res.statusText}`);
  }
  return {
    status: res.status,
    header: (name) => res.headers.get(name),
    bytes: async () => new Uint8Array(await res.arrayBuffer()),
    discard: () => void res.body?.cancel(),
  };
};

/** The events.jsonl of attempts of runs in progress, read so far; the oldest is dropped past MAX_TAILS. */
const tails = new Map<string, EventsTail>();
const MAX_TAILS = 32;

/**
 * An attempt's events.jsonl, parsed once (picking the reported attempt reads it too). `partial`:
 * the run is in progress, so the file is followed with an EventsTail: a later load (after its
 * cache entry was dropped by an event) fetches only what was appended, and a last line without
 * its newline is still being written and is left out.
 */
function getEvents(runId: string, a: Attempt, partial = false): Promise<LoadedEvents> {
  const url = fileUrl(runId, a.events);
  return cached(events, url, async () => {
    if (!partial) {
      tails.delete(url);
      const { records, badLines } = parseJsonl(await (await get(url)).text());
      return { timeline: buildTimeline(records), badLines };
    }
    let tail = tails.get(url);
    if (!tail) {
      tail = new EventsTail(url, rangeGet);
      tails.set(url, tail);
      for (const old of tails.keys()) {
        if (tails.size <= MAX_TAILS) break;
        tails.delete(old);
      }
    }
    const { records, badLines } = await tail.update();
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
 * Runs seen without a summary.json (the run list's `inProgress` or `unfinished`, or a summary.json
 * that was not there): their views ask `/api/progress` first, which says when summary.json is
 * there, instead of fetching a summary.json that is not there yet on every update.
 */
const noSummary = new Set<string>();

async function loadRuns(): Promise<RunListEntry[]> {
  const runs = parseRunList(await (await get('/api/runs')).json());
  for (const r of runs) {
    if (r.inProgress || r.unfinished) noSummary.add(r.id);
    else noSummary.delete(r.id);
  }
  return runs;
}

/** The summary.json fetched says its run is still going (isRunningSummary): the run is shown from its progress. */
class StillRunning extends Error {}

async function loadSummary(runId: string): Promise<RunSummary> {
  const value: unknown = JSON.parse(await getText(fileUrl(runId, SUMMARY_FILE)));
  if (isRunningSummary(value)) {
    // Not kept: the next one fetched may be the final one.
    texts.delete(fileUrl(runId, SUMMARY_FILE));
    throw new StillRunning(`${SUMMARY_FILE} of run ${runId} was written while the run was still going`);
  }
  const summary = parseSummary(value);
  if (!summary) throw new Error(`${SUMMARY_FILE} of run ${runId} is not a summary apollo-run wrote`);
  return summary;
}

/** The run's summary, or its progress when it has no summary.json yet (in progress). */
async function loadRun(runId: string): Promise<{ summary: RunSummary } | { progress: RunProgress }> {
  if (!noSummary.has(runId)) {
    try {
      return { summary: await loadSummary(runId) };
    } catch (err) {
      if (!(err instanceof StillRunning) && !(err instanceof HttpError && err.status === 404)) throw err;
    }
  }
  const p = await getProgress(runId);
  if (!p.complete) {
    noSummary.add(runId);
    return { progress: p };
  }
  // Written in between: show the finished run.
  noSummary.delete(runId);
  return { summary: await loadSummary(runId) };
}

// ---- Following a run in progress ----

let feedState: { state: FeedState; text: string } = { state: 'connecting', text: 'Live' };

function showFeedState(state: FeedState, text: string): void {
  feedState = { state, text };
  for (const el of document.querySelectorAll('.live-indicator')) {
    el.textContent = text;
    el.setAttribute('data-state', state);
  }
}

/** Busy (503: too many looks at once) or not reachable: worth trying again, unlike a 4xx or a file that cannot be read. */
const isTransient = (err: unknown): boolean => (err instanceof HttpError && err.status === 503) || err instanceof Unreachable;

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
      tails.clear();
      feed.follow(undefined);
    } else if (e.data.unfinished) {
      // Stopped writing: nothing more will come. If it is written again, it may be a new run in
      // the same dir: read its files whole.
      events.clear();
      tails.clear();
      feed.follow(undefined);
    }
  } else {
    try {
      events.delete(fileUrl(runId, attemptEventsPath(e.data.testId, e.data.attempt)));
    } catch {
      return;
    }
  }
  refresher.soon();
}

const timers = {
  setTimeout: (fn: () => void, ms: number): unknown => setTimeout(fn, ms),
  clearTimeout: (h: unknown): void => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const refresher = new RefreshController(
  { document, ...timers },
  {
    load: () => {
      if (root) void show(root, true);
    },
    // Asked again: what /api/progress says now, not what it said a minute ago.
    recheck: (runId) => progress.delete(runId),
  },
);

const locks = typeof navigator !== 'undefined' && 'locks' in navigator ? navigator.locks : undefined;
const feed = new LiveFeed(
  {
    // Same origin: EventSource sends the session cookie, so no token goes in the URL.
    eventSource: (url) => new EventSource(url),
    status: async (url) => {
      const res = await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
      void res.body?.cancel();
      return res.status;
    },
    document,
    ...timers,
    ...(locks && typeof BroadcastChannel === 'function' ? { locks, channel: (name: string) => new BroadcastChannel(name) } : {}),
  },
  {
    onEvent: onLiveEvent,
    onState: showFeedState,
    onRefresh: (runId) => {
      progress.delete(runId);
      events.clear();
      refresher.soon();
    },
  },
);

// ---- The video panel ----

/** The video shown, its controller and what it shows (the video and the step it was opened at). */
let player: { sync: VideoSync; media: Element; key: string } | undefined;

/** Mark the step being played (VideoSync reports it as the video plays or is moved). */
function highlight(index: number | undefined): void {
  for (const el of document.querySelectorAll('.step-button.is-playing')) el.classList.remove('is-playing');
  if (index !== undefined) document.querySelector(`.step-button[data-step-index="${index}"]`)?.classList.add('is-playing');
}

/**
 * Wire the view's video, before the view replaces the page: a page showing the same video from
 * the same step (a refresh after live events) gets the player already there, moved into the new
 * view, so it keeps playing; any other gets a new VideoSync, which seeks to the step.
 */
function attachVideo(view: HTMLElement): void {
  const video = view.querySelector<HTMLVideoElement>('video.step-video');
  const media = video?.closest('.media-shell') ?? undefined;
  const key = video ? `${video.getAttribute('src') ?? ''} ${video.getAttribute('data-step-at') ?? ''}` : undefined;
  if (player && media && key === player.key && player.media.isConnected) {
    media.replaceWith(player.media);
    return;
  }
  player?.sync.dispose();
  player = undefined;
  if (!video || !media || key === undefined) return;
  /** A time attribute (ms), when it is a number. */
  const time = (el: Element, name: string): number | undefined => {
    const raw = el.getAttribute(name);
    const n = raw === null || raw === '' ? Number.NaN : Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };
  const steps = [...view.querySelectorAll('.step-button[data-step-at]')]
    .map((el) => ({ index: Number(el.getAttribute('data-step-index')), startedAt: time(el, 'data-step-at') }))
    .filter((m): m is { index: number; startedAt: number } => Number.isSafeInteger(m.index) && m.startedAt !== undefined);
  const startRequestedAt = time(video, 'data-start-requested-at');
  const startedAt = time(video, 'data-started-at') ?? 0;
  const stopRequestedAt = time(video, 'data-stop-requested-at');
  const overlay = media.querySelector<HTMLElement>('.video-overlay') ?? { hidden: true };
  const sync = new VideoSync(video, overlay, timers, {
    timing: {
      ...(startRequestedAt !== undefined ? { startRequestedAt } : {}),
      startedAt,
      ...(stopRequestedAt !== undefined ? { stopRequestedAt } : {}),
    },
    stepAt: time(video, 'data-step-at'),
    steps,
    onStep: highlight,
  });
  player = { sync, media, key };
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
  /** The run that stopped writing this view shows: asked about again now and then. */
  let unfinishedRun: string | undefined;
  /** The view was loaded (not a message about an error). */
  let loaded = true;
  try {
    if (route.view === 'runs') {
      view = renderRunList(document, await loadRuns());
      document.title = 'apollo report';
    } else if (route.view === 'run') {
      const run = await loadRun(route.runId);
      if ('summary' in run) {
        view = renderRun(document, route.runId, run.summary);
        document.title = `${run.summary.suiteName} · apollo report`;
      } else {
        if (run.progress.unfinished) unfinishedRun = route.runId;
        else liveRun = route.runId;
        view = renderLiveRun(document, route.runId, run.progress);
        document.title = `${run.progress.unfinished ? 'Unfinished run' : 'Run in progress'} · apollo report`;
      }
    } else if (route.view === 'test') {
      const runId = route.runId;
      const run = await loadRun(runId);
      if ('progress' in run) {
        const stopped = run.progress.unfinished;
        if (stopped) unfinishedRun = runId;
        else liveRun = runId;
        const t = run.progress.tests.find((x) => x.id === route.testId);
        if (!t) {
          view = stopped
            ? renderMessage(document, `Test ${route.testId} did not start before the run stopped.`)
            : renderMessage(document, `Test ${route.testId} has not started yet. This page updates when it does.`, true);
        } else {
          const attempts = liveAttempts(t);
          // The latest attempt unless the route names one.
          const shown = route.attempt === undefined ? attempts[attempts.length - 1] : attempts.find((a) => a.n === route.attempt);
          const input: TestViewInput = { runId, suiteName: '', test: liveSummaryTest(t), attempts, attempt: route.attempt ?? shown?.n, step: route.step, shot: route.shot, live: true, unfinished: stopped };
          try {
            if (!shown) throw new Error(`this test has no attempt ${route.attempt} yet`);
            input.events = { ...(await getEvents(runId, shown, true)), dir: attemptDir(shown) };
          } catch (err) {
            input.eventsError = errorText(err);
          }
          view = renderTest(document, input);
        }
        document.title = `${route.testId} · apollo report`;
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
        document.title = `${test.name} · apollo report`;
      }
    } else {
      view = renderMessage(document, 'Page not found.');
    }
  } catch (err) {
    if (mine !== generation) return;
    loaded = false;
    // Busy (503) or not reachable: tried again, later each time. A page refreshed meanwhile keeps
    // what it shows, and its stream; a first load says it is waiting.
    const next = refresher.failed(isTransient(err), refresh);
    if (next.show === 'keep') return;
    view =
      next.show === 'retrying'
        ? renderMessage(document, `The report server is busy or cannot be reached (${errorText(err)}). Trying again in ${Math.ceil(next.retryInMs / 1000)} s…`)
        : renderMessage(document, `Could not load the report: ${errorText(err)}`);
  }
  if (mine !== generation) return;
  if (loaded) refresher.loaded(unfinishedRun);
  feed.follow(liveRun);
  const before = root.querySelector('.timeline-scroll')?.scrollTop;
  const selectedBefore = root.querySelector('.step-button.is-selected')?.getAttribute('data-step-index');
  attachVideo(view);
  root.replaceChildren(view);
  player?.sync.announce();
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
