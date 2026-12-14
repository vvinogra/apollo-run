import { constants as fsConstants } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { assertRunId, openInside } from '@appolo/security';
import { ROOT_RUN_ID, SUMMARY_FILE, compareRuns, parseSummary, toRunListEntry, type RunListEntry } from './app/model.js';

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

async function readRun(dir: string, id: string, parts: readonly string[]): Promise<RunListEntry | undefined> {
  try {
    const summary = parseSummary(JSON.parse((await readFileInside(dir, [...parts, SUMMARY_FILE], MAX_SUMMARY_BYTES)).toString('utf8')));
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
 * subdirectory whose name is a valid run id (symlinked directories are skipped), newest first.
 * A summary.json that cannot be read or is not one runSummaryJson wrote is left out.
 */
export async function listRuns(dir: string): Promise<RunListEntry[]> {
  const runs: (RunListEntry | undefined)[] = [await readRun(dir, ROOT_RUN_ID, [])];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || NOT_RUNS.has(entry.name) || !isRunId(entry.name)) continue;
    runs.push(await readRun(dir, entry.name, [entry.name]));
  }
  return runs.filter((r): r is RunListEntry => r !== undefined).sort(compareRuns);
}
