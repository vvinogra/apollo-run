import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PLATFORM_SKIP_TYPE, SUMMARY_JSON_FILE } from './reports.js';
import { SUMMARY_SCHEMA_VERSION } from './summary-schema.js';

/**
 * `apollo-run run --last-failed` (openspec/specs/ci-reporting, "Rerun the tests that did not
 * pass"): which tests of the previous run to run again, read from the `summary.json` it left in
 * the artifacts dir.
 *
 * A test did not pass when its status is `failed` or `error`, `flaky` with `--strict` (a flaky test
 * fails a strict run), or `skipped` for any reason but its platform: a test a killed run never
 * finished (`not-finished`, in a summary whose `state` is still `running`), one a stopped run did
 * not start (`budget`, `cancelled`, `aborted`), and one skipped because no device of its platform
 * was connected (`noDevice`). A test skipped for the platform the run asked for did not fail.
 *
 * Nothing is kept beside the summary: the rerun writes its own, so the next `--last-failed` reads
 * what still does not pass. A rerun narrowed by paths, a suite, tags or --platform does not rerun
 * every test that did not pass: it lists the others under `notRerun` in its summary, and they are
 * read from there as well.
 */

/** One test of the previous run that did not pass. */
export interface LastFailedTest {
  id: string;
  /** The test file relative to the workspace root, as the summary has it; null when it has none. */
  file: string | null;
  status: string;
  type: string | null;
  /** The params row it ran with; absent for a test without params. */
  params?: Readonly<Record<string, string>>;
  /** It was skipped only because no device of its platform was connected. */
  noDevice?: boolean;
}

/** A params row the previous run listed, whatever its outcome. */
export type LastRow = Required<Pick<LastFailedTest, 'id' | 'params'>>;

export interface LastFailed {
  /** The summary that was read, as given (`shown`, else its path). */
  from: string;
  /** How many tests the previous run listed. */
  total: number;
  /** The previous run did not end (`state: running`): it was killed, or is still going. */
  unfinished: boolean;
  /** The tests that did not pass, in the summary's order. */
  tests: LastFailedTest[];
  /** Every params row the run listed: what tells an edited row from one that did not fail. Default: those of `tests`. */
  rows?: LastRow[];
}

/**
 * The previous summary cannot be used (code `no_previous_run`): the message says which file and
 * why, `hint` what to do when it is not the code's own hint.
 */
export class LastFailedError extends Error {
  override readonly name = 'LastFailedError';
  constructor(message: string, readonly hint?: string) {
    super(message);
  }
}

const AGAIN = 'Run the tests once without --last-failed to write a new one.';
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Whether a summary's test is run again by `--last-failed`. */
export function didNotPass(test: { status: string; type?: string | null; noDevice?: boolean | undefined }, strict: boolean): boolean {
  if (test.status === 'failed' || test.status === 'error') return true;
  if (test.status === 'flaky') return strict;
  return test.status === 'skipped' && (test.type !== PLATFORM_SKIP_TYPE || test.noDevice === true);
}

/** A summary's `params`: an object of strings, else none. */
function paramsOf(value: unknown): Readonly<Record<string, string>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return Object.values(value).every((v) => typeof v === 'string') ? value as Record<string, string> : undefined;
}

/**
 * The tests of the previous run that did not pass, from `summary.json` in `artifactsDir`: those in
 * `tests`, then those it carried over in `notRerun`. Throws a
 * LastFailedError (message and hint) when there is none, it cannot be read, it is not JSON, it is not a summary, or
 * its `schemaVersion` is not this version's. Reads only what it needs of each test (`id`, `status`,
 * `type`, `file`, `params`, `noDevice`), so a summary with fields added later is still read. `shown` is how messages name
 * the file (default: its path). Writes nothing.
 */
export async function readLastFailed(artifactsDir: string, options: { strict?: boolean; shown?: string } = {}): Promise<LastFailed> {
  const file = path.join(artifactsDir, SUMMARY_JSON_FILE);
  const from = options.shown ?? file;
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new LastFailedError(`--last-failed needs the previous run's summary, and there is no ${from}`);
    }
    throw new LastFailedError(`--last-failed cannot read ${from}: ${messageOf(err)}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new LastFailedError(`--last-failed cannot use ${from}: it is not valid JSON`, AGAIN);
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) {
    throw new LastFailedError(`--last-failed cannot use ${from}: it is not a run summary`, AGAIN);
  }
  const summary = doc as { schemaVersion?: unknown; state?: unknown; tests?: unknown; notRerun?: unknown };
  if (summary.schemaVersion !== SUMMARY_SCHEMA_VERSION) {
    const has = summary.schemaVersion === undefined ? 'no schemaVersion' : `schemaVersion ${JSON.stringify(summary.schemaVersion)}`;
    throw new LastFailedError(
      `--last-failed cannot use ${from}: it has ${has} and this apollo-run reads schemaVersion ${SUMMARY_SCHEMA_VERSION} (another version wrote it)`,
      AGAIN,
    );
  }
  if (!Array.isArray(summary.tests)) throw new LastFailedError(`--last-failed cannot use ${from}: it has no list of tests`, AGAIN);
  const tests: LastFailedTest[] = [];
  const rows: LastRow[] = [];
  /** One test of either list, checked. */
  const read = (raw: unknown, where: string): LastFailedTest => {
    const t = raw as { id?: unknown; status?: unknown; type?: unknown; file?: unknown; params?: unknown; noDevice?: unknown } | null;
    if (typeof t !== 'object' || t === null || typeof t.id !== 'string' || t.id === '' || typeof t.status !== 'string') {
      throw new LastFailedError(`--last-failed cannot use ${from}: ${where} has no id or status`, AGAIN);
    }
    const params = paramsOf(t.params);
    return {
      id: t.id,
      file: typeof t.file === 'string' ? t.file : null,
      status: t.status,
      type: typeof t.type === 'string' ? t.type : null,
      ...(params ? { params } : {}),
      ...(t.noDevice === true ? { noDevice: true } : {}),
    };
  };
  const key = (t: LastFailedTest): string => JSON.stringify([t.id, t.params ?? null]);
  const seen = new Set<string>();
  const take = (test: LastFailedTest): void => {
    if (test.params) rows.push({ id: test.id, params: test.params });
    if (!didNotPass(test, options.strict ?? false) || seen.has(key(test))) return;
    seen.add(key(test));
    tests.push(test);
  };
  for (const [i, raw] of (summary.tests as unknown[]).entries()) take(read(raw, `tests[${i}]`));
  if (summary.notRerun !== undefined) {
    if (!Array.isArray(summary.notRerun)) throw new LastFailedError(`--last-failed cannot use ${from}: notRerun is not a list`, AGAIN);
    for (const [i, raw] of (summary.notRerun as unknown[]).entries()) take(read(raw, `notRerun[${i}]`));
  }
  return { from, total: summary.tests.length, unfinished: summary.state === 'running', tests, ...(rows.length ? { rows } : {}) };
}
