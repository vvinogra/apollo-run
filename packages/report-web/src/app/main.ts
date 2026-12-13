// Browser entry of the report viewer: reads the hash route, fetches the run's files from the local
// report server (same origin, session cookie) and renders a view. Loaded as
// <script type="module" src="/app/main.js">; no inline script, so the CSP can forbid them.
import {
  EVENTS_FILE,
  SUMMARY_FILE,
  buildTimeline,
  eventsPath,
  fileUrl,
  parseJsonl,
  parseRoute,
  parseSummary,
  type RunListEntry,
  type RunSummary,
} from './model.js';
import { renderMessage, renderRun, renderRunList, renderTest, type TestViewInput } from './views.js';

async function get(url: string): Promise<Response> {
  const res = await fetch(url, { headers: { Accept: 'application/json' }, credentials: 'same-origin' });
  if (!res.ok) throw new Error(`${url}: ${res.status} ${res.statusText}`);
  return res;
}

// Artifacts of a finished run do not change, so a page load fetches each file once.
// TODO(appolo-gqi.3): drop cached files of a run that is still in progress when an SSE update arrives.
const texts = new Map<string, Promise<string>>();
function getText(url: string): Promise<string> {
  let p = texts.get(url);
  if (!p) {
    p = get(url).then((r) => r.text());
    p.catch(() => texts.delete(url));
    texts.set(url, p);
  }
  return p;
}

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
      const input: TestViewInput = { runId: route.runId, suiteName: summary.suiteName, test, step: route.step, shot: route.shot };
      const rel = eventsPath(test);
      if (rel) {
        const { records, badLines } = parseJsonl(await getText(fileUrl(route.runId, rel)));
        input.events = { timeline: buildTimeline(records), dir: rel.slice(0, -(EVENTS_FILE.length + 1)), badLines };
      }
      view = renderTest(document, input);
      document.title = `${test.name} · appolo report`;
    } else {
      view = renderMessage(document, 'Page not found.');
    }
  } catch (err) {
    view = renderMessage(document, `Could not load the report: ${err instanceof Error ? err.message : String(err)}`);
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
