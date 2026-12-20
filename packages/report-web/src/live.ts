// Live progress of a run that is still being written (openspec/specs/report-web, "Live
// progress"; finalrun issue #106). The server polls the run's dir (fs.stat-level checks, portable)
// and sends small server-sent events; the page fetches what changed through the usual routes.
import { createHash } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, type FileHandle } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { openInside, safeJoin } from '@apollo-run/security';
import { SUMMARY_FILE, addProgress, isRunningSummary, type LiveEvent, type LiveTest, type ProgressCounts, type RunProgress } from './app/model.js';
import { MAX_SCAN_ATTEMPTS, MAX_SUMMARY_BYTES, READ_FLAGS, UNFINISHED_AFTER_MS, runDirStamp, scanRun, type RunDirStamp, type RunScan } from './runs.js';

export interface LiveOptions {
  /** How often a followed run's dir is looked at, in ms. Default 500. */
  pollMs?: number;
  /** How often an idle stream gets a comment line, in ms. Default 15000. */
  heartbeatMs?: number;
  /** Event streams open at once, over every run; one more is answered 503. Default 16. */
  maxClients?: number;
  /** Looks at run dirs at once, over every run (streams and `/api/progress`); the others wait. Default 4. */
  maxPolls?: number;
  /** A run with no summary.json is `unfinished` once its events have not changed for this long, in ms. Default 600000 (10 minutes). */
  unfinishedAfterMs?: number;
}

export const LIVE_DEFAULTS: Readonly<Required<LiveOptions>> = { pollMs: 500, heartbeatMs: 15_000, maxClients: 16, maxPolls: 4, unfinishedAfterMs: UNFINISHED_AFTER_MS };

/** Bytes of one events.jsonl the live feed reads; past this its counts stop changing. */
export const MAX_LIVE_EVENTS_BYTES = 256 * 1024 * 1024;
/** A longer events.jsonl line is skipped (screenshots are files, so real lines are far shorter). */
export const MAX_LIVE_LINE_BYTES = 4 * 1024 * 1024;
/** Bytes queued for a client that does not read; past this its stream is closed. */
export const MAX_QUEUED_BYTES = 1024 * 1024;
/** `/api/progress` requests for runs not being looked at already that may wait for a look; one more is answered 503. */
export const MAX_WAITING_LOOKS = 32;
/** A look at a run's dir that takes longer gives its slot back and counts as failed. */
export const LOOK_TIMEOUT_MS = 10_000;
/** A run's dirs are walked again at most every this many looks, unless one of them changed (runDirStamp). */
export const RESCAN_EVERY = 4;
const READ_CHUNK = 1024 * 1024;
/** The first bytes of an events.jsonl a tail keeps a hash of, to see the file rewritten in place. */
const HEAD_BYTES = 4096;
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
  return {
    pollMs: pick('pollMs', 10, 60_000),
    heartbeatMs: pick('heartbeatMs', 10, 3_600_000),
    maxClients: pick('maxClients', 1, 1024),
    maxPolls: pick('maxPolls', 1, 64),
    unfinishedAfterMs: pick('unfinishedAfterMs', 1000, 7 * 24 * 3_600_000),
  };
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

export interface EventsTailOptions {
  /** Bytes of the file read at most; past them its counts stop changing. Default MAX_LIVE_EVENTS_BYTES. */
  maxBytes?: number;
}

/**
 * Reads one events.jsonl a piece at a time: each call reads only what was appended since the last
 * one and counts its complete lines (addProgress). Nothing is kept between calls but counts and
 * positions: a line without its newline yet is read again, from its start, next time (at most
 * MAX_LIVE_LINE_BYTES of it; a longer line is skipped up to its newline). A file that was replaced,
 * shrank or was rewritten in place (its first HEAD_BYTES differ) is read again from the start.
 * Each look first lstats the file under its dir's real path (safeJoin, resolved once): when it is
 * the same regular file with the same size and mtime, nothing is opened. Otherwise it is opened like
 * every served file: openInside (the whole path checked again, no symlink out of the dir, none at
 * the last component), non-blocking, and only read when it is a regular file. The lstat only
 * decides whether to open; a symlink, FIFO or anything else there is never opened.
 */
export class EventsTail {
  readonly counts: ProgressCounts = { steps: 0, lastStatus: null, result: null };
  /** The file's mtime at the last look (ms); -Infinity before the first. */
  mtimeMs = Number.NEGATIVE_INFINITY;
  /** A regular file was there at the last look. */
  present = true;
  private readonly maxBytes: number;
  /** The real path of the file's dir and what it was resolved from. */
  private parent: { from: string; real: string } | undefined;
  private file: string | undefined;
  /** Where the next line starts: every byte before it is counted or skipped. */
  private offset = 0;
  /** Inside a line longer than MAX_LIVE_LINE_BYTES: `offset` is past what was read of it, and the rest up to its newline is dropped. */
  private skipping = false;
  /** Size and mtime at the last look: when both are the same, nothing was written since. */
  private stamp = '';
  /** How many of the file's first bytes `headHash` covers (at most HEAD_BYTES). */
  private headLength = 0;
  private headHash = '';

  constructor(opts: EventsTailOptions = {}) {
    this.maxBytes = opts.maxBytes ?? MAX_LIVE_EVENTS_BYTES;
  }

  /** True when the file is seen for the first time, was replaced or rewritten, or has new complete lines. */
  async update(dir: string, parts: readonly string[]): Promise<boolean> {
    const seen = await this.peek(dir, parts);
    if (!seen?.isFile()) {
      this.present = false;
      return false;
    }
    this.present = true;
    if (`${seen.dev}:${seen.ino}` === this.file && `${seen.size}:${seen.mtimeMs}` === this.stamp) {
      this.mtimeMs = seen.mtimeMs;
      return false;
    }
    let fh: FileHandle;
    try {
      fh = await this.open(dir, parts);
    } catch {
      this.present = false;
      return false;
    }
    try {
      const st = await fh.stat();
      if (!st.isFile()) {
        this.present = false;
        return false;
      }
      this.mtimeMs = st.mtimeMs;
      const file = `${st.dev}:${st.ino}`;
      const stamp = `${st.size}:${st.mtimeMs}`;
      if (file === this.file && stamp === this.stamp) return false;
      let changed = false;
      if (file !== this.file || st.size < this.offset || !(await this.sameHead(fh, st.size))) {
        this.reset(file);
        changed = true;
      }
      if (await this.read(fh, st.size)) changed = true;
      if (this.headLength < Math.min(st.size, HEAD_BYTES)) await this.keepHead(fh, st.size);
      this.stamp = stamp;
      return changed;
    } finally {
      await fh.close();
    }
  }

  /** Open the file to read it (tests count the opens). */
  protected open(dir: string, parts: readonly string[]): Promise<FileHandle> {
    return openInside(dir, parts, READ_FLAGS);
  }

  /** lstat of the file under its dir's real path; undefined when that fails (the path is resolved again next time). */
  private async peek(dir: string, parts: readonly string[]): Promise<Stats | undefined> {
    const dirParts = parts.slice(0, -1);
    const from = [dir, ...dirParts].join('\0');
    try {
      if (this.parent?.from !== from) this.parent = { from, real: safeJoin(dir, ...dirParts) };
      return await lstat(path.join(this.parent.real, parts[parts.length - 1] ?? ''));
    } catch {
      this.parent = undefined;
      return undefined;
    }
  }

  private reset(file: string): void {
    this.file = file;
    this.offset = 0;
    this.skipping = false;
    this.headLength = 0;
    this.headHash = '';
    this.counts.steps = 0;
    this.counts.lastStatus = null;
    this.counts.result = null;
  }

  /** Whether the file still starts with the bytes it started with at the last look. */
  private async sameHead(fh: FileHandle, size: number): Promise<boolean> {
    if (this.headLength === 0) return true;
    if (size < this.headLength) return false;
    const buf = Buffer.alloc(this.headLength);
    const { bytesRead } = await fh.read(buf, 0, this.headLength, 0);
    return bytesRead === this.headLength && sha256(buf) === this.headHash;
  }

  private async keepHead(fh: FileHandle, size: number): Promise<void> {
    const buf = Buffer.alloc(Math.min(size, HEAD_BYTES));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    this.headLength = bytesRead;
    this.headHash = sha256(buf.subarray(0, bytesRead));
  }

  /** Count the complete lines from `offset` on; true when there was one. */
  private async read(fh: FileHandle, size: number): Promise<boolean> {
    const end = Math.min(size, this.maxBytes);
    if (this.offset >= end) return false;
    let any = false;
    // The unfinished line read so far (at most MAX_LIVE_LINE_BYTES), kept within this call only.
    let line: Buffer[] = [];
    let lineBytes = 0;
    let pos = this.offset;
    const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, end - pos));
    while (pos < end) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, end - pos), pos);
      if (bytesRead === 0) break;
      const chunk = buf.subarray(0, bytesRead);
      const chunkAt = pos;
      pos += bytesRead;
      let start = 0;
      for (let nl = chunk.indexOf(0x0a); nl !== -1; nl = chunk.indexOf(0x0a, start)) {
        const part = chunk.subarray(start, nl);
        start = nl + 1;
        this.offset = chunkAt + start;
        any = true;
        if (this.skipping) this.skipping = false;
        else if (lineBytes + part.length <= MAX_LIVE_LINE_BYTES) this.count(lineBytes > 0 ? Buffer.concat([...line, part]) : part);
        line = [];
        lineBytes = 0;
      }
      const rest = chunk.subarray(start);
      if (rest.length === 0) continue;
      if (this.skipping) {
        this.offset = pos;
      } else if (lineBytes + rest.length > MAX_LIVE_LINE_BYTES) {
        this.skipping = true;
        this.offset = pos;
        line = [];
        lineBytes = 0;
      } else {
        // A copy: the read buffer is reused.
        line.push(Buffer.from(rest));
        lineBytes += rest.length;
      }
    }
    // A line cut off at maxBytes never ends within what is read: do not read it again.
    if (end < size && this.offset < end) {
      this.offset = end;
      this.skipping = true;
    }
    return any;
  }

  /** One complete line (without its newline). */
  protected count(line: Buffer): void {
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

/** summary.json as a look found it: its stamp, and whether it was written while its run was still going. */
interface SummarySeen {
  stamp: string;
  running: boolean;
}

/**
 * summary.json (a regular file) as it is now, or null when there is none. Its text is read only
 * when its stamp is not `known`'s (the file changed), to see whether it is one `apollo-run run`
 * wrote while the run was still going (isRunningSummary); one that cannot be read or parsed counts
 * as a finished run's, as any summary.json did before.
 */
async function summarySeen(dir: string, runParts: readonly string[], known: SummarySeen | undefined): Promise<SummarySeen | null> {
  let fh: FileHandle;
  try {
    fh = await openInside(dir, [...runParts, SUMMARY_FILE], READ_FLAGS);
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) return null;
    const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
    if (known?.stamp === stamp) return known;
    let running = false;
    if (st.size <= MAX_SUMMARY_BYTES) {
      try {
        running = isRunningSummary(JSON.parse((await fh.readFile()).toString('utf8')));
      } catch {
        // Not readable or not JSON: not known to be of a run still going.
      }
    }
    return { stamp, running };
  } finally {
    await fh.close();
  }
}

/** What LiveHub needs of a run's progress: RunTracker, or a stand-in in tests. */
export interface Tracker {
  /** Look at the run again. Returns what changed since the last look (the first time: everything). */
  poll(): Promise<LiveEvent[]>;
  /** The state as events: what a client that joins gets first. */
  events(): LiveEvent[];
  snapshot(): RunProgress;
}

export interface TrackerOptions {
  /** LiveOptions.unfinishedAfterMs. */
  unfinishedAfterMs?: number;
  /** The clock (ms). Default Date.now. */
  now?: () => number;
  /** A tail for a newly found attempt. Default `new EventsTail()`. */
  newTail?: () => EventsTail;
}

/**
 * The progress of one run, kept between looks: whether summary.json is there (one written while
 * the run was still going, `state: running`, counts as not there yet), whether the run
 * stopped writing (unfinished) and each attempt's events.jsonl counts (scanRun, EventsTail). Never
 * reads more of a file than `/files/` serves. The run's dirs are walked on the first look, when its
 * dir, `tests/` or `attempts/` changed (runDirStamp), when a known attempt's file is no longer a
 * regular file, and otherwise every RESCAN_EVERY looks (a test whose dir is deeper down is found
 * then); the looks between only check the attempts already known. One file that cannot be read
 * does not hold back what the others say; attempts no longer on disk (a complete scan) are dropped,
 * and it never holds many more than MAX_SCAN_ATTEMPTS.
 */
export class RunTracker implements Tracker {
  private summary: string | null | undefined;
  /** summary.json at the last look that could read it. */
  private seen: SummarySeen | undefined;
  private unfinished = false;
  private readonly tracked = new Map<string, Tracked>();
  private readonly unfinishedAfterMs: number;
  private readonly now: () => number;
  private readonly newTail: () => EventsTail;
  /** runDirStamp's key at the last walk; undefined before the first. */
  private dirKey: string | undefined;
  /** Looks since the last walk. */
  private sinceScan = 0;
  /** Walks of the run's dirs so far. */
  scans = 0;

  constructor(private readonly dir: string, private readonly runParts: readonly string[], opts: TrackerOptions = {}) {
    this.unfinishedAfterMs = opts.unfinishedAfterMs ?? UNFINISHED_AFTER_MS;
    this.now = opts.now ?? Date.now;
    this.newTail = opts.newTail ?? (() => new EventsTail());
  }

  /** Attempts being followed. */
  get size(): number {
    return this.tracked.size;
  }

  async poll(): Promise<LiveEvent[]> {
    const out: LiveEvent[] = [];
    let summary = this.summary;
    try {
      const seen = await summarySeen(this.dir, this.runParts, this.seen);
      this.seen = seen ?? undefined;
      // The run's own summary so far is not its result: the run is followed until the final one.
      summary = seen && !seen.running ? seen.stamp : null;
    } catch {
      // Could not be read this time: as it was.
    }
    const dirs = await runDirStamp(this.dir, this.runParts);
    const done = new Set<Tracked>();
    if (dirs.key === this.dirKey && ++this.sinceScan < RESCAN_EVERY) {
      let gone = false;
      for (const t of this.tracked.values()) {
        await this.update(t, out);
        done.add(t);
        if (!t.tail.present) gone = true;
      }
      // Removed, or swapped for something that is not a regular file: walk now, to drop it.
      if (gone) await this.scan(dirs.key, done, out);
    } else {
      await this.scan(dirs.key, done, out);
    }
    const unfinished = summary === null && this.lastChange(dirs) < this.now() - this.unfinishedAfterMs;
    if (summary !== this.summary || unfinished !== this.unfinished) {
      this.summary = summary;
      this.unfinished = unfinished;
      out.unshift(this.runEvent());
    }
    return out;
  }

  /** Walk the run's dirs: follow the attempts found (those not in `done` are looked at), drop those gone. */
  private async scan(dirKey: string, done: Set<Tracked>, out: LiveEvent[]): Promise<void> {
    let scan: RunScan;
    try {
      scan = await scanRun(this.dir, this.runParts);
    } catch {
      // Could not be walked this time: the attempts already known are looked at, and it is walked again next look.
      for (const t of this.tracked.values()) if (!done.has(t)) await this.update(t, out);
      this.dirKey = undefined;
      return;
    }
    this.scans++;
    this.dirKey = dirKey;
    this.sinceScan = 0;
    const found = new Set<string>();
    for (const a of scan.attempts) {
      const key = `${a.n}/${a.testId}`;
      found.add(key);
      let t = this.tracked.get(key);
      if (!t) {
        t = { ...a, tail: this.newTail() };
        this.tracked.set(key, t);
      }
      if (!done.has(t)) await this.update(t, out);
    }
    // An incomplete scan (cut short, or a dir not readable this time) proves nothing about what it
    // did not find; past what one scan reports, though, the oldest are dropped all the same.
    if (scan.complete || this.tracked.size > MAX_SCAN_ATTEMPTS) for (const key of [...this.tracked.keys()]) if (!found.has(key)) this.tracked.delete(key);
  }

  private async update(t: Tracked, out: LiveEvent[]): Promise<void> {
    try {
      if (await t.tail.update(this.dir, t.parts)) out.push(progressEvent(t));
    } catch {
      // This file could not be read this time (I/O error): the others' changes still go out.
    }
  }

  /** runs.ts lastChange, with the mtimes the tails saw. */
  private lastChange(dirs: RunDirStamp): number {
    let latest = dirs.tests;
    for (const t of this.tracked.values()) latest = Math.max(latest, t.tail.mtimeMs);
    return latest === Number.NEGATIVE_INFINITY ? dirs.run : latest;
  }

  private get complete(): boolean {
    return this.summary !== null && this.summary !== undefined;
  }

  private runEvent(): LiveEvent {
    return { event: 'run-updated', data: { complete: this.complete, unfinished: this.unfinished } };
  }

  events(): LiveEvent[] {
    return [this.runEvent(), ...[...this.tracked.values()].map(progressEvent)];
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
    return { complete: this.complete, unfinished: this.unfinished, tests: list };
  }
}

function progressEvent(t: Tracked): LiveEvent {
  return { event: 'test-progress', data: { testId: t.testId, attempt: t.n, ...t.tail.counts } };
}

/** One event in the text/event-stream format. JSON has no raw newline, so `data` is one line. */
export function formatEvent(e: LiveEvent): string {
  return `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`;
}

/** At most `size` holders at once; the others wait in order. */
class Slots {
  private free: number;
  private readonly queue: (() => void)[] = [];

  constructor(readonly size: number) {
    this.free = size;
  }

  /** Holders now. */
  get busy(): number {
    return this.size - this.free;
  }

  get waiting(): number {
    return this.queue.length;
  }

  /** Wait for a slot; call the function returned to give it back. */
  async take(): Promise<() => void> {
    if (this.free > 0) this.free--;
    else await new Promise<void>((resolve) => this.queue.push(resolve));
    let given = false;
    return () => {
      if (given) return;
      given = true;
      const next = this.queue.shift();
      if (next) next();
      else this.free++;
    };
  }
}

interface Client {
  res: ServerResponse;
  watcher: Watcher;
  /** Has had the full state; gets only changes from now on. */
  primed: boolean;
  heartbeat: NodeJS.Timeout;
}

/**
 * One run being looked at: by its streams (`clients`, on a timer) and by `/api/progress`
 * (`waiters`). One look at a time (`looking`, which both share). A watcher whose last client left
 * during a look is orphaned: the look removes it when it ends, unless a client came back meanwhile.
 */
interface Watcher {
  runId: string;
  tracker: Tracker;
  clients: Set<Client>;
  /** `/api/progress` requests waiting for the look in flight. */
  waiters: number;
  timer: NodeJS.Timeout | undefined;
  looking: Promise<void> | undefined;
  /** At least one look succeeded, so `tracker` holds the run's state. */
  polled: boolean;
  /** A look failed since the last that succeeded: what the tracker took in then was sent to no one, so every client gets the whole state next. */
  resync: boolean;
  /** How long the last look took (ms). */
  lastLookMs: number;
}

/** What one look at a run's dir gave: its changes, or (ok false) nothing, as it threw or timed out. */
interface Look {
  ok: boolean;
  changes: LiveEvent[];
}

/** How LiveHub makes a tracker for a run (tests count its looks). */
export type NewTracker = (runParts: readonly string[]) => Tracker;

export interface HubHooks {
  /** Default: a RunTracker of the run. */
  newTracker?: NewTracker;
  /** Default LOOK_TIMEOUT_MS. */
  lookTimeoutMs?: number;
}

const TIMED_OUT = Symbol('timed out');

/**
 * The event streams of one server. One watcher per run, shared by its streams and by
 * `/api/progress`, so a run's dir is never looked at twice at once, and at most `maxPolls` dirs are
 * looked at, over every run. A watcher polls while a client is connected and stops with the last
 * one; between two looks it waits `pollMs`, or twice as long as the last look took when that is
 * longer. A look that waited for a slot is not made when nobody waits for it any more, and one
 * that takes longer than `lookTimeoutMs` gives its slot back and counts as failed: the run is not
 * looked at again until that look ends. Timers are unref'd and cleared on close, and every stream
 * ends when its client goes away or the server closes.
 */
export class LiveHub {
  private readonly clients = new Set<Client>();
  private readonly watchers = new Map<string, Watcher>();
  private readonly slots: Slots;
  private readonly newTracker: NewTracker;
  private readonly lookTimeoutMs: number;
  /** Runs whose last look timed out and has not ended yet. */
  private readonly stuck = new Set<string>();
  private closed = false;

  constructor(dir: string, private readonly opts: Required<LiveOptions>, hooks: HubHooks = {}) {
    this.slots = new Slots(opts.maxPolls);
    this.newTracker = hooks.newTracker ?? ((parts) => new RunTracker(dir, parts, { unfinishedAfterMs: opts.unfinishedAfterMs }));
    this.lookTimeoutMs = hooks.lookTimeoutMs ?? LOOK_TIMEOUT_MS;
  }

  /** Streams open now. */
  get streams(): number {
    return this.clients.size;
  }

  /** Runs being followed or looked at now. */
  get watching(): number {
    return this.watchers.size;
  }

  /** Looks running now (at most maxPolls). */
  get polls(): number {
    return this.slots.busy;
  }

  /**
   * `/api/progress`: the watcher's state when the run is followed (its timer keeps it fresh), else
   * one look now, shared with every request for the run that comes meanwhile. Undefined when the
   * server is closed, MAX_WAITING_LOOKS looks wait already, or no look at the run has succeeded
   * yet (it failed or timed out): answer 503.
   */
  async progress(runId: string, runParts: readonly string[]): Promise<RunProgress | undefined> {
    if (this.closed) return undefined;
    let w = this.watchers.get(runId);
    if (w?.polled && w.clients.size > 0) return w.tracker.snapshot();
    if (!w) {
      if (this.slots.waiting >= MAX_WAITING_LOOKS) return undefined;
      w = this.watcher(runId, runParts);
    }
    w.waiters++;
    try {
      await this.look(w);
    } finally {
      w.waiters--;
    }
    return this.closed || !w.polled ? undefined : w.tracker.snapshot();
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
    // A watcher whose look is in flight (orphaned, or for /api/progress) is joined, not doubled.
    const watcher = this.watchers.get(runId) ?? this.watcher(runId, runParts);
    const heartbeat = setInterval(() => this.send(client, ': heartbeat\n\n'), this.opts.heartbeatMs);
    heartbeat.unref();
    const client: Client = { res, watcher, primed: false, heartbeat };
    this.clients.add(client);
    watcher.clients.add(client);
    if (!watcher.looking && watcher.timer === undefined) this.schedule(watcher, 0);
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

  private watcher(runId: string, runParts: readonly string[]): Watcher {
    const w: Watcher = { runId, tracker: this.newTracker(runParts), clients: new Set(), waiters: 0, timer: undefined, looking: undefined, polled: false, resync: false, lastLookMs: 0 };
    this.watchers.set(runId, w);
    return w;
  }

  private schedule(w: Watcher, ms: number): void {
    w.timer = setTimeout(() => void this.look(w), ms);
    w.timer.unref();
  }

  /** Look at the run now, or join the look in flight. */
  private look(w: Watcher): Promise<void> {
    if (!w.looking) {
      clearTimeout(w.timer);
      w.timer = undefined;
      w.looking = this.poll(w).then((look) => {
        w.looking = undefined;
        this.deliver(w, look);
      });
    }
    return w.looking;
  }

  /**
   * The tracker's changes, once a slot is free. Undefined, with no look made, when the hub closed
   * or the watcher went meanwhile, or nobody waits for it any more (its clients left).
   */
  private async poll(w: Watcher): Promise<Look | undefined> {
    const release = await this.slots.take();
    try {
      if (this.closed || this.watchers.get(w.runId) !== w || (w.clients.size === 0 && w.waiters === 0)) return undefined;
      // Its last look is still running past its deadline: never two at once on one run's files.
      if (this.stuck.has(w.runId)) return { ok: false, changes: [] };
      const started = performance.now();
      const running = w.tracker.poll();
      let timer: NodeJS.Timeout | undefined;
      const deadline = new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), this.lookTimeoutMs);
        timer.unref();
      });
      try {
        const changes = await Promise.race([running, deadline]);
        if (changes !== TIMED_OUT) return { ok: true, changes };
        const runId = w.runId;
        this.stuck.add(runId);
        running.then(
          () => this.stuck.delete(runId),
          () => this.stuck.delete(runId),
        );
        return { ok: false, changes: [] };
      } finally {
        clearTimeout(timer);
        w.lastLookMs = performance.now() - started;
      }
    } catch {
      // The dir could not be read this time (being written, removed): look again next time.
      return { ok: false, changes: [] };
    } finally {
      release();
    }
  }

  /** How long to wait before the next look: pollMs, or twice as long as the last look took. */
  private nextLookIn(w: Watcher): number {
    return Math.max(this.opts.pollMs, Math.ceil(2 * w.lastLookMs));
  }

  /** Send a look's changes (the whole state to a client that joined since, or to all after a failed look), then poll on or stop. */
  private deliver(w: Watcher, look: Look | undefined): void {
    if (this.closed || this.watchers.get(w.runId) !== w) return;
    if (look?.ok) {
      w.polled = true;
      const resync = w.resync;
      w.resync = false;
      for (const c of [...w.clients]) {
        const events = c.primed && !resync ? look.changes : w.tracker.events();
        c.primed = true;
        if (events.length > 0) this.send(c, events.map(formatEvent).join(''));
      }
    } else if (look) {
      w.resync = true;
    }
    // A look skipped because nobody waited, while a client came back: look again at once.
    if (w.clients.size > 0) this.schedule(w, look ? this.nextLookIn(w) : 0);
    else this.watchers.delete(w.runId);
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
    // A look in flight ends the watcher itself (deliver), so the next client joins it instead.
    if (w.clients.size === 0 && !w.looking && this.watchers.get(w.runId) === w) {
      clearTimeout(w.timer);
      this.watchers.delete(w.runId);
    }
  }
}
