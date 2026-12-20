/**
 * Device logs for a host session (the `get_app_logs` tool). The session's driver streams the device log
 * (Android logcat `-v threadtime`, the iOS simulator's `log stream --style compact`, a real iPhone's
 * idevicesyslog) into a file in a private temp directory from acquire to release; `get_app_logs` reads a
 * window of it, keeps the session app's lines (by process id, learned from the device and from the
 * log itself, or by the app id in the text), pulls out crashes and app-not-responding reports, and
 * masks every line: the server's redactor and the session's mask first, then token patterns
 * (maskTokens) for values no env names.
 */
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { REDACTED } from '@apollo-run/security';
import type { Driver } from '@apollo-run/devices';

/** How much of the log one call reads, from the end of its window back. */
export const MAX_LOG_READ_BYTES = 4 * 1024 * 1024;
export const DEFAULT_LOG_LINES = 200;
export const MAX_LOG_LINES = 2000;
/** The longest line returned; a longer one is cut (after masking). */
export const MAX_LOG_LINE_CHARS = 1000;
/** Lines one crash report keeps, its first included. */
export const MAX_CRASH_LINES = 80;
/** Crash reports one call returns (the latest). */
export const MAX_CRASHES = 5;
/** Time to start the driver's log capture before the session goes on without it. */
export const LOG_START_TIMEOUT_MS = 15_000;

export const LOG_LEVELS = ['verbose', 'debug', 'info', 'warn', 'error', 'fatal'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

/** One parsed log line. Fields a format does not carry are undefined. */
export interface LogLine {
  raw: string;
  /** The first MAX_RAW_LINE_CHARS characters: what the patterns of this file run on. */
  head: string;
  pid?: number;
  process?: string;
  tag?: string;
  level?: LogLevel;
}

// Android `logcat -v threadtime`: `12-15 21:00:00.123  1234  1250 E AndroidRuntime: message`.
const ANDROID_LINE = /^\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+(\d+)\s+\d+\s+([VDIWEFA])\s+([^:\s][^:]{0,127}):\s/;
const ANDROID_LEVEL: Record<string, LogLevel> = { V: 'verbose', D: 'debug', I: 'info', W: 'warn', E: 'error', F: 'fatal', A: 'fatal' };
// iOS simulator `log stream --style compact`: `2026-12-15 21:00:00.123 E  MyApp[1234:5678] [sub:cat] message`.
const IOS_COMPACT_LINE = /^\d{4}-\d\d-\d\d\s+\d\d:\d\d:\d\d\.\d+\s+(\w+)\s+([^[\s][^[]*?)\[(\d+):[0-9a-fx]+\]/i;
const IOS_COMPACT_LEVEL: Record<string, LogLevel> = { Db: 'debug', I: 'info', Df: 'info', A: 'info', E: 'error', F: 'fatal' };
// idevicesyslog: `Dec 15 21:00:00 iPhone MyApp(Foundation)[1234] <Error>: message`.
const IOS_SYSLOG_LINE = /^[A-Z][a-z]{2}\s+\d+\s+\d\d:\d\d:\d\d\s+\S+\s+([^[(\s][^[(]*?)(?:\([^)]*\))?\[(\d+)\]\s+<(\w+)>:/;
const IOS_SYSLOG_LEVEL: Record<string, LogLevel> = { Debug: 'debug', Info: 'info', Notice: 'info', Warning: 'warn', Error: 'error', Fault: 'fatal', Critical: 'fatal' };

/** Parse one line of any of the three formats; a line of none (a continuation) has only `raw`. */
export function parseLogLine(raw: string): LogLine {
  // Headers are at the start: the patterns see only the first 512 characters of a long line.
  const head = raw.length > MAX_RAW_LINE_CHARS ? raw.slice(0, MAX_RAW_LINE_CHARS) : raw;
  const start = head.length > 512 ? head.slice(0, 512) : head;
  let m = ANDROID_LINE.exec(start);
  if (m) return { raw, head, pid: Number(m[1]), level: ANDROID_LEVEL[m[2]!], tag: m[3]!.trimEnd() };
  m = IOS_COMPACT_LINE.exec(start);
  if (m) return { raw, head, pid: Number(m[3]), process: m[2]!.trim(), level: IOS_COMPACT_LEVEL[m[1]!] ?? 'info' };
  m = IOS_SYSLOG_LINE.exec(start);
  if (m) return { raw, head, pid: Number(m[2]), process: m[1]!.trim(), level: IOS_SYSLOG_LEVEL[m[3]!] ?? 'info' };
  return { raw, head };
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const mentionRe = new Map<string, RegExp>();

/** `appId` as a whole token of `text` (not inside a longer package name). */
export function mentionsApp(text: string, appId: string): boolean {
  let re = mentionRe.get(appId);
  if (!re) {
    re = new RegExp(`(?<![\\w.])${escapeRe(appId)}(?![\\w]|\\.\\w)`);
    if (mentionRe.size > 100) mentionRe.clear();
    mentionRe.set(appId, re);
  }
  return text.includes(appId) && re.test(text);
}

/**
 * Process ids of `appId` that the log itself names: Android ActivityManager's `Start proc
 * 1234:com.app/u0a12` and a crash's `Process: com.app, PID: 1234`; iOS RunningBoard's
 * `[app<application.com.app.1234...>:1234]`.
 */
export function learnPids(lines: readonly LogLine[], appId: string, into = new Set<number>()): Set<number> {
  const id = escapeRe(appId);
  const patterns = [
    new RegExp(`Start proc (\\d+):${id}(?:/|:|\\s)`),
    new RegExp(`Process: ${id}, PID: (\\d+)`),
    new RegExp(`<application\\.${id}(?:\\.[^>\\s]{0,256})?>:(\\d+)\\]`),
  ];
  const pids = into;
  for (const line of lines) {
    if (!line.head.includes(appId)) continue;
    for (const re of patterns) {
      const m = re.exec(line.head);
      if (m) pids.add(Number(m[1]));
    }
  }
  return pids;
}

/**
 * Learn the app's processes from `lines` into `pids` and `processes`: the ids learnPids finds, and
 * (iOS) the process names its ids log under, so the app's lines are known after a restart too.
 */
export function learnApp(lines: readonly LogLine[], appId: string, pids: Set<number>, processes: Set<string>): void {
  // A process id the app had is reused by another app's process: forgotten.
  for (const line of lines) {
    if (!line.head.includes('Start proc ')) continue;
    const m = /Start proc (\d+):([A-Za-z0-9_.]{1,256})/.exec(line.head);
    if (m && m[2] !== appId) pids.delete(Number(m[1]));
  }
  learnPids(lines, appId, pids);
  for (const line of lines) if (line.pid !== undefined && line.process !== undefined && pids.has(line.pid)) processes.add(line.process);
}

export interface AppFilter {
  appId: string;
  pids: ReadonlySet<number>;
  /** iOS process names (the app's executable). */
  processes: ReadonlySet<string>;
}

/** The line is the app's: one of its processes wrote it, or it names the app. A continuation line follows the line before it. */
export function isAppLine(line: LogLine, filter: AppFilter): boolean {
  if (line.pid !== undefined && filter.pids.has(line.pid)) return true;
  if (line.process !== undefined && filter.processes.has(line.process)) return true;
  return mentionsApp(line.head, filter.appId);
}

// Where a crash or app-not-responding report starts.
const CRASH_START = [
  /\bFATAL EXCEPTION\b/, // Android Java/Kotlin crash (AndroidRuntime)
  /\bANR in \S+/, // Android app not responding (ActivityManager)
  /\*\*\* \*\*\* \*\*\* \*\*\* \*\*\*/, // Android native crash (DEBUG / tombstone)
  /Terminating app due to uncaught exception/, // iOS NSException
  /\bFatal error: /, // Swift runtime trap
  /\bEXC_(BAD_ACCESS|CRASH|BAD_INSTRUCTION)\b/,
];

export interface Crash {
  /** The report's lines, masked. */
  text: string;
  /** The log file offset of the report's first line, when known: which build it came from (host-symbols.ts). */
  offset?: number;
}

/**
 * Crash and app-not-responding reports in `lines`: from a start marker, the lines of the same
 * process (and tag, on Android) that follow, plus continuation lines, up to MAX_CRASH_LINES.
 * `belongs` says whether a report is the session's (its start line, or any line of it).
 */
export function findCrashes(lines: readonly LogLine[], belongs: (report: readonly LogLine[]) => boolean): LogLine[][] {
  const out: LogLine[][] = [];
  for (let i = 0; i < lines.length; i++) {
    const start = lines[i]!;
    if (!CRASH_START.some((re) => re.test(start.head))) continue;
    const report = [start];
    let j = i + 1;
    for (; j < lines.length && report.length < MAX_CRASH_LINES; j++) {
      const l = lines[j]!;
      if (l.pid === undefined && l.process === undefined && l.tag === undefined) {
        report.push(l);
        continue;
      }
      if (l.pid !== start.pid || l.tag !== start.tag) {
        // Interleaved lines of other processes do not end the report; a new report does.
        if (CRASH_START.some((re) => re.test(l.head))) break;
        continue;
      }
      report.push(l);
    }
    if (belongs(report)) out.push(report);
    i = j - 1;
  }
  return out;
}

// Values that look like credentials, whatever their name: masked in every returned line.
const AUTH_SCHEME = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi;
// Starts only at the start of a run of token characters, so a line of `-eyJ-eyJ...` is one attempt, not one per `eyJ`.
const JWT = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,4096}\.[A-Za-z0-9_-]{5,4096}\.[A-Za-z0-9_-]{0,4096}/g;
const SECRET_KEY = /token|secret|passw(?:or)?d|pwd|api[-_]?key|private[-_]?key|session[-_]?id|sessionid|(?<![a-z])otp(?![a-z])|authorization|auth[-_]?code|bearer|jwt|credential|cookie/i;
// A separator (`:` or `=`) after a key of at most 64 characters, optionally quoted, and up to 4
// blanks on each side. The pattern starts at the separator and looks back for the key, so the
// engine tries it only at `:` and `=`, not at every character of a long run of key characters.
// Bounded quantifiers only: lines are untrusted.
const KEY_SEP = /[:=](?<=(?:"([A-Za-z0-9_.-]{1,64})"|'([A-Za-z0-9_.-]{1,64})'|([A-Za-z0-9_.-]{1,64}))[ \t]{0,4}[:=])[ \t]{0,4}/g;
// The value after a separator: quoted, to the closing quote (group 1 or 2), or to the end of the
// line when it has none (a value cut by a read limit); or bare. Tried once, at the separator
// (sticky), and the quoted runs cannot backtrack into each other, so it is linear in the value.
const VALUE = /"(?:[^"\\\n]|\\.)*(?:(")|[^\n]*)|'(?:[^'\\\n]|\\.)*(?:(')|[^\n]*)|[^\s"'&,;}\]]+/y;

/** The longest line the patterns run on; the rest is dropped before masking. */
export const MAX_RAW_LINE_CHARS = 8 * 1024;

/** A key (a preference, a column, a header) that names a secret, whose values are masked whole. */
export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key);
}

/** Mask token-like values: auth scheme values, JWTs, and values of keys that name a secret (`password=`, `"access_token": "..."`). */
export function maskTokens(text: string): string {
  return maskKeyValues(text.replace(AUTH_SCHEME, (_m, scheme: string) => `${scheme} ${REDACTED}`).replace(JWT, REDACTED));
}

/**
 * Masks the value of every key that names a secret. A key that does not is passed over and the
 * scan goes on from its separator, so `user=password=hunter2` still masks `hunter2`.
 */
function maskKeyValues(text: string): string {
  let out = '';
  let last = 0;
  KEY_SEP.lastIndex = 0;
  for (let m = KEY_SEP.exec(text); m; m = KEY_SEP.exec(text)) {
    const end = m.index + m[0].length;
    if (!SECRET_KEY.test(m[1] ?? m[2] ?? m[3] ?? '')) continue;
    VALUE.lastIndex = end;
    const v = VALUE.exec(text);
    const value = v?.[0];
    if (!v || !value) continue;
    const quote = value[0] === '"' || value[0] === "'" ? value[0] : '';
    // The closing quote, when the value has one (an unclosed value is masked to the end of the line).
    const closing = v[1] ?? v[2] ?? '';
    if (value.slice(quote.length, value.length - closing.length) === REDACTED) continue;
    out += `${text.slice(last, end)}${quote}${REDACTED}${closing}`;
    last = end + value.length;
    KEY_SEP.lastIndex = last;
  }
  return out + text.slice(last);
}

/**
 * The session's log capture: a private temp directory holding the driver's log file, and the file
 * offsets `get_app_logs` reads from (`marks`).
 */
export class HostLogCapture {
  /** File offsets: where the last act_on_device call began, and where the last get_app_logs call ended. */
  readonly marks = { act: 0, read: 0 };
  /** The app's process ids and (iOS) process names learned so far, and the offset scanned up to. */
  readonly learned = { pids: new Set<number>(), processes: new Set<string>(), scanned: 0 };
  /** The driver's start call, which may still run after a start that timed out. */
  private starting: Promise<void> | undefined;

  private constructor(
    readonly dir: string,
    readonly file: string,
    /** Why there is no capture (the driver cannot, or its start failed); undefined while it runs. */
    public unavailable: string | undefined,
  ) {}

  /**
   * Start `driver`'s log capture into a new private directory. Never rejects: a driver without log
   * capture, or a start that fails or takes over LOG_START_TIMEOUT_MS, gives a capture that says why.
   */
  static async start(driver: Driver, signal: AbortSignal): Promise<HostLogCapture> {
    let dir: string;
    try {
      dir = await mkdtemp(path.join(tmpdir(), 'apollo-host-logs-'));
    } catch (err) {
      return new HostLogCapture('', '', `no temp directory for the device log: ${err instanceof Error ? err.message : String(err)}`);
    }
    const file = path.join(dir, 'device.log');
    if (typeof driver.startLogCapture !== 'function') {
      return new HostLogCapture(dir, file, `the ${driver.device.platform} driver of ${driver.device.id} cannot capture device logs`);
    }
    const start = driver.startLogCapture.bind(driver);
    const starting = Promise.resolve().then(() => start(file));
    try {
      const timeout = AbortSignal.timeout(LOG_START_TIMEOUT_MS);
      const limit = AbortSignal.any([signal, timeout]);
      await new Promise<void>((resolve, reject) => {
        const onAbort = (): void =>
          reject(timeout.aborted && !signal.aborted ? new Error(`log capture did not start within ${LOG_START_TIMEOUT_MS / 1000} s`) : limit.reason);
        if (limit.aborted) return onAbort();
        limit.addEventListener('abort', onAbort, { once: true });
        starting.then(resolve, reject).finally(() => limit.removeEventListener('abort', onAbort));
      });
      return new HostLogCapture(dir, file, undefined);
    } catch (err) {
      const capture = new HostLogCapture(dir, file, `device log capture failed to start: ${err instanceof Error ? err.message : String(err)}`);
      capture.starting = starting;
      return capture;
    }
  }

  /** The log file's size now (0 when there is none yet). */
  async size(): Promise<number> {
    try {
      return (await stat(this.file)).size;
    } catch {
      return 0;
    }
  }

  /**
   * The complete lines between `from` and the end of the file, at most MAX_LOG_READ_BYTES from the
   * end back (`cut`: earlier lines of the window were left out). Also returns the end offset.
   */
  async read(from: number): Promise<{ lines: string[]; offsets: number[]; end: number; cut: boolean }> {
    const size = await this.size();
    const start = Math.max(Math.min(from, size), size - MAX_LOG_READ_BYTES);
    const r = await this.readRange(start, size);
    return { ...r, cut: start > from };
  }

  /**
   * The complete lines that start in [from, to): a line `from` falls inside (an offset taken while it
   * was being written, or a cut window) is left out, and so is a last line without its newline yet.
   * `end` is the offset after the last line returned (`from` when there is none); `offsets` holds
   * the file offset of each line.
   */
  async readRange(from: number, to: number): Promise<{ lines: string[]; offsets: number[]; end: number }> {
    if (to <= from) return { lines: [], offsets: [], end: from };
    const at = from > 0 ? from - 1 : 0; // one byte back: does `from` start a line?
    const fh = await open(this.file, 'r');
    let buf: Buffer;
    try {
      buf = Buffer.alloc(to - at);
      const { bytesRead } = await fh.read(buf, 0, buf.length, at);
      buf = buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
    const first = from > 0 ? buf.indexOf(0x0a) + 1 : 0; // after the newline that ends the line before (or the partial one)
    const nl = buf.lastIndexOf(0x0a);
    if (first <= 0 && from > 0) return { lines: [], offsets: [], end: from };
    if (nl < first) return { lines: [], offsets: [], end: at + first };
    const lines: string[] = [];
    const offsets: number[] = [];
    for (let pos = first; pos < nl;) {
      let e = buf.indexOf(0x0a, pos);
      if (e < 0 || e > nl) e = nl;
      const stop = e > pos && buf[e - 1] === 0x0d ? e - 1 : e;
      if (stop > pos) {
        lines.push(buf.subarray(pos, stop).toString('utf8'));
        offsets.push(at + pos);
      }
      pos = e + 1;
    }
    return { lines, offsets, end: at + nl + 1 };
  }

  /**
   * Learn the app's processes (learnApp) from every line not scanned yet, in chunks of at most
   * MAX_LOG_READ_BYTES, so a process the log named long before a window is still known.
   */
  async learn(appId: string): Promise<void> {
    const size = await this.size();
    while (this.learned.scanned < size) {
      const r = await this.readRange(this.learned.scanned, Math.min(size, this.learned.scanned + MAX_LOG_READ_BYTES));
      if (r.end <= this.learned.scanned) {
        // A line longer than a chunk: skipped (the next read starts inside it, so it is left out). Else one still being written.
        if (size - this.learned.scanned > MAX_LOG_READ_BYTES) {
          this.learned.scanned += MAX_LOG_READ_BYTES;
          continue;
        }
        break;
      }
      learnApp(r.lines.map(parseLogLine), appId, this.learned.pids, this.learned.processes);
      this.learned.scanned = r.end;
    }
  }

  /** Stop the driver's capture (when it runs) and delete the directory. Never rejects. */
  async stop(driver: Driver): Promise<void> {
    if (this.starting) {
      // A start that timed out may still have started the capture: wait briefly, then stop it too.
      const started = await Promise.race([this.starting.then(() => true, () => false), new Promise<false>((r) => setTimeout(r, 2_000, false).unref())]);
      if (started) await driver.stopLogCapture?.().catch(() => undefined);
      this.starting = undefined;
    } else if (this.unavailable === undefined) await driver.stopLogCapture?.().catch(() => undefined);
    this.unavailable ??= 'the session ended';
    if (this.dir) await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export interface LogQuery {
  since: 'session' | 'last_act' | 'last_read';
  scope: 'app' | 'all';
  minLevel?: LogLevel;
  /** Case-insensitive substring a returned line must hold (after masking). */
  match?: string;
  maxLines: number;
}

export interface LogResult {
  lines: string[];
  /** Lines that passed the filters, before the maxLines tail. */
  matched: number;
  /** Lines were left out: earlier than the read window, or over maxLines. */
  truncated: boolean;
  crashes: Crash[];
  /** What was left out and which of `get_app_logs`' parameters get it (logCutNotes); empty when nothing was. */
  warnings: string[];
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/**
 * What a `get_app_logs` result left out, each with what to do about it in the tool's own parameters:
 * `left` matching lines before the `limit` tail, the part of the `window` before its last
 * MAX_LOG_READ_BYTES, and `crashesLeft` crash reports before the latest MAX_CRASHES.
 */
export function logCutNotes(cut: { left: number; limit: number; window: boolean; crashesLeft: number }): string[] {
  const shorter = 'read a shorter window (since: "last_act" or "last_read")';
  const notes: string[] = [];
  if (cut.left > 0) {
    notes.push(
      `${plural(cut.left, 'earlier matching line')} not returned: ` +
        (cut.limit < MAX_LOG_LINES
          ? `raise limit (this call: ${cut.limit}, at most ${MAX_LOG_LINES}), or narrow with match or minLevel`
          : `limit is at its maximum (${MAX_LOG_LINES}); narrow with match or minLevel, or ${shorter}`),
    );
  }
  if (cut.window) notes.push(`the log before the last ${MAX_LOG_READ_BYTES / (1024 * 1024)} MiB of this window was not read: ${shorter}`);
  if (cut.crashesLeft > 0) notes.push(`${plural(cut.crashesLeft, 'earlier crash report')} not returned (the latest ${MAX_CRASHES} are): ${shorter}`);
  return notes;
}

const levelRank = (l: LogLevel | undefined): number => (l === undefined ? -1 : LOG_LEVELS.indexOf(l));

/**
 * Filter and mask `raw` lines. `filter` is the app filter (undefined: every line). A continuation
 * line (no header) goes with the line before it. `scrub` masks a line (redactor and session mask);
 * maskTokens runs after it. `offsets` (the file offset of each line, when read from the capture)
 * give each crash its `offset`.
 */
export function selectLogLines(
  raw: readonly string[],
  query: LogQuery,
  filter: AppFilter | undefined,
  scrub: (text: string) => string,
  cut: boolean,
  offsets?: readonly number[],
): LogResult {
  const parsed = raw.map(parseLogLine);
  const pids = new Set(filter?.pids ?? []);
  const processes = new Set(filter?.processes ?? []);
  if (filter) learnApp(parsed, filter.appId, pids, processes);
  const app = filter ? { ...filter, pids, processes } : undefined;
  const clean = (line: string): string => {
    // The redactor and mask (literal matching) see the whole line, so a secret is not cut in two first.
    const scrubbed = scrub(line);
    const masked = maskTokens(scrubbed.length > MAX_RAW_LINE_CHARS ? scrubbed.slice(0, MAX_RAW_LINE_CHARS) : scrubbed);
    return masked.length > MAX_LOG_LINE_CHARS ? `${masked.slice(0, MAX_LOG_LINE_CHARS)}…` : masked;
  };
  const min = query.minLevel ? levelRank(query.minLevel) : -1;
  const needle = query.match?.toLowerCase();
  const kept: string[] = [];
  let prevKept = false;
  for (const line of parsed) {
    const header = line.pid !== undefined || line.tag !== undefined || line.process !== undefined;
    let keep: boolean;
    if (!header) keep = prevKept;
    else {
      keep = (!app || isAppLine(line, app)) && (min < 0 || levelRank(line.level) >= min);
      prevKept = keep;
    }
    if (!keep) continue;
    const text = clean(line.raw);
    if (needle && !text.toLowerCase().includes(needle)) continue;
    kept.push(text);
  }
  const reports = findCrashes(parsed, (report) => !app || report.some((l) => isAppLine(l, app)));
  const index = offsets ? new Map(parsed.map((l, i) => [l, i])) : undefined;
  const crashes = reports.slice(-MAX_CRASHES).map((r): Crash => {
    const offset = index ? offsets![index.get(r[0]!)!] : undefined;
    return { text: r.map((l) => clean(l.raw)).join('\n'), ...(offset !== undefined ? { offset } : {}) };
  });
  const tail = kept.slice(-query.maxLines);
  const warnings = logCutNotes({ left: kept.length - tail.length, limit: query.maxLines, window: cut, crashesLeft: reports.length - crashes.length });
  return { lines: tail, matched: kept.length, truncated: cut || tail.length < kept.length, crashes, warnings };
}
