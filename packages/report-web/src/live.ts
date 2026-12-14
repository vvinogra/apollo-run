// Live progress of a run that is still being written (openspec/changes/add-report-web, "Live
// progress"; finalrun issue #106). The server polls the run's dir (fs.stat-level checks, portable)
// and sends small server-sent events; the page fetches what changed through the usual routes.
import type { FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { openInside } from '@appolo/security';
import { SUMMARY_FILE, addProgress, type LiveEvent, type LiveTest, type ProgressCounts, type RunProgress } from './app/model.js';
import { READ_FLAGS, scanAttempts } from './runs.js';

export interface LiveOptions {
  /** How often a followed run's dir is looked at, in ms. Default 500. */
  pollMs?: number;
  /** How often an idle stream gets a comment line, in ms. Default 15000. */
  heartbeatMs?: number;
  /** Event streams open at once, over every run; one more is answered 503. Default 16. */
  maxClients?: number;
}

export const LIVE_DEFAULTS: Readonly<Required<LiveOptions>> = { pollMs: 500, heartbeatMs: 15_000, maxClients: 16 };

/** Bytes of one events.jsonl the live feed reads; past this its counts stop changing. */
export const MAX_LIVE_EVENTS_BYTES = 256 * 1024 * 1024;
/** A longer events.jsonl line is skipped (screenshots are files, so real lines are far shorter). */
export const MAX_LIVE_LINE_BYTES = 4 * 1024 * 1024;
/** Bytes queued for a client that does not read; past this its stream is closed. */
const MAX_QUEUED_BYTES = 1024 * 1024;
const READ_CHUNK = 1024 * 1024;
/** The reconnect delay the stream asks EventSource for, in ms. */
const RETRY_MS = 2000;

export const EVENT_STREAM = 'text/event-stream; charset=utf-8';

/** Check and fill in `serveReport`'s `live` options. */
export function liveOptions(opts: LiveOptions = {}): Required<LiveOptions> {
  const pick = (name: keyof LiveOptions, min: number, max: number): number => {
    const v = opts[name] ?? LIVE_DEFAULTS[name];
    if (!Number.isSafeInteger(v) || v < min || v > max) throw new Error(`live.${name} must be an integer from ${min} to ${max}, got ${v}`);
    return v;
  };
  return { pollMs: pick('pollMs', 10, 60_000), heartbeatMs: pick('heartbeatMs', 10, 3_600_000), maxClients: pick('maxClients', 1, 1024) };
}

/**
 * Reads one events.jsonl a piece at a time: each call reads only the bytes appended since the last
 * one and counts their complete lines (addProgress). A line without its newline yet waits for the
 * next call; a file that shrank or was replaced is read again from the start. Opened like every
 * served file: openInside (no symlink out of the dir, none at the last component), non-blocking.
 */
class EventsTail {
  readonly counts: ProgressCounts = { steps: 0, lastStatus: null, result: null };
  private offset = 0;
  private file: string | undefined;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  /** Inside a line longer than MAX_LIVE_LINE_BYTES: dropped up to its newline. */
  private skipping = false;

  /** True when the file is seen for the first time, was replaced, or has new complete lines. */
  async update(dir: string, parts: readonly string[]): Promise<boolean> {
    let fh: FileHandle;
    try {
      fh = await openInside(dir, parts, READ_FLAGS);
    } catch {
      return false;
    }
    try {
      const st = await fh.stat();
      if (!st.isFile()) return false;
      let changed = false;
      const file = `${st.dev}:${st.ino}`;
      if (file !== this.file || st.size < this.offset) {
        this.reset(file);
        changed = true;
      }
      const end = Math.min(st.size, MAX_LIVE_EVENTS_BYTES);
      if (this.offset >= end) return changed;
      const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, end - this.offset));
      while (this.offset < end) {
        const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, end - this.offset), this.offset);
        if (bytesRead === 0) break;
        this.offset += bytesRead;
        if (this.consume(buf.subarray(0, bytesRead))) changed = true;
      }
      return changed;
    } finally {
      await fh.close();
    }
  }

  private reset(file: string): void {
    this.file = file;
    this.offset = 0;
    this.counts.steps = 0;
    this.counts.lastStatus = null;
    this.counts.result = null;
    this.drop();
    this.skipping = false;
  }

  private drop(): void {
    this.pending = [];
    this.pendingBytes = 0;
  }

  /** Count the complete lines in `chunk` (with what an earlier chunk left over); true when there was one. */
  private consume(chunk: Buffer): boolean {
    let any = false;
    let start = 0;
    for (let nl = chunk.indexOf(0x0a); nl !== -1; nl = chunk.indexOf(0x0a, start)) {
      const part = chunk.subarray(start, nl);
      start = nl + 1;
      any = true;
      if (this.skipping) {
        this.skipping = false;
        continue;
      }
      if (this.pendingBytes + part.length > MAX_LIVE_LINE_BYTES) {
        this.drop();
        continue;
      }
      const line = this.pending.length ? Buffer.concat([...this.pending, part]) : part;
      this.drop();
      this.count(line);
    }
    const rest = chunk.subarray(start);
    if (rest.length > 0 && !this.skipping) {
      if (this.pendingBytes + rest.length > MAX_LIVE_LINE_BYTES) {
        this.drop();
        this.skipping = true;
      } else {
        // A copy: the read buffer is reused.
        this.pending.push(Buffer.from(rest));
        this.pendingBytes += rest.length;
      }
    }
    return any;
  }

  private count(line: Buffer): void {
    let record: unknown;
    try {
      record = JSON.parse(line.toString('utf8'));
    } catch {
      return;
    }
    addProgress(this.counts, record);
  }
}

interface Tracked {
  testId: string;
  n: number;
  parts: string[];
  tail: EventsTail;
}

/** A stamp of summary.json (a regular file), or null when there is none. */
async function summaryStamp(dir: string, runParts: readonly string[]): Promise<string | null> {
  let fh: FileHandle;
  try {
    fh = await openInside(dir, [...runParts, SUMMARY_FILE], READ_FLAGS);
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    return st.isFile() ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}` : null;
  } finally {
    await fh.close();
  }
}

/**
 * The progress of one run, kept between looks: whether summary.json is there and each attempt's
 * events.jsonl counts (scanAttempts, EventsTail). Never reads more of a file than `/files/` serves.
 */
export class RunTracker {
  private summary: string | null | undefined;
  private readonly tracked = new Map<string, Tracked>();

  constructor(private readonly dir: string, private readonly runParts: readonly string[]) {}

  /** Look at the run again. Returns what changed since the last look (the first time: everything). */
  async poll(): Promise<LiveEvent[]> {
    const out: LiveEvent[] = [];
    const summary = await summaryStamp(this.dir, this.runParts);
    if (summary !== this.summary) {
      this.summary = summary;
      out.push({ event: 'run-updated', data: { complete: summary !== null } });
    }
    for (const a of await scanAttempts(this.dir, this.runParts)) {
      const key = `${a.n}/${a.testId}`;
      let t = this.tracked.get(key);
      if (!t) {
        t = { ...a, tail: new EventsTail() };
        this.tracked.set(key, t);
      }
      if (await t.tail.update(this.dir, t.parts)) out.push(progressEvent(t));
    }
    return out;
  }

  /** The state as events: what a client that joins gets first. */
  events(): LiveEvent[] {
    const tests = [...this.tracked.values()].map(progressEvent);
    return [{ event: 'run-updated', data: { complete: this.summary !== null && this.summary !== undefined } }, ...tests];
  }

  snapshot(): RunProgress {
    const tests = new Map<string, LiveTest>();
    for (const t of this.tracked.values()) {
      let test = tests.get(t.testId);
      if (!test) {
        test = { id: t.testId, attempts: [] };
        tests.set(t.testId, test);
      }
      test.attempts.push({ n: t.n, ...t.tail.counts });
    }
    const list = [...tests.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const t of list) t.attempts.sort((a, b) => a.n - b.n);
    return { complete: this.summary !== null && this.summary !== undefined, tests: list };
  }
}

function progressEvent(t: Tracked): LiveEvent {
  return { event: 'test-progress', data: { testId: t.testId, attempt: t.n, ...t.tail.counts } };
}

/** One event in the text/event-stream format. JSON has no raw newline, so `data` is one line. */
export function formatEvent(e: LiveEvent): string {
  return `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`;
}

interface Client {
  res: ServerResponse;
  watcher: Watcher;
  /** Has had the full state; gets only changes from now on. */
  primed: boolean;
  heartbeat: NodeJS.Timeout;
}

interface Watcher {
  runId: string;
  tracker: RunTracker;
  clients: Set<Client>;
  timer: NodeJS.Timeout | undefined;
  /** At least one look is done, so `tracker` holds the run's state. */
  polled: boolean;
}

/**
 * The event streams of one server. One watcher per followed run, shared by its clients, polls while
 * a client is connected and stops with the last one. Timers are unref'd and cleared on close, and
 * every stream ends when its client goes away or the server closes.
 */
export class LiveHub {
  private readonly clients = new Set<Client>();
  private readonly watchers = new Map<string, Watcher>();
  private closed = false;

  constructor(private readonly dir: string, private readonly opts: Required<LiveOptions>) {}

  /** Streams open now. */
  get streams(): number {
    return this.clients.size;
  }

  /** Runs being polled now. */
  get watching(): number {
    return this.watchers.size;
  }

  /** `/api/progress`: the watcher's state when the run is followed, else one look now. */
  async progress(runId: string, runParts: readonly string[]): Promise<RunProgress> {
    const w = this.watchers.get(runId);
    if (w?.polled) return w.tracker.snapshot();
    const tracker = new RunTracker(this.dir, runParts);
    await tracker.poll();
    return tracker.snapshot();
  }

  /**
   * Answer `/api/events` for a checked run: 503 when `maxClients` streams are open, else a stream
   * that starts with the run's whole state (after the next look) and then sends what changes.
   */
  open(req: IncomingMessage, res: ServerResponse, runId: string, runParts: readonly string[]): void {
    if (this.closed || this.clients.size >= this.opts.maxClients) {
      const body = 'too many live streams\n';
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': String(Buffer.byteLength(body)), 'Retry-After': '5' });
      res.end(body);
      return;
    }
    if (req.socket.destroyed) return;
    req.socket.setNoDelay(true);
    res.writeHead(200, { 'Content-Type': EVENT_STREAM, 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.write(`retry: ${RETRY_MS}\n\n`);
    let watcher = this.watchers.get(runId);
    if (!watcher) {
      watcher = { runId, tracker: new RunTracker(this.dir, runParts), clients: new Set(), timer: undefined, polled: false };
      this.watchers.set(runId, watcher);
      this.schedule(watcher, 0);
    }
    const heartbeat = setInterval(() => this.send(client, ': heartbeat\n\n'), this.opts.heartbeatMs);
    heartbeat.unref();
    const client: Client = { res, watcher, primed: false, heartbeat };
    this.clients.add(client);
    watcher.clients.add(client);
    res.on('close', () => this.drop(client));
    // The client may have gone while the run was checked.
    if (res.destroyed) this.drop(client);
  }

  /** End every stream and stop every watcher. Later requests for a stream get 503. */
  close(): void {
    this.closed = true;
    for (const c of [...this.clients]) {
      this.drop(c);
      c.res.end();
    }
    for (const w of this.watchers.values()) clearTimeout(w.timer);
    this.watchers.clear();
  }

  private schedule(w: Watcher, ms: number): void {
    w.timer = setTimeout(() => void this.tick(w), ms);
    w.timer.unref();
  }

  private async tick(w: Watcher): Promise<void> {
    w.timer = undefined;
    let changes: LiveEvent[] = [];
    try {
      changes = await w.tracker.poll();
    } catch {
      // The dir could not be read this time (being written, removed): look again next time.
    }
    // Closed, or the last client left during the look.
    if (this.closed || this.watchers.get(w.runId) !== w) return;
    w.polled = true;
    for (const c of w.clients) {
      const events = c.primed ? changes : w.tracker.events();
      c.primed = true;
      if (events.length > 0) this.send(c, events.map(formatEvent).join(''));
    }
    this.schedule(w, this.opts.pollMs);
  }

  private send(c: Client, text: string): void {
    if (c.res.destroyed || c.res.writableEnded) return;
    c.res.write(text);
    // A client that stopped reading would make the server buffer without bound.
    if (c.res.writableLength > MAX_QUEUED_BYTES) c.res.destroy();
  }

  private drop(c: Client): void {
    if (!this.clients.delete(c)) return;
    clearInterval(c.heartbeat);
    const w = c.watcher;
    w.clients.delete(c);
    if (w.clients.size === 0 && this.watchers.get(w.runId) === w) {
      clearTimeout(w.timer);
      this.watchers.delete(w.runId);
    }
  }
}
