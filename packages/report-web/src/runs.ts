import { constants as fsConstants, type Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { assertRunId, openInside, safeJoin } from '@appolo/security';
import {
  EVENTS_FILE,
  MAX_ATTEMPTS,
  ROOT_RUN_ID,
  SUMMARY_FILE,
  compareRuns,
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

interface ScanBudget {
  dirs: number;
}

/**
 * Every `events.jsonl` below `base`, the id being the path between them. Only directories that
 * readdir reports as such are entered (a symlink is never followed), names must pass isSafeSegment,
 * and the walk stops at MAX_ID_DEPTH levels, MAX_SCAN_DIRS directories or MAX_SCAN_ATTEMPTS files.
 */
async function walkTests(dir: string, base: readonly string[], id: string[], n: number, out: FoundAttempt[], budget: ScanBudget): Promise<void> {
  if (out.length >= MAX_SCAN_ATTEMPTS || budget.dirs <= 0) return;
  budget.dirs--;
  let entries: Dirent[];
  try {
    entries = await readdir(safeJoin(dir, ...base, ...id), { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    if (out.length >= MAX_SCAN_ATTEMPTS) return;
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
export async function scanAttempts(dir: string, runParts: readonly string[]): Promise<FoundAttempt[]> {
  const out: FoundAttempt[] = [];
  const budget: ScanBudget = { dirs: MAX_SCAN_DIRS };
  const tests = [...runParts, 'tests'];
  if (await isRealDir(dir, tests)) await walkTests(dir, tests, [], 1, out, budget);
  const attempts = [...runParts, 'attempts'];
  if (!(await isRealDir(dir, attempts))) return out;
  let names: string[];
  try {
    names = (await readdir(safeJoin(dir, ...attempts), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return out;
  }
  const retries = names.filter((s) => /^[1-9][0-9]{0,8}$/.test(s) && Number(s) >= 2 && Number(s) <= MAX_ATTEMPTS).sort((a, b) => Number(a) - Number(b));
  for (const name of retries) await walkTests(dir, [...attempts, name], [], Number(name), out, budget);
  return out;
}

/** A run that has started (its `tests/` dir is there) and has no summary.json yet. */
async function readLiveRun(dir: string, id: string, parts: readonly string[]): Promise<RunListEntry | undefined> {
  if (!(await isRealDir(dir, [...parts, 'tests']))) return undefined;
  const tests = new Set((await scanAttempts(dir, parts)).map((a) => a.testId)).size;
  return {
    id, suiteName: '', startedAt: null, durationMs: null, costUsd: null, budget: null, inProgress: true,
    totals: { tests, passed: 0, flaky: 0, failed: 0, errors: 0, skipped: 0 },
  };
}

async function readRun(dir: string, id: string, parts: readonly string[]): Promise<RunListEntry | undefined> {
  let text: Buffer;
  try {
    text = await readFileInside(dir, [...parts, SUMMARY_FILE], MAX_SUMMARY_BYTES);
  } catch (err) {
    // No summary.json yet: the run may still be in progress.
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? readLiveRun(dir, id, parts) : undefined;
  }
  try {
    const summary = parseSummary(JSON.parse(text.toString('utf8')));
    return summary ? toRunListEntry(id, summary) : undefined;
  } catch {
    return undefined;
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
 * is left out; a dir with no summary.json but a `tests/` dir is a run in progress (`inProgress`).
 */
export async function listRuns(dir: string): Promise<RunListEntry[]> {
  const runs: (RunListEntry | undefined)[] = [await readRun(dir, ROOT_RUN_ID, [])];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || NOT_RUNS.has(entry.name) || !isRunId(entry.name)) continue;
    runs.push(await readRun(dir, entry.name, [entry.name]));
  }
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
