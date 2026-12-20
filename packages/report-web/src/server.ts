// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by apollo-run.
// Source: packages/cli/src/reportServer.ts (routes, static app serving), src/reportArtifactStream.ts
// (artifact serving, realpath containment) and src/contentTypes.ts.
// Changes: one function serves one artifacts dir, read-only; it binds loopback only and needs the
// per-session token (@apollo-run/security createLocalAuth/listenLocal); artifact paths are decoded per
// segment, `.`/`..`/dot-file segments refused, and opened through openInside (safeJoin plus
// O_NOFOLLOW), so neither `..` (plain or encoded) nor a symlink leaves the dir (finalrun #129); only
// allowlisted artifact types are served, never HTML, SVG or scripts; error pages carry no paths;
// every response has a Content-Security-Policy (Trusted Types required); files are opened
// non-blocking (a FIFO is refused, not waited on) and exactly the stat'ed size is sent, the
// connection closed when the file shrank; one byte range per request (206, 416), so a browser can
// seek in a recording; hash routes instead of an SPA fallback; live progress of a run still being written as server-sent events, one look at a run's dir at a
// time and a few at once over all runs (live.ts); the run list reuses what it found for runs that
// did not change (runs.ts RunListCache).
import { readFile, stat, type FileHandle } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createLocalAuth, listenLocal, openInside } from '@apollo-run/security';
import { isSafeSegment, type RunListEntry } from './app/model.js';
import { EVENT_STREAM, LiveHub, liveOptions, type LiveOptions } from './live.js';
import { READ_FLAGS, RunListCache, listRuns, resolveRun } from './runs.js';

export interface ServeReportOptions {
  /** The artifacts dir (`apollo-run run --artifacts`): its summary.json, or its subdirectories' ones. */
  dir: string;
  /** Default 0: a free port. */
  port?: number;
  /** Default 127.0.0.1. Only loopback addresses are accepted. */
  host?: string;
  /** The session token; default 32 random bytes. At least 16 URL-safe characters. */
  token?: string;
  /** Live progress (`/api/events`, `/api/progress`): poll interval, heartbeat, stream and look limits, when a run counts as unfinished. */
  live?: LiveOptions;
}

export interface ReportServer {
  /** The URL to open: it carries the token once, which the server exchanges for a session cookie. */
  url: string;
  host: string;
  port: number;
  token: string;
  close(): Promise<void>;
}

/**
 * Same-origin scripts, styles, images, media (the recordings) and fetches and event streams
 * (`connect-src` covers EventSource) only; no inline script or style, no framing, and
 * Trusted Types required for DOM sinks that take script or HTML (the app uses none of them).
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "media-src 'self'",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "require-trusted-types-for 'script'",
].join('; ');

const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

/**
 * What may be served from the artifacts dir, by extension. Nothing that a browser would run on this
 * origin (HTML, SVG, scripts): Markdown and XML reports go out as plain text.
 */
export const ARTIFACT_CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.json': 'application/json; charset=utf-8',
  '.jsonl': 'application/x-ndjson; charset=utf-8',
  // The network capture's HAR (`--capture-network`), redacted before it was written.
  '.har': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.log': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.xml': 'text/plain; charset=utf-8',
};

const HTML = 'text/html; charset=utf-8';
const CSS = 'text/css; charset=utf-8';
const JS = 'text/javascript; charset=utf-8';
const JSON_TYPE = 'application/json; charset=utf-8';
const TEXT = 'text/plain; charset=utf-8';

/** index.html and report.css (next to dist/, not built). */
const STATIC_DIR = fileURLToPath(new URL('../static/', import.meta.url));
/** The browser modules tsc emits from src/app. */
const APP_DIR = fileURLToPath(new URL('./app/', import.meta.url));
/** `/app/<name>.js`: one lowercase name, so test files (`views.test.js`) and maps are not served. */
const APP_MODULE = /^\/app\/([a-z][a-z0-9-]*)\.js$/;

function send(res: ServerResponse, head: boolean, status: number, type: string, body: string | Buffer): void {
  res.writeHead(status, { 'Content-Type': type, 'Content-Length': String(Buffer.byteLength(body)) });
  res.end(head ? undefined : body);
}

const notFound = (res: ServerResponse, head: boolean): void => send(res, head, 404, TEXT, 'not found\n');

async function sendStatic(res: ServerResponse, head: boolean, file: string, type: string): Promise<void> {
  let body: Buffer;
  try {
    body = await readFile(file);
  } catch {
    notFound(res, head);
    return;
  }
  send(res, head, 200, type, body);
}

/** One byte range of a file, both ends included. */
export interface ByteRange {
  start: number;
  end: number;
}

/** `bytes=a-b`, `bytes=a-` or `bytes=-n`: one range, at most 15 digits per bound (a safe integer). */
const BYTE_RANGE = /^bytes=(\d{0,15})-(\d{0,15})$/i;

/**
 * The one byte range a `Range` header asks of a file of `size` bytes (RFC 9110 section 14): `a-b`
 * (`b` past the end is cut to it), `a-` (to the end) or the last `n` bytes (`-n`). `unsatisfiable`
 * when it starts at or past the end, or asks for the last 0 bytes: the answer is 416. Undefined, so
 * the whole file is sent (200), for no header, several ranges, another unit, a malformed or invalid
 * one (`b` < `a`), and a suffix range of an empty file.
 */
export function parseByteRange(header: string | undefined, size: number): ByteRange | 'unsatisfiable' | undefined {
  if (header === undefined) return undefined;
  const m = BYTE_RANGE.exec(header.trim());
  if (!m) return undefined;
  const first = m[1]!;
  const last = m[2]!;
  if (first === '') {
    if (last === '') return undefined;
    const n = Number(last);
    if (n === 0) return 'unsatisfiable';
    return size === 0 ? undefined : { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(first);
  if (last !== '' && Number(last) < start) return undefined;
  if (start >= size) return 'unsatisfiable';
  return { start, end: last === '' ? size - 1 : Math.min(Number(last), size - 1) };
}

/**
 * `rest` is the raw (still percent-encoded) path after `/files/`. `range` is the request's `Range`
 * header, left out for HEAD and when it comes with `If-Range` (there is no validator to compare
 * it with: the whole file is sent).
 */
async function sendArtifact(res: ServerResponse, head: boolean, dir: string, rest: string, range?: string): Promise<void> {
  let parts: string[];
  try {
    parts = rest.split('/').map((s) => decodeURIComponent(s));
  } catch {
    send(res, head, 400, TEXT, 'bad request\n');
    return;
  }
  // No empty, `.`, `..` or dot-file segment, and no `/` or `\` hidden in an encoded one.
  const type = ARTIFACT_CONTENT_TYPES[path.extname(parts[parts.length - 1] ?? '').toLowerCase()];
  if (!parts.every(isSafeSegment) || !type) {
    notFound(res, head);
    return;
  }
  let fh: FileHandle;
  try {
    // safeJoin (lexical and realpath containment) and O_NOFOLLOW on the last component; O_NONBLOCK
    // so a FIFO does not hang the request.
    fh = await openInside(dir, parts, READ_FLAGS);
  } catch {
    notFound(res, head);
    return;
  }
  try {
    const st = await fh.stat();
    // A directory or FIFO opens too: never list or read it.
    if (!st.isFile()) {
      notFound(res, head);
      return;
    }
    // The range is checked against the size the opened file has now; a file that grows later
    // sends no more than that (below).
    const wanted = parseByteRange(range, st.size);
    if (wanted === 'unsatisfiable') {
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Range', `bytes */${st.size}`);
      send(res, head, 416, TEXT, 'range not satisfiable\n');
      return;
    }
    const start = wanted?.start ?? 0;
    const length = wanted ? wanted.end - start + 1 : st.size;
    res.writeHead(wanted ? 206 : 200, {
      'Content-Type': type,
      'Content-Length': String(length),
      'Accept-Ranges': 'bytes',
      ...(wanted ? { 'Content-Range': `bytes ${start}-${wanted.end}/${st.size}` } : {}),
    });
    if (head || length === 0) {
      res.end();
      return;
    }
    // Exactly the declared bytes: a file that grows meanwhile (a run still writing events.jsonl)
    // must not push extra bytes into the keep-alive connection, and one that shrank must not leave
    // the client waiting for bytes that never come.
    const body = fh.createReadStream({ start, end: start + length - 1, autoClose: false });
    try {
      await pipeline(body, res, { end: false });
    } catch {
      res.destroy();
      return;
    }
    if (body.bytesRead === length) res.end();
    else res.destroy();
  } finally {
    await fh.close();
  }
}

/**
 * Serve the report viewer for the artifacts dir `dir` on loopback, read-only. Routes: `/` (the
 * app), `/static/report.css`, `/app/<module>.js`, `/api/runs` (the runs found in `dir`, those in
 * progress included), `/api/progress?run=<id>` (a run's tests and each attempt's step count so far),
 * `/api/events?run=<id>` (that progress as server-sent events) and `/files/<path>` (a file below
 * `dir` with an allowlisted type, whole or one byte range of it: parseByteRange). Every request
 * needs the session token (see `url`), or the session cookie it is exchanged for, and Host and
 * Origin must name this server.
 */
export async function serveReport(opts: ServeReportOptions): Promise<ReportServer> {
  const dir = path.resolve(opts.dir);
  const liveOpts = liveOptions(opts.live);
  const live = new LiveHub(dir, liveOpts);
  if (!(await stat(dir)).isDirectory()) throw new Error(`not a directory: ${dir}`);
  const auth = createLocalAuth(opts.token !== undefined ? { token: opts.token } : {});
  // `/api/runs`: what was found for each run is reused while it has not changed (RunListCache),
  // and requests that come while the dir is being listed share that listing.
  const runsCache = new RunListCache();
  let listing: Promise<RunListEntry[]> | undefined;
  const runs = (): Promise<RunListEntry[]> =>
    (listing ??= listRuns(dir, { unfinishedAfterMs: liveOpts.unfinishedAfterMs, cache: runsCache }).finally(() => {
      listing = undefined;
    }));

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    if (!auth.guard(req, res)) return;
    const head = req.method === 'HEAD';
    if (req.method !== 'GET' && !head) {
      res.setHeader('Allow', 'GET, HEAD');
      send(res, false, 405, TEXT, 'method not allowed\n');
      return;
    }
    // The raw path, not a WHATWG-normalised one, so `..` segments reach the checks below.
    const raw = (req.url ?? '/').split(/[?#]/, 1)[0] ?? '/';
    if (raw === '/' || raw === '/index.html') return sendStatic(res, head, path.join(STATIC_DIR, 'index.html'), HTML);
    if (raw === '/static/report.css') return sendStatic(res, head, path.join(STATIC_DIR, 'report.css'), CSS);
    if (raw === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    const app = APP_MODULE.exec(raw);
    if (app) return sendStatic(res, head, path.join(APP_DIR, `${app[1]}.js`), JS);
    if (raw === '/api/runs') {
      send(res, head, 200, JSON_TYPE, JSON.stringify({ runs: await runs() }));
      return;
    }
    if (raw === '/api/progress' || raw === '/api/events') {
      // The run is a query value: a `.` path segment (the root run) would be normalised away.
      const run = await resolveRun(dir, new URL(req.url ?? '/', 'http://localhost').searchParams.get('run'));
      if (!run) return notFound(res, head);
      if (raw === '/api/progress') {
        const progress = await live.progress(run.id, run.parts);
        if (!progress) {
          // Too many looks waiting (or closing): the page tries again later.
          res.setHeader('Retry-After', '5');
          send(res, head, 503, TEXT, 'busy\n');
          return;
        }
        send(res, head, 200, JSON_TYPE, JSON.stringify(progress));
        return;
      }
      if (head) {
        res.writeHead(200, { 'Content-Type': EVENT_STREAM });
        res.end();
        return;
      }
      live.open(req, res, run.id, run.parts);
      return;
    }
    if (raw.startsWith('/files/')) {
      // Ranges are defined for GET only; with If-Range the whole file is sent (no ETag to match).
      const range = head || req.headers['if-range'] !== undefined ? undefined : req.headers.range;
      return sendArtifact(res, head, dir, raw.slice('/files/'.length), range);
    }
    notFound(res, head);
  };

  const server = createServer((req, res) => {
    handle(req, res).catch(() => {
      // No error text: it could name paths outside the dir.
      if (!res.headersSent) send(res, req.method === 'HEAD', 500, TEXT, 'internal error\n');
      else res.destroy();
    });
  });
  const { host, port, url } = await listenLocal(server, { host: opts.host ?? '127.0.0.1', port: opts.port ?? 0, auth });
  return {
    url: auth.urlFor(url),
    host,
    port,
    token: auth.token,
    close: () =>
      new Promise<void>((resolve, reject) => {
        // Event streams never end on their own: end them, then drop every connection.
        live.close();
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}
