// Browser entry of the report viewer: reads the hash route, fetches the run's files from the local
// report server (same origin, session cookie) and renders a view. Loaded as
// <script type="module" src="/app/main.js">; no inline script, so the CSP can forbid them.
import {
  SUMMARY_FILE,
  attemptDir,
  buildTimeline,
  fileUrl,
  findReportedAttempt,
  parseJsonl,
  parseRoute,
  parseSummary,
  testAttempts,
  type Attempt,
  type RunListEntry,
  type RunSummary,
  type TestTimeline,
} from './model.js';
import { renderMessage, renderRun, renderRunList, renderTest, type TestViewInput } from './views.js';

async function get(url: string): Promise<Response> {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
  if (!res.ok) throw new Error(`${url}: ${res.status} ${res.statusText}`);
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

// Artifacts of a finished run do not change, so a page load fetches each file once.
// TODO(appolo-gqi.3): drop cached files of a run that is still in progress when an SSE update arrives.
const texts = new Map<string, Promise<string>>();
const getText = (url: string): Promise<string> => cached(texts, url, () => get(url).then((r) => r.text()));

interface LoadedEvents {
  timeline: TestTimeline;
  badLines: number;
}
const events = new Map<string, Promise<LoadedEvents>>();
/** An attempt's events.jsonl, parsed once (picking the reported attempt reads it too). */
function getEvents(runId: string, a: Attempt): Promise<LoadedEvents> {
  const url = fileUrl(runId, a.events);
  return cached(events, url, async () => {
    const { records, badLines } = parseJsonl(await (await get(url)).text());
    return { timeline: buildTimeline(records), badLines };
  });
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function loadRuns(): Promise<RunListEntry[]> {
  const body = (await (await get('/api/runs')).json()) as { runs?: RunListEntry[] };
  return Array.isArray(body.runs) ? body.runs : [];
}

async function loadSummary(runId: string): Promise<RunSummary> {
  const summary = parseSummary(JSON.parse(await getText(fileUrl(runId, SUMMARY_FILE))));
  if (!summary) throw new Error(`${SUMMARY_FILE} of run ${runId} is not a summary appolo-run wrote`);
  return summary;
}

let generation = 0;

async function show(root: HTMLElement): Promise<void> {
  const mine = ++generation;
  const route = parseRoute(location.hash);
  let view: HTMLElement;
  try {
    if (route.view === 'runs') {
      view = renderRunList(document, await loadRuns());
      document.title = 'appolo report';
    } else if (route.view === 'run') {
      const summary = await loadSummary(route.runId);
      view = renderRun(document, route.runId, summary);
      document.title = `${summary.suiteName} · appolo report`;
    } else if (route.view === 'test') {
      const summary = await loadSummary(route.runId);
      const test = summary.tests.find((t) => t.id === route.testId);
      if (!test) throw new Error(`run ${route.runId} has no test ${route.testId}`);
      const attempts = testAttempts(test);
      const runId = route.runId;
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
    } else {
      view = renderMessage(document, 'Page not found.');
    }
  } catch (err) {
    view = renderMessage(document, `Could not load the report: ${errorText(err)}`);
  }
  if (mine !== generation) return;
  root.replaceChildren(view);
  view.querySelector('.step-button.is-selected')?.scrollIntoView({ block: 'nearest' });
}

const root = document.getElementById('app');
if (root) {
  window.addEventListener('hashchange', () => void show(root));
  void show(root);
}
