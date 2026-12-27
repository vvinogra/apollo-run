/**
 * Host bug report (`export_bug_report`): one Markdown file of what the host session saw, under the
 * workspace's `.apollo/reports/`, never outside it and never over an existing file. It is built
 * from the other host tools, each called as the agent would call it, so it masks what they mask:
 *
 *   - the device (platform, name, id, OS) and the app (id, and the version install_app installed),
 *   - the recorded steps (save_as_test's numbered list, host-record.ts),
 *   - crashes and the app's warning and error lines (`get_app_logs` since the session began: crashes come
 *     from there, so whatever logs does to a crash, symbolication included, the report has too),
 *   - failed requests (status 400 and above, or no response) when the session captures the network,
 *     those set_network_faults made marked as injected, and the fault rules active now,
 *   - the session's screen recordings (host-recording.ts),
 *   - a final screenshot from a fresh observation, saved next to the report as `<name>-final.png`
 *     (left out, with a warning, when observe would not send it: the screen shows a secret value),
 *   - the session as a test (save_as_test's dry run).
 *
 * The whole text goes through the session's scrub once more before it is written. The export is
 * one call of the session (HostSessions.run): the tools it calls run inside it (HostCall.inner), so
 * no other call of the session comes between them. Its observation is not the agent's: the
 * session's last observation and element list (the indices act_on_device takes, `observe_device { changes }`) stay as they were.
 */
import { lstat, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertRealWithin } from '@apollo-run/spec';
import { HostRefusal, type HostCallContext, type HostSession, type HostSessions } from './host.js';
import { recordLine } from './host-record.js';
import { previousElements, restoreElements } from './host-wait.js';
import { makeDirWithin, SECRET_SEEN_WARNING } from './host-recording.js';
import type { FaultSummary } from './host-network-fault.js';
import type { ToolImage } from './registry.js';

/** The reports directory, under the workspace's `.apollo/`. */
export const REPORTS_DIR = 'reports';
/** The app's warning and error lines a report keeps (the last ones). */
export const MAX_REPORT_LOG_LINES = 200;
/** Failed requests a report keeps (the last ones). */
export const MAX_REPORT_REQUESTS = 100;
/** export_bug_report's time limit: it reads the log, the network and the screen in one call. */
export const EXPORT_REPORT_CALL_MS = 180_000;

export interface ExportReportRequest {
  title: string;
  /** Relative to the reports directory, ending in .md (default `<yyyy-mm-dd>-<slug of title>.md`). */
  file?: string;
}

export interface ExportReportResult {
  /** Workspace-relative path of the report. */
  file: string;
  /** Workspace-relative path of the final screenshot, or null when none was saved. */
  screenshot: string | null;
  /** The report's section headings, in order. */
  sections: string[];
  warnings: string[];
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const exists = (file: string): Promise<boolean> => lstat(file).then(() => true, () => false);

/** `title` as a file name part: lower case letters, digits and dashes, at most 60 characters. */
export function slugOf(title: string): string {
  const slug = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return slug || 'report';
}

/** A fenced code block whose fence is longer than any backtick run in `text`. */
export function fenced(text: string, lang = ''): string {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}${lang}\n${text}\n${fence}`;
}

const extOf = (mimeType: string): string => (mimeType === 'image/jpeg' ? '.jpg' : '.png');

/** The session is busy: export_bug_report would be refused part way (its observe), so it is refused first. */
function refuseBusy(session: HostSession): void {
  if (session.busy) throw new HostRefusal(`host session ${session.id} is busy with ${session.calling ?? 'another call'}; wait for it, then export_bug_report`);
}

/**
 * Write the session's report. Refused when `file` is not a relative .md path inside the reports
 * directory, when it or its screenshot exists (the default name takes the first free `-2`, `-3`...,
 * also when another export takes a name meanwhile), when the reports directory leads out of the
 * workspace, and while another call of the session runs. Nothing is made on disk before the
 * session's content is gathered: a refusal part way leaves no directory and no file.
 */
export function exportReport(host: HostSessions, session: HostSession, req: ExportReportRequest, ctx: HostCallContext): Promise<ExportReportResult> {
  refuseBusy(session);
  return host.run(session, ctx, 'export_bug_report', (call) => gather(host, session, req, call.inner(ctx)), EXPORT_REPORT_CALL_MS);
}

/** exportReport's work, inside its call: `ctx` runs the tools it calls inside it. */
async function gather(host: HostSessions, session: HostSession, req: ExportReportRequest, ctx: HostCallContext): Promise<ExportReportResult> {
  const scrub = (text: string): string => session.mask(ctx.redact(text));
  const warnings: string[] = [];
  const title = scrub(req.title.replace(/\s+/g, ' ').trim());
  if (title !== req.title.replace(/\s+/g, ' ').trim()) warnings.push('the title held a secret value and shows ***');
  const workspace = await ctx.workspace();
  const reportsDir = path.join(workspace.apolloDir, REPORTS_DIR);
  const shownDir = path.relative(workspace.root, reportsDir);
  const rel = (abs: string): string => path.relative(workspace.root, abs).split(path.sep).join('/');
  const now = new Date();
  let candidates: string[];
  const base = `${now.toISOString().slice(0, 10)}-${slugOf(title)}`;
  if (req.file !== undefined) {
    const r = req.file.replace(/\\/g, '/');
    if (path.isAbsolute(req.file) || /^[A-Za-z]:/.test(r) || r.split('/').some((seg) => seg === '..' || seg === '' || seg.startsWith('.')) || !/\.md$/i.test(r) || r.includes('#')) {
      throw new HostRefusal(`file "${req.file}" must be a relative .md path inside the reports directory (${shownDir}), without .., #, empty or dot segments`);
    }
    candidates = [r];
  } else {
    candidates = [`${base}.md`, ...Array.from({ length: 98 }, (_, i) => `${base}-${i + 2}.md`)];
  }
  /** The report and screenshot paths of a candidate, checked to stay inside the reports directory and the workspace. */
  const pathsOf = async (r: string): Promise<{ file: string; shot: string }> => {
    const file = path.resolve(reportsDir, r);
    try {
      await assertRealWithin(workspace.root, reportsDir, 'reports directory');
      await assertRealWithin(reportsDir, file, `report file "${r}"`);
      await assertRealWithin(workspace.root, file, `report file "${r}"`);
      await assertRealWithin(reportsDir, file.replace(/\.md$/i, '-final.png'), `screenshot of report file "${r}"`);
    } catch (err) {
      throw new HostRefusal(messageOf(err));
    }
    return { file, shot: file.replace(/\.md$/i, '-final.png') };
  };
  const taken = async ({ file, shot }: { file: string; shot: string }): Promise<boolean> =>
    (await exists(file)) || (await exists(shot)) || (await exists(shot.replace(/\.png$/, '.jpg')));
  // The first free name, checked before anything is gathered or made (taken again at the write).
  let first = -1;
  for (let i = 0; i < candidates.length; i++) {
    if (!(await taken(await pathsOf(candidates[i]!)))) {
      first = i;
      break;
    }
    if (req.file !== undefined) {
      throw new HostRefusal(`${rel(path.resolve(reportsDir, candidates[i]!))} or its screenshot exists; export_bug_report never replaces a file: pick another file`);
    }
  }
  if (first < 0) throw new HostRefusal(`every default report name for this title exists in ${shownDir}; pass file`);

  const sections: string[] = [];
  const parts: string[] = [`# ${title}`, ''];
  const section = (heading: string, body: string): void => {
    sections.push(heading);
    parts.push(`## ${heading}`, '', body, '');
  };

  // Device and app.
  const d = session.device;
  const app = session.appIds[0];
  const version = app !== undefined && session.installed?.appId === app ? session.installed.version : null;
  section(
    'Device and app',
    [
      `- Date: ${now.toISOString()}`,
      `- Device: ${d.name} (${d.platform} ${d.kind}, ${d.osVersion ? `OS ${d.osVersion}, ` : ''}id ${d.id})`,
      `- App: ${app ?? 'none (the session has no app)'}${version ? ` ${version} (installed by install_app)` : ''}`,
      ...(session.env ? [`- Env: ${session.env.name}`] : []),
      `- Session: ${session.id}`,
    ].join('\n'),
  );

  // Recorded steps.
  const dropped = session.recordedCount - session.recorded.length;
  section(
    'Steps',
    session.recorded.length === 0
      ? 'No step was recorded (only act_on_device calls whose device actions all ran are recorded).'
      : `${dropped > 0 ? `(${dropped} earlier steps were dropped: a session keeps the last ${session.recorded.length}.)\n\n` : ''}${session.recorded.map(recordLine).join('\n')}`,
  );

  // Crashes and the app's warning and error lines: `get_app_logs`, since the session began. Its mark for
  // `since: last_read` is the agent's: kept as it was.
  const capture = session.logs;
  if (!capture || capture.unavailable !== undefined) {
    warnings.push(`no device log: ${capture?.unavailable ?? 'no device log capture'}`);
    section('Crashes', 'No device log was captured.');
  } else if (app === undefined) {
    warnings.push('the session has no app: its log lines and crashes are left out');
    section('Crashes', 'Left out: the session has no app, so its crashes and log lines cannot be told from those of other apps.');
  } else {
    const mark = capture.marks.read;
    try {
      const logs = await host.logs(session, { since: 'session', scope: 'app', minLevel: 'warn', maxLines: MAX_REPORT_LOG_LINES }, ctx);
      section('Crashes', logs.crashes.length === 0 ? 'No crash or app-not-responding report in the device log.' : logs.crashes.map((c, i) => crashText(c, i)).join('\n\n'));
      section(
        'Warnings and errors in the log',
        logs.lines.length === 0
          ? `No warning or error line of ${app}.`
          : `${logs.truncated ? `The last ${logs.lines.length} of ${logs.matched} lines.\n\n` : ''}${fenced(logs.lines.join('\n'))}`,
      );
    } catch (err) {
      if (!(err instanceof HostRefusal)) throw err;
      warnings.push(`the device log was not read: ${err.message}`);
    } finally {
      capture.marks.read = mark;
    }
  }

  // Failed requests.
  if (session.network) {
    // Its mark for `since: last_read` is the agent's too.
    const readMark = session.network.readMark;
    try {
      const net = await host.network(session, { since: 'session', failedOnly: true, max: MAX_REPORT_REQUESTS }, ctx);
      if (net.capture !== null) warnings.push(`network capture: ${net.capture}`);
      warnings.push(...net.https);
      section(
        'Failed requests',
        net.requests.length === 0
          ? [`No ${net.https.length > 0 ? 'captured ' : ''}request failed (status 400 and above, or no response).`, ...net.https].join('\n\n')
          : [
              ...net.https.flatMap((note) => [note, '']),
              ...(net.matched > net.requests.length ? [`The last ${net.requests.length} of ${net.matched}.`, ''] : []),
              ...(net.requests.some((r) => r.faulted) ? ['Requests marked "injected" failed because a set_network_faults rule made them fail, not the server.', ''] : []),
              '| Time | Method | URL | Status | ms | Faulted |',
              '| --- | --- | --- | --- | --- | --- |',
              ...net.requests.map(
                (r) =>
                  `| ${r.startedMs ? new Date(r.startedMs).toISOString() : ''} | ${cell(r.method)} | ${cell(r.url)} | ${r.status === 0 ? 'no response' : r.status} | ${r.timeMs} | ${r.faulted ? 'injected by set_network_faults' : ''} |`,
              ),
            ].join('\n'),
      );
      if (net.faults.length > 0) {
        section(
          'Network faults',
          [
            'Fault rules active now (set_network_faults): matching requests fail on purpose.',
            '',
            ...net.faults.map((f) => `- Rule ${f.n}: ${f.method ?? 'any method'} matching ${inline(f.match)}: ${faultEffect(f)}`),
          ].join('\n'),
        );
      }
    } catch (err) {
      if (!(err instanceof HostRefusal)) throw err;
      warnings.push(`the network capture was not read: ${err.message}`);
    } finally {
      session.network.readMark = readMark;
    }
  }

  // The final screen, from a fresh observation (before the recordings are listed: a recording
  // still running sees it too): its screenshot only when observe would send it.
  // Not the agent's observation: its last one and element list are put back.
  const got: { image?: ToolImage } = {};
  const last = session.last;
  const lines = previousElements(session);
  let observed: Awaited<ReturnType<HostSessions['observe']>>;
  try {
    observed = await host.observe(session, true, { ...ctx, attachImage: (img) => void (got.image = img) });
  } finally {
    session.last = last;
    restoreElements(session, lines);
  }
  const image = got.image;

  // Recordings.
  const recs = session.recordings;
  if (recs && (recs.done.length > 0 || recs.current)) {
    const unmasked = (seen: boolean): string => (seen ? '; unmasked video: a secret value was on screen' : '');
    for (const r of recs.done) if (r.secretSeen) warnings.push(`recording ${r.file}: ${SECRET_SEEN_WARNING}`);
    if (recs.current?.secretSeen) warnings.push(`recording ${recs.current.rel}: ${SECRET_SEEN_WARNING}`);
    section(
      'Recordings',
      [
        'Videos are not masked: whatever the screen showed while recording is in them. Review them before sharing.',
        '',
        ...recs.done.map((r) => `- ${r.file} (${Math.round(r.durationMs / 1000)} s, stopped by ${r.stoppedBy}${r.problem ? `; ${r.problem}` : ''}${unmasked(r.secretSeen)})`),
        ...(recs.current ? [`- ${recs.current.rel} (still recording${unmasked(recs.current.secretSeen)})`] : []),
      ].join('\n'),
    );
  }

  // The final screen's section: its image link is set once the file's name is known (the write).
  let finalLine = -1;
  if (image) {
    sections.push('Final screen');
    parts.push('## Final screen', '');
    finalLine = parts.length;
    parts.push('', '');
  } else {
    warnings.push(`no final screenshot: ${observed.screenshot?.note ?? 'none was taken'}`);
    section('Final screen', `No screenshot (${observed.screenshot?.note ?? 'none was taken'}). Foreground app: ${observed.observation.foregroundApp}`);
  }

  // The session as a test: save_as_test's dry run.
  if (session.recorded.length > 0) {
    try {
      const test = await host.saveAsTest(session, { name: req.title, file: `${req.file !== undefined ? path.basename(candidates[0]!).replace(/\.md$/i, '') : base}.yaml`, dryRun: true }, ctx);
      warnings.push(...test.warnings.map((w) => `test: ${w}`));
      section('Test', `Save it with save_as_test, or copy it into the tests directory.\n\n${fenced(test.yaml.trimEnd(), 'yaml')}`);
    } catch (err) {
      if (!(err instanceof HostRefusal)) throw err;
      warnings.push(`no test YAML: ${err.message}`);
    }
  }

  // The write: the first free name from `first`; a name another export took meanwhile moves the
  // default name on to the next one, and refuses a given one.
  for (let i = first; i < candidates.length; i++) {
    // Containment is checked before the directory is made (on its nearest existing parent), and
    // again on the report and screenshot paths right before they are written.
    await pathsOf(candidates[i]!);
    await makeDirWithin(workspace.root, path.dirname(path.resolve(reportsDir, candidates[i]!)), `report file "${candidates[i]}"`);
    const { file: f, shot: s } = await pathsOf(candidates[i]!);
    const png = image ? s.replace(/\.png$/, extOf(image.mimeType)) : undefined;
    if (finalLine >= 0 && png) parts[finalLine] = `![Final screen](${encodeURI(path.basename(png))})\n\nForeground app: ${observed.observation.foregroundApp}`;
    const markdown = scrub(parts.join('\n'));
    let wrote: string | undefined;
    try {
      if (image && png) {
        await writeFile(png, image.data, { flag: 'wx' });
        wrote = png;
      }
      await writeFile(f, markdown, { flag: 'wx' });
      return { file: rel(f), screenshot: png ? rel(png) : null, sections, warnings: warnings.map(scrub) };
    } catch (err) {
      if (wrote) await rm(wrote, { force: true }).catch(() => undefined);
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (req.file !== undefined) throw new HostRefusal(`${rel(f)} or its screenshot exists; export_bug_report never replaces a file: pick another file`);
    }
  }
  throw new HostRefusal(`every default report name for this title exists in ${shownDir}; pass file`);
}

/** One crash of `get_app_logs`, with its note (how to add symbols) when it has one. */
function crashText(crash: { text: string }, i: number): string {
  const note = (crash as { note?: unknown }).note;
  return `### Crash ${i + 1}\n\n${fenced(crash.text)}${typeof note === 'string' && note.trim() ? `\n\n${note.trim()}` : ''}`;
}

/** What a fault rule does to the requests it matches. */
function faultEffect(f: FaultSummary): string {
  const does = [
    ...(f.delayMs !== null ? [`delayed ${f.delayMs} ms`] : []),
    ...(f.drop ? ['connection dropped'] : []),
    ...(f.status !== null ? [`status ${f.status}`] : []),
    ...(f.bodyBytes !== null ? [`body replaced (${f.bodyBytes} bytes, ${f.contentType ?? 'text/plain'})`] : []),
  ];
  return does.join(', ') || 'passed through';
}

/** Inline code for `text` (its backticks kept out of the fence). */
const inline = (text: string): string => {
  const flat = text.replace(/[\r\n]+/g, ' ');
  const longest = Math.max(0, ...[...flat.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${/^`|`$/.test(flat) ? ` ${flat} ` : flat}${fence}`;
};

/** A table cell: no pipe or line break. */
const cell = (text: string): string => text.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ');
