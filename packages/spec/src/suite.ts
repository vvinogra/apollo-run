import { stat } from 'node:fs/promises';
import path from 'node:path';
import { compileTestFile, type CompiledTest } from './compile.js';
import { resolveEnv, type EnvLoadOptions, type LoadedEnv } from './env.js';
import { SpecError } from './errors.js';
import { FlowLibrary } from './flows.js';
import { SuiteFile, type Platform } from './schema.js';
import { selectTestFiles } from './selection.js';
import { assertWithin, isYamlFile, type Workspace } from './workspace.js';
import { YamlSource } from './yamlSource.js';

export interface TestFilter {
  /** Keep tests with at least one of these tags. Empty keeps everything. */
  tags?: readonly string[];
  /** Drop tests with any of these tags. Wins over `tags`. */
  excludeTags?: readonly string[];
  /** The device platform. Tests whose `platforms` exclude it are skipped, with a reason. */
  platform?: Platform;
}

export interface SkippedTest {
  test: CompiledTest;
  reason: string;
}

export interface FilterResult {
  /** Tests to run. */
  selected: CompiledTest[];
  /** Tests to report as skipped (platform mismatch). */
  skipped: SkippedTest[];
  /** Tests left out by tag filters; not reported. */
  excluded: CompiledTest[];
}

export function filterTests(tests: readonly CompiledTest[], filter: TestFilter = {}): FilterResult {
  const include = new Set(filter.tags ?? []);
  const exclude = new Set(filter.excludeTags ?? []);
  const result: FilterResult = { selected: [], skipped: [], excluded: [] };
  for (const test of tests) {
    if (test.tags.some((t) => exclude.has(t)) || (include.size > 0 && !test.tags.some((t) => include.has(t)))) {
      result.excluded.push(test);
    } else if (filter.platform && test.platforms && !test.platforms.includes(filter.platform)) {
      result.skipped.push({
        test,
        reason: `test runs on ${test.platforms.join(', ')} only; the device is ${filter.platform}`,
      });
    } else {
      result.selected.push(test);
    }
  }
  return result;
}

export interface LoadedSuite extends SuiteFile {
  file: string;
}

/** Load `.appolo/suites/<name>.yaml`, or a suite file path. */
export async function loadSuite(workspace: Workspace, nameOrPath: string, cwd = process.cwd()): Promise<LoadedSuite> {
  const trimmed = nameOrPath.trim();
  let file: string;
  if (/[\\/]/.test(trimmed) || isYamlFile(trimmed)) {
    file = path.resolve(cwd, trimmed);
  } else {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(trimmed)) throw new Error(`invalid suite name "${trimmed}"`);
    file = path.join(workspace.suitesDir, `${trimmed}.yaml`);
    assertWithin(workspace.suitesDir, file, 'suite file');
    const yml = path.join(workspace.suitesDir, `${trimmed}.yml`);
    if (!(await isFile(file)) && (await isFile(yml))) file = yml;
  }
  const source = await YamlSource.read(file);
  return { ...source.validate(SuiteFile), file };
}

export interface PlanOptions extends EnvLoadOptions, TestFilter {
  workspace: Workspace;
  /** Test files, directories or globs (relative to the tests dir). Empty selects all tests. */
  selectors?: readonly string[];
  /** A suite name or file; its tests and tag filters are added to the selectors and filters. */
  suite?: string;
  /** An env name or path, or an already loaded env. Omit to pick the default env. */
  env?: string | LoadedEnv;
}

export interface RunPlan extends FilterResult {
  env: LoadedEnv;
  suite?: LoadedSuite;
  files: string[];
}

/** Select, load and filter the tests for a run. Every invalid file is reported in one SpecError. */
export async function planRun(options: PlanOptions): Promise<RunPlan> {
  const { workspace } = options;
  const env =
    typeof options.env === 'object' ? options.env : await resolveEnv(workspace, options.env, options);
  const suite = options.suite ? await loadSuite(workspace, options.suite, options.cwd) : undefined;
  const selectors = [...(suite?.tests ?? []), ...(options.selectors ?? [])];
  const files = await selectTestFiles(workspace, selectors);
  const flows = new FlowLibrary(workspace.flowsDir);

  const tests: CompiledTest[] = [];
  const errors: SpecError[] = [];
  for (const file of files) {
    try {
      tests.push(...(await compileTestFile(file, { workspace, flows, env })));
    } catch (err) {
      if (err instanceof SpecError) errors.push(err);
      else throw err;
    }
  }
  if (errors.length) throw SpecError.merge(errors);

  const filtered = filterTests(tests, {
    tags: [...(suite?.tags ?? []), ...(options.tags ?? [])],
    excludeTags: [...(suite?.exclude_tags ?? []), ...(options.excludeTags ?? [])],
    platform: options.platform,
  });
  return { ...filtered, env, suite, files };
}

async function isFile(p: string): Promise<boolean> {
  return (await stat(p).catch(() => undefined))?.isFile() ?? false;
}
