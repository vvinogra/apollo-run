/**
 * Read-only access to a debuggable app's own data (`run-as <pkg> ls -la` / `cat`) and the app's
 * performance counters (`dumpsys gfxinfo` / `meminfo`), for the host tools get_app_state and
 * get_app_performance.
 * Every command goes through the AdbShellPolicy allowlist (paths relative to the app's data
 * directory, no `..`, no leading `-`; the package checked against the lease's lock).
 */
import { assertAppDataPath, assertPackageName } from '@apollo-run/security';
import { AppDataError, type AppDataEntry, type AppDataRead, type AppPerf, type FrameStats } from '../types.js';
import type { Spawner } from '../core/process.js';
import type { Adb } from './adb.js';

const LS_LINE = /^([-dlcbps])[rwxsStT-]{9}\S*\s+\d+\s+\S+\s+\S+\s+(\d+)\s+(\d{4}-\d\d-\d\d \d\d:\d\d)\s(.+)$/;

/** Entries of `ls -la` (toybox), without `.` and `..`; a link's ` -> target` is dropped. */
export function parseLsLa(out: string): AppDataEntry[] {
  const entries: AppDataEntry[] = [];
  for (const raw of out.split('\n')) {
    const m = LS_LINE.exec(raw.replace(/\r$/, ''));
    if (!m) continue;
    const kind = m[1]!;
    let name = m[4]!;
    if (kind === 'l') {
      const arrow = name.indexOf(' -> ');
      if (arrow >= 0) name = name.slice(0, arrow);
    }
    if (name === '.' || name === '..') continue;
    const type = kind === '-' ? 'file' : kind === 'd' ? 'dir' : kind === 'l' ? 'link' : 'other';
    entries.push({ name: name.slice(name.lastIndexOf('/') + 1) || name, type, size: type === 'dir' ? null : Number(m[2]), modified: m[3]! });
  }
  return entries;
}

/** An AppDataError for `run-as`'s known failures, else undefined. */
export function runAsError(appId: string, path: string, text: string): AppDataError | undefined {
  if (/not debuggable/i.test(text)) return new AppDataError('not_debuggable', `${appId} is not debuggable: run-as needs a debuggable build of the app`);
  if (/unknown package|not an application|package not installed/i.test(text)) return new AppDataError('not_found', `${appId} is not installed`);
  if (/No such file or directory/i.test(text)) return new AppDataError('not_found', `no ${path} in ${appId}'s data`);
  if (/Is a directory/i.test(text)) return new AppDataError('not_a_file', `${path} is not a file`);
  if (/Permission denied/i.test(text)) return new AppDataError('not_found', `${path} in ${appId}'s data cannot be read (permission denied)`);
  return undefined;
}

/**
 * Every directory above `path` (`a` and `a/b` for `a/b/c`) is a real directory, not a link: `ls`
 * and `cat` follow a linked directory, which could lead out of the app's data (to shared storage,
 * or another world-readable place). One `run-as <pkg> ls -lad <dir>` per level; refused with
 * AppDataError `not_found` naming the link.
 */
export async function assertNoLinkedParents(adb: Adb, serial: string, appId: string, path: string, signal?: AbortSignal): Promise<void> {
  const segments = path.split('/');
  for (let i = 1; i < segments.length; i++) {
    const dir = segments.slice(0, i).join('/');
    const entry = await androidStatAppData(adb, serial, appId, dir, signal);
    if (!entry || entry.type !== 'dir') {
      throw new AppDataError('not_found', `${dir} in ${appId}'s data is ${entry?.type === 'link' ? 'a link' : 'not a directory'}: app data reads do not follow links out of the app's data`);
    }
  }
}

export async function androidListAppData(adb: Adb, serial: string, appId: string, path: string, signal?: AbortSignal): Promise<AppDataEntry[]> {
  assertPackageName(appId);
  assertAppDataPath(path);
  await assertNoLinkedParents(adb, serial, appId, path, signal);
  if (path !== '.') {
    // A link itself is listed as the link, never followed (`ls -la <link-to-dir>` lists the target).
    const self = await androidStatAppData(adb, serial, appId, path, signal);
    if (self?.type === 'link') return [self];
  }
  const r = await adb.shell(serial, ['run-as', appId, 'ls', '-la', path], { signal, timeoutMs: 15_000 });
  const text = `${r.stderr}\n${r.stdout}`;
  if (r.code !== 0) throw runAsError(appId, path, text) ?? new Error(`run-as ${appId} ls ${path} failed (${r.code}): ${text.trim().slice(0, 300)}`);
  return parseLsLa(r.stdout);
}

/**
 * `path` itself (`run-as <pkg> ls -lad <path>`), never a directory's children: the one entry, whose
 * name must be the path's last segment.
 */
export async function androidStatAppData(adb: Adb, serial: string, appId: string, path: string, signal?: AbortSignal): Promise<AppDataEntry | undefined> {
  assertPackageName(appId);
  assertAppDataPath(path);
  const r = await adb.shell(serial, ['run-as', appId, 'ls', '-lad', path], { signal, timeoutMs: 15_000 });
  const text = `${r.stderr}\n${r.stdout}`;
  if (r.code !== 0) throw runAsError(appId, path, text) ?? new Error(`run-as ${appId} ls ${path} failed (${r.code}): ${text.trim().slice(0, 300)}`);
  const listed = parseLsLa(r.stdout);
  const base = path.slice(path.lastIndexOf('/') + 1);
  return listed.length === 1 && listed[0]!.name === base ? listed[0] : undefined;
}

/** Error text `run-as` or `cat` printed where file bytes were expected (exec-out merges stderr into stdout). */
const ERROR_TEXT = /^(?:run-as|cat|\/system\/bin\/sh|sh): /;

/**
 * The first `maxBytes` of one file, binary-safe: `ls -lad` first (debuggable, exists, a regular
 * file, its size), then `adb exec-out run-as <pkg> cat <path>` streamed and stopped once enough
 * arrived. exec-out merges the device's stderr into stdout, so a short read, or bytes that start
 * like `run-as:` / `cat:` error text, are an error, never data.
 */
export async function androidReadAppData(adb: Adb, spawn: Spawner, serial: string, appId: string, path: string, maxBytes: number, signal?: AbortSignal): Promise<AppDataRead> {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) throw new TypeError(`invalid maxBytes: ${String(maxBytes)}`);
  if (path === '.') throw new AppDataError('not_a_file', 'the app\'s data directory is not a file');
  assertAppDataPath(path);
  await assertNoLinkedParents(adb, serial, appId, path, signal);
  const entry = await androidStatAppData(adb, serial, appId, path, signal);
  if (!entry || entry.type !== 'file' || entry.size === null) throw new AppDataError('not_a_file', `${path} is not a file`);
  const want = Math.min(entry.size, maxBytes);
  // At least 512 bytes when the file has them, so error text is seen whole even for a small maxBytes.
  const fetch = Math.min(entry.size, Math.max(want, 512));
  const { data: got, stderr } = want === 0 ? { data: Buffer.alloc(0), stderr: '' } : await streamExecOut(adb, spawn, serial, ['run-as', appId, 'cat', path], fetch, signal);
  const data = got.subarray(0, want);
  const head = got.subarray(0, 512).toString('utf8');
  const looksLikeError = ERROR_TEXT.test(head) ? runAsError(appId, path, head) : undefined;
  if (looksLikeError) throw looksLikeError;
  if (got.length < fetch) {
    const why = `${stderr}\n${head}`;
    throw runAsError(appId, path, why) ?? new Error(`reading ${path} of ${appId} stopped after ${got.length} of ${fetch} bytes${stderr ? `: ${stderr.trim().slice(0, 300)}` : ''}`);
  }
  return { data, truncated: entry.size > maxBytes };
}

/**
 * stdout of `adb exec-out <argv>` (policy-checked), at most `want` bytes, and the start of its
 * stderr; the process is stopped once the bytes arrived. Done when stdout ends (not when the
 * process exits: its last bytes may still be in the pipe).
 */
async function streamExecOut(adb: Adb, spawn: Spawner, serial: string, argv: readonly string[], want: number, signal?: AbortSignal): Promise<{ data: Buffer; stderr: string }> {
  signal?.throwIfAborted();
  const child = spawn(adb.path, adb.execOutSpawnArgs(serial, argv), { env: adb.env });
  const chunks: Buffer[] = [];
  let size = 0;
  const stderr: Buffer[] = [];
  const onAbort = (): void => { child.kill('SIGKILL'); };
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(onAbort, 120_000);
  try {
    await new Promise<void>((resolve) => {
      child.stdout?.on('data', (d: Buffer) => {
        if (size >= want) return;
        const part = d.length > want - size ? d.subarray(0, want - size) : d;
        chunks.push(part);
        size += part.length;
        if (size >= want) { child.kill('SIGTERM'); resolve(); }
      });
      child.stderr?.on('data', (d: Buffer) => { if (stderr.length < 16) stderr.push(d); });
      if (child.stdout) {
        child.stdout.once('end', () => resolve());
        child.stdout.once('close', () => resolve());
        child.stdout.once('error', () => resolve());
      } else void child.exited.then(() => resolve());
      // A child that could not start never opens stdout.
      void child.exited.then(() => { if (child.spawnError?.()) resolve(); });
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
  signal?.throwIfAborted();
  const err = child.spawnError?.();
  if (err) throw err;
  return { data: Buffer.concat(chunks), stderr: Buffer.concat(stderr).toString('utf8') };
}

const NO_PROCESS = /No process found for/i;

/**
 * The block of `out` for the process named exactly `[pkg]` (not `[pkg:remote]`), from its
 * `** ... [pkg] **` header to the next header; all of `out` when it has no such headers (older
 * formats). Undefined when headers exist but none names `pkg`.
 */
export function processBlock(out: string, pkg: string | undefined): string | undefined {
  if (pkg === undefined) return out;
  const headers = [...out.matchAll(/^\*\*.*?\[([^\]\n]*)\][^\n]*\*\*\s*$/gm)];
  if (headers.length === 0) return out;
  const i = headers.findIndex((h) => h[1] === pkg);
  if (i < 0) return undefined;
  const start = headers[i]!.index!;
  const end = headers[i + 1]?.index ?? out.length;
  return out.slice(start, end);
}

/**
 * `dumpsys gfxinfo <pkg>`'s summary of the `[pkg]` process (not `:remote` ones); null when it
 * lists no frames (the app is not running, or Android 5 and older, which print no summary).
 */
export function parseGfxinfo(all: string, pkg?: string): FrameStats | null {
  const out = processBlock(all, pkg);
  if (out === undefined) return null;
  const total = /Total frames rendered:\s*(\d+)/.exec(out);
  if (!total) return null;
  const janky = /Janky frames:\s*(\d+)\s*\(\s*([\d.]+)\s*%\s*\)/.exec(out);
  const pct = (n: number): number | null => {
    const m = new RegExp(`^\\s*${n}th percentile:\\s*(\\d+(?:\\.\\d+)?)\\s*ms`, 'm').exec(out);
    return m ? Number(m[1]) : null;
  };
  const totalFrames = Number(total[1]);
  const jankyFrames = janky ? Number(janky[1]) : 0;
  return {
    totalFrames,
    jankyFrames,
    jankyPercent: janky ? Number(janky[2]) : totalFrames > 0 ? Math.round((jankyFrames / totalFrames) * 10_000) / 100 : 0,
    p50Ms: pct(50),
    p90Ms: pct(90),
    p95Ms: pct(95),
    p99Ms: pct(99),
    statsSince: /Stats since:\s*(\d+)\s*ns/.exec(out)?.[1] ?? null,
  };
}

/**
 * `dumpsys meminfo <pkg>` of the `[pkg]` process: TOTAL PSS (and TOTAL RSS when listed) in KB;
 * null when the app is not running. Android 10+ prints `TOTAL PSS:`, Android 6-9 the App
 * Summary's `TOTAL:`, older ones only the table's `TOTAL` row.
 */
export function parseMeminfo(all: string, pkg?: string): { totalPssKb: number | null; rssKb: number | null } | null {
  if (NO_PROCESS.test(all)) return null;
  const out = processBlock(all, pkg);
  if (out === undefined) return null;
  const pss = /TOTAL PSS:\s*(\d+)/.exec(out)?.[1] ?? /^\s*TOTAL:\s+(\d+)/m.exec(out)?.[1] ?? /^\s*TOTAL\s+(\d+)/m.exec(out)?.[1];
  const rss = /TOTAL RSS:\s*(\d+)/.exec(out)?.[1];
  if (pss === undefined && rss === undefined) return null;
  return { totalPssKb: pss !== undefined ? Number(pss) : null, rssKb: rss !== undefined ? Number(rss) : null };
}

export async function androidAppPerf(adb: Adb, serial: string, appId: string, opts: { reset?: boolean; signal?: AbortSignal } = {}): Promise<AppPerf> {
  assertPackageName(appId);
  const o = { signal: opts.signal, timeoutMs: 20_000 };
  if (opts.reset) await adb.shellChecked(serial, ['dumpsys', 'gfxinfo', appId, 'reset'], o);
  const gfx = await adb.shellChecked(serial, ['dumpsys', 'gfxinfo', appId], o);
  const mem = await adb.shellChecked(serial, ['dumpsys', 'meminfo', appId], o);
  const notes: string[] = [];
  const frames = parseGfxinfo(gfx, appId);
  const memory = parseMeminfo(mem, appId);
  if (!frames || !memory) notes.push(NO_PROCESS.test(gfx + mem) ? `${appId} is not running` : 'dumpsys listed no statistics for the app');
  return { frames, memory, notes };
}
