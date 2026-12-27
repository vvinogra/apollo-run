import path from 'node:path';
import { compileTestFile, type CompiledTest } from './compile.js';
import { resolveEnv, type LoadedEnv } from './env.js';
import { FlowLibrary } from './flows.js';
import { selectTests } from './selection.js';
import { filterTests } from './suite.js';
import { listTestFiles, listYamlFiles, toPosix, type Workspace } from './workspace.js';

export interface ListTestsQuery {
  /** Only these files, directories or globs (relative to the tests dir or the workspace root). */
  tests?: readonly string[];
  /** Only tests with at least one of these tags. */
  tags?: readonly string[];
  /** Only tests that can run on this platform. */
  platform?: 'android' | 'ios';
  /** Env name or file the tests are compiled with (default: dev, or the only env). */
  env?: string;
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
  /** Files that do not compile, and an env that could not be loaded. */
  problems: { file: string | null; message: string }[];
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * The workspace's tests as `apollo-run run` would compile them, without reading any secret: the env
 * file is loaded against an empty environment, so its secrets stay unset placeholders. A file that
 * does not compile is listed in `problems`. Shared by `apollo-run list` and the MCP `list_tests` tool.
 */
export async function listWorkspaceTests(ws: Workspace, query: ListTestsQuery = {}): Promise<TestListing> {
  const rel = (file: string): string => toPosix(path.relative(ws.root, file));
  const problems: { file: string | null; message: string }[] = [];
  let env: LoadedEnv | undefined;
  try {
    // No secret values: an empty environment leaves every secret unset, which compiling allows.
    env = await resolveEnv(ws, query.env, { processEnv: {}, cwd: ws.root });
  } catch (err) {
    problems.push({ file: null, message: `env: ${messageOf(err)}` });
  }
  const selection = query.tests?.length ? await selectTests(ws, query.tests) : undefined;
  const files = selection?.files ?? (await listTestFiles(ws));
  const flows = new FlowLibrary(ws.flowsDir);
  const compiled: CompiledTest[] = [];
  for (const file of files) {
    query.signal?.throwIfAborted();
    try {
      const cases = await compileTestFile(file, { workspace: ws, flows, ...(env ? { env } : {}) });
      compiled.push(...cases.filter((t) => selection?.keeps(file, t.paramsRow) ?? true));
    } catch (err) {
      problems.push({ file: rel(file), message: messageOf(err) });
    }
  }
  const { selected } = filterTests(compiled, {
    ...(query.tags?.length ? { tags: [...query.tags] } : {}),
    ...(query.platform ? { platform: query.platform } : {}),
  });
  const suites = (await listYamlFiles(ws.suitesDir, { within: ws.root }))
    .filter((f) => path.dirname(f) === path.resolve(ws.suitesDir))
    .map((f) => path.basename(f).replace(/\.ya?ml$/i, ''));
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
    suites: [...new Set(suites)].sort(),
    problems,
  };
}
