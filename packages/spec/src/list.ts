import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { stepWarnings } from './compile.js';
import { listEnvNames, loadEnvFile, resolveEnv, type LoadedEnv } from './env.js';
import { formatIssue } from './errors.js';
import { FLOW_NAME, FlowLibrary } from './flows.js';
import { normalizeSelectors, selectTestFiles } from './selection.js';
import { duplicateIdIssues, loadSelected, loadSuite, selectForRun, type LoadedSuite } from './suite.js';
import { isWithin, isYamlFile, listTestFiles, listYamlFiles, realpathOr, toPosix, type Workspace } from './workspace.js';
import { YamlSource } from './yamlSource.js';

export interface ListTestsQuery {
  /** Only these files, directories or globs (relative to the tests dir or the workspace root). */
  tests?: readonly string[];
  /** Only tests with at least one of these tags. */
  tags?: readonly string[];
  /** Without tests with any of these tags. */
  excludeTags?: readonly string[];
  /** A suite (loadSuite): only what a run of it runs; `tests`, `tags` and `excludeTags` narrow it. */
  suite?: LoadedSuite;
  /** Only tests that can run on this platform. */
  platform?: 'android' | 'ios';
  /** Env name or file the tests are compiled with (default: dev, or the only env). */
  env?: string;
  /** What a relative env file path is relative to. Default: the workspace root. */
  cwd?: string;
  /** Tests listed; the rest are counted in `omittedTests`. Default: all. */
  limit?: number;
  signal?: AbortSignal;
}

export interface ListedTest {
  id: string;
  name: string;
  /** Relative to the workspace root; `apollo-run run` and run_tests take it as is. */
  file: string;
  description: string | null;
  tags: string[];
  /** null: any platform. */
  platforms: string[] | null;
  /** Device roles of a multi-device test; null for a one-device test. */
  devices: { role: string; platform: string | null }[] | null;
  /** The params row of a data-driven case. */
  params: Record<string, string> | null;
  retries: number;
  steps: number;
}

export interface ListedSuite {
  /** What `--suite` takes: the file name without its extension. */
  id: string;
  /** Relative to the workspace root. */
  file: string;
  name: string;
  description: string | null;
}

export interface TestListing {
  workspace: string;
  /** Relative to the workspace root. */
  testsDir: string;
  /** The env the tests were compiled with (`none` without env files); null when it could not be loaded. */
  env: string | null;
  tests: ListedTest[];
  omittedTests: number;
  /** Suite names: the files directly in the suites dir. */
  suites: string[];
  /** The suites that load, with what each file calls itself. */
  suiteDetails: ListedSuite[];
  /**
   * Test files that do not compile, two files with one test id and an env that could not be loaded;
   * without a selection, also suite, flow and env files that do not load.
   */
  problems: { file: string | null; message: string }[];
  /** Steps of the listed tests that pass but do less than they read like; they are not problems. */
  warnings: { file: string; message: string }[];
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A suite name `--suite` takes as a name; any other suite file is loaded by its path. */
const SUITE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/**
 * The workspace's tests as `apollo-run run` would compile them, without reading any secret: the env
 * file is loaded against an empty environment, so its secrets stay unset placeholders. With a
 * selection (tests, suite, tags, platform) it lists what that run takes, through the run's own code
 * (suite.ts). What does not load is in `problems`. Shared by `apollo-run list` and the MCP
 * `list_tests` tool.
 */
export async function listWorkspaceTests(ws: Workspace, query: ListTestsQuery = {}): Promise<TestListing> {
  const rel = (file: string): string => toPosix(path.relative(ws.root, file));
  const problems: { file: string | null; message: string }[] = [];
  let env: LoadedEnv | undefined;
  try {
    // No secret values: an empty environment leaves every secret unset, which compiling allows.
    env = await resolveEnv(ws, query.env, { processEnv: {}, cwd: query.cwd ?? ws.root });
  } catch (err) {
    problems.push({ file: null, message: `env: ${messageOf(err)}` });
  }
  const selection = query.suite || query.tests?.length
    ? await selectForRun(ws, query.suite, query.tests)
    : { files: await listTestFiles(ws), keeps: () => true };
  const flows = new FlowLibrary(ws.flowsDir);
  const { selected, skipped } = await loadSelected(
    selection,
    { workspace: ws, flows, env, suite: query.suite, tags: query.tags, excludeTags: query.excludeTags, platform: query.platform, signal: query.signal },
    (file, err) => problems.push({ file: rel(file), message: messageOf(err) }),
  );
  for (const issue of duplicateIdIssues([...selected, ...skipped.map((s) => s.test)])) {
    problems.push({ file: rel(issue.file), message: formatIssue(issue) });
  }
  // Only a listing of everything vouches for the files no selected test reads.
  const full = !query.suite && normalizeSelectors(query.tests).length === 0 && !query.tags?.length && !query.excludeTags?.length && !query.platform;
  const { suites, suiteDetails } = await listSuites(ws, full ? problems : undefined, query.signal);
  if (full) {
    const flowsShared = await sharing(ws, 'flowsDir');
    if (flowsShared !== 'all') await checkFlows(ws, flows, problems, query.signal, flowsShared === 'top');
    if ((await sharing(ws, 'envDir')) === 'none') await checkEnvs(ws, problems, query.signal);
  }
  const tests = selected.slice(0, query.limit ?? selected.length).map((t) => ({
    id: t.id,
    name: t.name,
    file: rel(t.file),
    description: t.description ?? null,
    tags: [...t.tags],
    platforms: t.platforms ? [...t.platforms] : null,
    devices: t.devices ? t.devices.map((d) => ({ role: d.role, platform: d.platform ?? null })) : null,
    params: t.params ? { ...t.params } : null,
    retries: t.retries,
    steps: t.setup.length + t.steps.length + t.expected_state.length,
  }));
  return {
    workspace: ws.root,
    testsDir: rel(ws.testsDir),
    env: env ? env.name : null,
    tests,
    omittedTests: selected.length - tests.length,
    suites,
    suiteDetails,
    problems,
    warnings: stepWarnings(selected, ws.root, query.platform),
  };
}

/**
 * Which files of one of the workspace's folders may be of another kind. `all`: it is the workspace
 * root (or above it), or also the tests or flows folder, which are read at any depth. `top`: only the
 * suites or env folder is the same one, and both are read without their subfolders. `none`: it holds
 * its own kind. Nothing says which kind a shared file is, and `run` reads it only when something
 * names it, so the listing does not judge it on its own.
 */
async function sharing(ws: Workspace, own: 'flowsDir' | 'envDir' | 'suitesDir'): Promise<'all' | 'top' | 'none'> {
  const real = await realpathOr(ws[own]);
  if (isWithin(real, await realpathOr(ws.root))) return 'all';
  const same: string[] = [];
  for (const other of ['testsDir', 'flowsDir', 'envDir', 'suitesDir'] as const) {
    if (other !== own && (await realpathOr(ws[other])) === real) same.push(other);
  }
  if (same.includes('testsDir') || same.includes('flowsDir')) return 'all';
  return same.length ? 'top' : 'none';
}

/** Whether a file has the key its kind always has (a suite `tests`, a flow `steps`); one that does not parse is searched as text. */
async function hasKey(file: string, key: 'tests' | 'steps'): Promise<boolean> {
  try {
    const { data } = await YamlSource.read(file);
    return typeof data === 'object' && data !== null && key in data;
  } catch {
    // The key may be quoted, and a byte order mark may come before the first line's.
    return new RegExp(`^\\uFEFF?(["']?)${key}\\1[ \\t]*:`, 'm').test(await readFile(file, 'utf8').catch(() => ''));
  }
}

/**
 * The suites in the suites dir, each loaded as `--suite <name>` loads it; in a shared folder only a
 * file with a `tests:` key is one. With `problems`, a suite that does not load, or whose `tests` name
 * no test, is reported there.
 */
async function listSuites(
  ws: Workspace,
  problems: TestListing['problems'] | undefined,
  signal: AbortSignal | undefined,
): Promise<Pick<TestListing, 'suites' | 'suiteDetails'>> {
  const files = (await listYamlFiles(ws.suitesDir, { within: ws.root, exclude: ws.configPath ? [ws.configPath] : [] }))
    .filter((f) => path.dirname(f) === path.resolve(ws.suitesDir));
  const nameOf = (file: string): string => path.basename(file).replace(/\.ya?ml$/i, '');
  const shared = (await sharing(ws, 'suitesDir')) !== 'none';
  const suites: string[] = [];
  const suiteDetails: ListedSuite[] = [];
  for (const id of [...new Set(files.map(nameOf))].sort()) {
    signal?.throwIfAborted();
    // The `.yaml` of the name before its `.yml`, as loadSuite picks them.
    const file = files.filter((f) => nameOf(f) === id).sort()[0]!;
    if (shared && !(await hasKey(file, 'tests'))) continue;
    suites.push(id);
    try {
      const suite = await loadSuite(ws, SUITE_NAME.test(id) && !isYamlFile(id) ? id : file);
      suiteDetails.push({ id, file: toPosix(path.relative(ws.root, suite.file)), name: suite.name, description: suite.description ?? null });
      if (problems) await selectTestFiles(ws, suite.tests);
    } catch (err) {
      problems?.push({ file: toPosix(path.relative(ws.root, file)), message: messageOf(err) });
    }
  }
  return { suites, suiteDetails };
}

/**
 * Load every flow a `flow:` value can name; one that another problem already names is not repeated.
 * With `shared` the folder also holds suites or env files: only a file with a `steps:` key is a flow
 * on its own, at the top or below, since neither a suite nor an env file has that key.
 */
async function checkFlows(ws: Workspace, flows: FlowLibrary, problems: TestListing['problems'], signal: AbortSignal | undefined, shared: boolean): Promise<void> {
  // Other folders under the flows dir are not flows; one the flows dir sits in is no reason to skip it.
  const exclude = [ws.envDir, ws.suitesDir, ws.testsDir, ...(ws.configPath ? [ws.configPath] : [])].filter((p) => !isWithin(p, ws.flowsDir));
  // One file per name, the one the library loads: `x.yaml` before `x.yml`.
  const byName = new Map<string, string>();
  for (const file of await listYamlFiles(ws.flowsDir, { within: ws.root, exclude })) {
    const name = toPosix(path.relative(ws.flowsDir, file)).replace(/\.ya?ml$/i, '');
    if (!byName.has(name) || /\.yaml$/i.test(file)) byName.set(name, file);
  }
  for (const [name, file] of byName) {
    signal?.throwIfAborted();
    if (!FLOW_NAME.test(name) || (shared && !(await hasKey(file, 'steps')))) continue;
    try {
      await flows.load(name);
    } catch (err) {
      if (!problems.some((p) => p.message.includes(file))) problems.push({ file: toPosix(path.relative(ws.root, file)), message: messageOf(err) });
    }
  }
}

/** Load every env file; the one the listing asked for and could not load is already reported. */
async function checkEnvs(ws: Workspace, problems: TestListing['problems'], signal: AbortSignal | undefined): Promise<void> {
  const report = (file: string, err: unknown): void => {
    const message = messageOf(err);
    if (!problems.some((p) => p.message === message || p.message === `env: ${message}`)) {
      problems.push({ file: toPosix(path.relative(ws.root, file)), message });
    }
  };
  let envs: Awaited<ReturnType<typeof listEnvNames>>;
  try {
    envs = await listEnvNames(ws);
  } catch (err) {
    report(ws.envDir, err);
    return;
  }
  for (const { name, file } of envs) {
    signal?.throwIfAborted();
    if (ws.configPath && path.resolve(file) === path.resolve(ws.configPath)) continue;
    try {
      await loadEnvFile(file, { processEnv: {}, name });
    } catch (err) {
      report(file, err);
    }
  }
}
