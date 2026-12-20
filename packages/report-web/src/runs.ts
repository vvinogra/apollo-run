import { constants as fsConstants, type Dirent } from 'node:fs';
import { lstat, readdir, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { assertRunId, openInside, safeJoin } from '@apollo-run/security';
import {
  EVENTS_FILE,
  MAX_ATTEMPTS,
  ROOT_RUN_ID,
  SUMMARY_FILE,
  compareRuns,
  isRunningSummary,
  isSafeSegment,
  isTestId,
  parseSummary,
  toRunListEntry,
  type RunListEntry,
} from './app/model.js';

/** summary.json files larger than this are not read. */
export const MAX_SUMMARY_BYTES = 32 * 1024 * 1024;

/**
 * Open flags for files from the artifacts dir: read-only and non-blocking, so a FIFO (or another
 * special file) planted there opens at once and is then refused by the isFile check instead of
 * blocking a libuv thread until a writer shows up. O_NONBLOCK does not change reads of regular files.
 */
export const READ_FLAGS = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);

/** runSuite's own per-test trees: never a run of their own. */
const NOT_RUNS = new Set(['tests', 'attempts']);

/**
 * Read a regular file below `root`. The path, and every symlink on it, must stay inside `root`
 * (safeJoin), and the last component is opened with O_NOFOLLOW and O_NONBLOCK (a FIFO is refused,
 * not waited on). Throws otherwise, when it is not a regular file, or when it is larger than
 * `maxBytes`.
 */
export async function readFileInside(root: string, parts: readonly string[], maxBytes: number): Promise<Buffer> {
  const fh = await openInside(root, parts, READ_FLAGS);
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new Error('not a regular file');
    if (st.size > maxBytes) throw new Error(`larger than ${maxBytes} bytes`);
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

/**
 * Whether `parts` (below `dir`) is a directory itself, not a symlink to one: its parent is
 * resolved inside `dir` (safeJoin) and the last component is not followed.
 */
async function isRealDir(dir: string, parts: readonly string[]): Promise<boolean> {
  try {
    return (await lstat(path.join(safeJoin(dir, ...parts.slice(0, -1)), parts[parts.length - 1]!))).isDirectory();
  } catch {
    return false;
  }
}

/**
 * A run with no summary.json whose events have not changed for this long (ms) is unfinished: the
 * runner was most likely killed before it could write summary.json, so nothing will change any more.
 */
export const UNFINISHED_AFTER_MS = 10 * 60_000;

/** Directories one scan of a run's per-test trees looks into; the rest is not scanned. */
export const MAX_SCAN_DIRS = 8192;
/** events.jsonl files one scan reports; the rest is left out. */
export const MAX_SCAN_ATTEMPTS = 2048;
/** Directory levels of a test id (`auth/signup[0]` has two). */
const MAX_ID_DEPTH = 32;

/** An attempt's events.jsonl found on disk. */
export interface FoundAttempt {
  testId: string;
  /** Attempt.n. */
  n: number;
  /** Its path below the served dir, for openInside. */
  parts: string[];
}

/** What one scan of a run found. */
export interface RunScan {
  attempts: FoundAttempt[];
  /**
   * Every directory was read and no limit was hit, so an attempt left out of `attempts` is not on
   * disk (any more). False when a limit cut the walk short or a directory could not be read.
   */
  complete: boolean;
}

interface ScanBudget {
  dirs: number;
  complete: boolean;
}

/**
 * Every `events.jsonl` below `base`, the id being the path between them. Only directories that
 * readdir reports as such are entered (a symlink is never followed), names must pass isSafeSegment,
 * and the walk stops at MAX_ID_DEPTH levels, MAX_SCAN_DIRS directories or MAX_SCAN_ATTEMPTS files
 * (the last two, or a directory that cannot be read, mark the scan incomplete).
 */
async function walkTests(dir: string, base: readonly string[], id: string[], n: number, out: FoundAttempt[], budget: ScanBudget): Promise<void> {
  if (out.length >= MAX_SCAN_ATTEMPTS || budget.dirs <= 0) {
    budget.complete = false;
    return;
  }
  budget.dirs--;
  let entries: Dirent[];
  try {
    entries = await readdir(safeJoin(dir, ...base, ...id), { withFileTypes: true });
  } catch (err) {
    // Removed since its parent was read: nothing below it is on disk.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') budget.complete = false;
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    if (out.length >= MAX_SCAN_ATTEMPTS) {
      budget.complete = false;
      return;
    }
    if (e.name === EVENTS_FILE && e.isFile() && id.length > 0) {
      const testId = id.join('/');
      if (isTestId(testId)) out.push({ testId, n, parts: [...base, ...id, EVENTS_FILE] });
    } else if (e.isDirectory() && isSafeSegment(e.name) && id.length < MAX_ID_DEPTH) {
      await walkTests(dir, base, [...id, e.name], n, out, budget);
    }
  }
}

/**
 * The attempts of the run at `runParts` (below `dir`) that have an events.jsonl, as runSuite lays
 * them out: `tests/<id>/` for the first and `attempts/<n>/<id>/` for retry n (2 to MAX_ATTEMPTS).
 * Ordered by attempt, then by path. No file is opened.
 */
export async function scanRun(dir: string, runParts: readonly string[]): Promise<RunScan> {
  const out: FoundAttempt[] = [];
  const budget: ScanBudget = { dirs: MAX_SCAN_DIRS, complete: true };
  const tests = [...runParts, 'tests'];
  if (await isRealDir(dir, tests)) await walkTests(dir, tests, [], 1, out, budget);
  const attempts = [...runParts, 'attempts'];
  if (!(await isRealDir(dir, attempts))) return { attempts: out, complete: budget.complete };
  let names: string[];
  try {
    names = (await readdir(safeJoin(dir, ...attempts), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (err) {
    return { attempts: out, complete: budget.complete && (err as NodeJS.ErrnoException).code === 'ENOENT' };
  }
  const retries = names.filter((s) => /^[1-9][0-9]{0,8}$/.test(s) && Number(s) >= 2 && Number(s) <= MAX_ATTEMPTS).sort((a, b) => Number(a) - Number(b));
  for (const name of retries) await walkTests(dir, [...attempts, name], [], Number(name), out, budget);
  return { attempts: out, complete: budget.complete };
}

/** scanRun's attempts. */
export async function scanAttempts(dir: string, runParts: readonly string[]): Promise<FoundAttempt[]> {
  return (await scanRun(dir, runParts)).attempts;
}

/**
 * The mtime (ms) of `parts` below `dir` (`dir` itself when there are none), without following a
 * symlink at the last component; -Infinity when it cannot be read.
 */
export async function mtimeInside(dir: string, parts: readonly string[]): Promise<number> {
  try {
    const p = parts.length === 0 ? dir : path.join(safeJoin(dir, ...parts.slice(0, -1)), parts[parts.length - 1]!);
    return (await lstat(p)).mtimeMs;
  } catch {
    return Number.NEGATIVE_INFINITY;
  }
}

/** The mtimes of a run's dir, its `tests/` and its `attempts/` dir (mtimeInside; -Infinity for one that is not there). */
export interface RunDirStamp {
  run: number;
  tests: number;
  attempts: number;
  /** All three, as one string: the same when no entry was added to or removed from any of them. */
  key: string;
}

/**
 * The run's dirs' mtimes: they change when summary.json is written (the run's dir), a test with a
 * new top-level name starts (`tests/`) or a retry round starts (`attempts/`). Lines appended to an
 * events.jsonl, or a dir made deeper down, change none of them.
 */
export async function runDirStamp(dir: string, runParts: readonly string[]): Promise<RunDirStamp> {
  const [run, tests, attempts] = await Promise.all([mtimeInside(dir, runParts), mtimeInside(dir, [...runParts, 'tests']), mtimeInside(dir, [...runParts, 'attempts'])]);
  return { run, tests, attempts, key: `${run}:${tests}:${attempts}` };
}

/**
 * When the run at `runParts` last changed, as far as its events tell: the latest mtime of its
 * `tests/` dir (a test starts) and of the attempts' events.jsonl (a line is written), or of the
 * run's dir when neither is there. Stops at the first one at or after `since`.
 */
export async function lastChange(dir: string, runParts: readonly string[], attempts: readonly FoundAttempt[], since = Number.POSITIVE_INFINITY): Promise<number> {
  let latest = await mtimeInside(dir, [...runParts, 'tests']);
  for (const a of attempts) {
    if (latest >= since) return latest;
    latest = Math.max(latest, await mtimeInside(dir, a.parts));
  }
  return latest === Number.NEGATIVE_INFINITY ? mtimeInside(dir, runParts) : latest;
}

export interface ListRunsOptions {
  /** A run without summary.json is `unfinished` once its events have not changed for this long (ms). Default UNFINISHED_AFTER_MS. */
  unfinishedAfterMs?: number;
  /** The time to measure that against (ms). Default: now. */
  now?: number;
  /** What earlier calls found, reused where nothing it depends on changed (a server keeps one). */
  cache?: RunListCache;
}

/** How long listRuns reuses what it found for a run without summary.json whose dirs did not change, in ms. */
export const RUN_LIST_REUSE_MS = 30_000;

interface CachedRun {
  key: string;
  /** When it was found (ListRunsOptions.now). */
  at: number;
  entry: RunListEntry | undefined;
}

/**
 * What listRuns found for each run, so a request does not read every summary.json and walk every
 * run's dirs again. A summary.json is read again only when its dev, inode, size or mtime changed.
 * A run without one is walked again (scanRun, lastChange) when its dir, `tests/` or `attempts/`
 * changed (runDirStamp: summary.json appeared, a test or a retry started), and otherwise at most
 * every RUN_LIST_REUSE_MS: lines appended to an events.jsonl change no dir, so its count of tests
 * and whether it is unfinished can be that much behind. Runs no longer listed are forgotten.
 */
export class RunListCache {
  /** Runs read or walked again (not reused) so far, over every call. */
  computed = 0;
  private readonly runs = new Map<string, CachedRun>();

  /** The entry found for `id` under `key`, when it is no older than `maxAgeMs` at `now`. */
  get(id: string, key: string, now: number, maxAgeMs = Number.POSITIVE_INFINITY): CachedRun | undefined {
    const c = this.runs.get(id);
    return c && c.key === key && now >= c.at && now - c.at < maxAgeMs ? c : undefined;
  }

  set(id: string, key: string, now: number, entry: RunListEntry | undefined): RunListEntry | undefined {
    this.computed++;
    this.runs.set(id, { key, at: now, entry });
    return entry;
  }

  /** Forget the runs that are not in `ids`. */
  keep(ids: ReadonlySet<string>): void {
    for (const id of [...this.runs.keys()]) if (!ids.has(id)) this.runs.delete(id);
  }
}

/**
 * A run that has started (its `tests/` dir is there) and has no summary.json yet: `inProgress`, or
 * `unfinished` when its events have not changed for `unfinishedAfterMs` (lastChange).
 */
async function readLiveRun(dir: string, id: string, parts: readonly string[], opts: ListRunsOptions): Promise<RunListEntry | undefined> {
  if (!(await isRealDir(dir, [...parts, 'tests']))) return undefined;
  const { attempts } = await scanRun(dir, parts);
  const tests = new Set(attempts.map((a) => a.testId)).size;
  const since = (opts.now ?? Date.now()) - (opts.unfinishedAfterMs ?? UNFINISHED_AFTER_MS);
  const stopped = (await lastChange(dir, parts, attempts, since)) < since;
  return {
    id, suiteName: '', startedAt: null, durationMs: null, costUsd: null, budget: null,
    totals: { tests, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 },
    ...(stopped ? { unfinished: true as const } : { inProgress: true as const }),
  };
}

/** readLiveRun, or what the cache has for the run while its dirs are as they were (RunListCache). */
async function readLiveRunCached(dir: string, id: string, parts: readonly string[], opts: ListRunsOptions, now: number): Promise<RunListEntry | undefined> {
  const { cache } = opts;
  if (!cache) return readLiveRun(dir, id, parts, opts);
  const key = `live:${(await runDirStamp(dir, parts)).key}`;
  const hit = cache.get(id, key, now, RUN_LIST_REUSE_MS);
  if (hit) return hit.entry;
  return cache.set(id, key, now, await readLiveRun(dir, id, parts, opts));
}

/** The run a summary.json describes; `running` for one written while the run was still going (isRunningSummary). */
function parseRunEntry(id: string, text: Buffer): RunListEntry | 'running' | undefined {
  try {
    const value: unknown = JSON.parse(text.toString('utf8'));
    if (isRunningSummary(value)) return 'running';
    const summary = parseSummary(value);
    return summary ? toRunListEntry(id, summary) : undefined;
  } catch {
    return undefined;
  }
}

async function readRun(dir: string, id: string, parts: readonly string[], opts: ListRunsOptions): Promise<RunListEntry | undefined> {
  const now = opts.now ?? Date.now();
  // As readFileInside, with the file's stat as the cache key.
  let fh: FileHandle;
  try {
    fh = await openInside(dir, [...parts, SUMMARY_FILE], READ_FLAGS);
  } catch (err) {
    // No summary.json yet: the run may still be in progress.
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? readLiveRunCached(dir, id, parts, opts, now) : undefined;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_SUMMARY_BYTES) return undefined;
    const key = `summary:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
    const hit = opts.cache?.get(id, key, now);
    if (hit) return hit.entry;
    const entry = parseRunEntry(id, await fh.readFile());
    // Not the run's result yet: listed like a run with no summary.json (with that case's own cache key).
    if (entry === 'running') return await readLiveRunCached(dir, id, parts, opts, now);
    return opts.cache ? opts.cache.set(id, key, now, entry) : entry;
  } catch {
    return undefined;
  } finally {
    await fh.close();
  }
}

function isRunId(name: string): boolean {
  try {
    assertRunId(name);
    return true;
  } catch {
    return false;
  }
}

/**
 * The runs in an artifacts dir: its own summary.json (id ROOT_RUN_ID) and that of each direct
 * subdirectory whose name is a valid run id (symlinked directories are skipped), runs in progress
 * first, then newest first. A summary.json that cannot be read or is not one runSummaryJson wrote
 * is left out; a dir with no summary.json but a `tests/` dir is a run in progress (`inProgress`),
 * or `unfinished` once its events have not changed for `opts.unfinishedAfterMs`.
 */
export async function listRuns(dir: string, opts: ListRunsOptions = {}): Promise<RunListEntry[]> {
  const runs: (RunListEntry | undefined)[] = [await readRun(dir, ROOT_RUN_ID, [], opts)];
  const seen = new Set([ROOT_RUN_ID]);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || NOT_RUNS.has(entry.name) || !isRunId(entry.name)) continue;
    seen.add(entry.name);
    runs.push(await readRun(dir, entry.name, [entry.name], opts));
  }
  opts.cache?.keep(seen);
  return runs.filter((r): r is RunListEntry => r !== undefined).sort(compareRuns);
}

/**
 * The run a request names (`?run=`): ROOT_RUN_ID, or a direct subdirectory of `dir` that is a
 * valid run id and a directory itself (not a symlink), as listRuns finds them. Undefined otherwise.
 */
export async function resolveRun(dir: string, runId: string | null): Promise<{ id: string; parts: string[] } | undefined> {
  if (runId === ROOT_RUN_ID) return { id: runId, parts: [] };
  if (runId === null || NOT_RUNS.has(runId) || !isRunId(runId)) return undefined;
  return (await isRealDir(dir, [runId])) ? { id: runId, parts: [runId] } : undefined;
}
