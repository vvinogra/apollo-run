import { stat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { compileTestSource, type CompiledTest } from './compile.js';
import { requireSecrets, resolveEnv, type EnvLoadOptions, type LoadedEnv } from './env.js';
import { SpecError, type SpecIssue } from './errors.js';
import { FlowLibrary } from './flows.js';
import { Platform, SuiteFile, TestCase } from './schema.js';
import { selectTests, type TestSelection } from './selection.js';
import { assertRealWithin, isYamlFile, testIdFromPath, toPosix, type Workspace } from './workspace.js';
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

/** Whether `tags` pass a tag filter: any of `filter.tags` (when given) and none of `excludeTags`. */
export function tagsMatch(tags: readonly string[], filter: Pick<TestFilter, 'tags' | 'excludeTags'>): boolean {
  const include = filter.tags ?? [];
  if (tags.some((t) => filter.excludeTags?.includes(t))) return false;
  return include.length === 0 || tags.some((t) => include.includes(t));
}

/** Device roles as the skip check needs them: name and pinned platform. */
type Roles = readonly { role: string; platform?: Platform }[] | undefined;

/**
 * Why a test is skipped on a run limited to `platform`: its `platforms:` exclude it, or one of its
 * device roles is pinned to another platform.
 */
function platformSkipReason(platforms: readonly Platform[] | undefined, platform: Platform | undefined, roles?: Roles): string | undefined {
  if (!platform) return undefined;
  if (platforms && !platforms.includes(platform)) return `test runs on ${platforms.join(', ')} only; the device is ${platform}`;
  const pinned = roles?.find((r) => r.platform && r.platform !== platform);
  if (pinned) return `device role "${pinned.role}" runs on ${pinned.platform}; the run is limited to ${platform}`;
  return undefined;
}

function rolesOf(devices: Record<string, { platform?: Platform }> | undefined): Roles {
  return devices ? Object.entries(devices).map(([role, d]) => ({ role, ...(d.platform ? { platform: d.platform } : {}) })) : undefined;
}

export function filterTests(tests: readonly CompiledTest[], filter: TestFilter = {}): FilterResult {
  const result: FilterResult = { selected: [], skipped: [], excluded: [] };
  for (const test of tests) {
    const reason = platformSkipReason(test.platforms, filter.platform, test.devices);
    if (!tagsMatch(test.tags, filter)) {
      result.excluded.push(test);
    } else if (reason) {
      result.skipped.push({ test, reason });
    } else {
      result.selected.push(test);
    }
  }
  return result;
}

export interface LoadedSuite extends SuiteFile {
  file: string;
}

/** Load `.apollo/suites/<name>.yaml`, or a suite file path. */
export async function loadSuite(workspace: Workspace, nameOrPath: string, cwd = process.cwd()): Promise<LoadedSuite> {
  const trimmed = nameOrPath.trim();
  let file: string;
  if (/[\\/]/.test(trimmed) || isYamlFile(trimmed)) {
    file = path.resolve(cwd, trimmed);
  } else {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(trimmed)) throw new Error(`invalid suite name "${trimmed}"`);
    file = path.join(workspace.suitesDir, `${trimmed}.yaml`);
    const yml = path.join(workspace.suitesDir, `${trimmed}.yml`);
    if (!(await isFile(file)) && (await isFile(yml))) file = yml;
    // The file read, `.yaml` or the `.yml` fallback: a symlink to a file outside is refused.
    await assertRealWithin(workspace.suitesDir, file, 'suite file');
  }
  const source = await YamlSource.read(file);
  return { ...source.validate(SuiteFile), file };
}

export interface PlanOptions extends EnvLoadOptions, TestFilter {
  workspace: Workspace;
  /**
   * Test files, directories or globs (relative to the tests dir). Empty selects all tests. With a
   * suite, selectors narrow the suite's tests (only files both select run).
   */
  selectors?: readonly string[];
  /**
   * A suite name or file. Its `tests`, `tags` and `exclude_tags` select the tests; `selectors`,
   * `tags` and `excludeTags` given here narrow that selection further, never extend it: a test
   * must match one of the suite's tags (if any) and one of `tags` (if any), and none of either
   * exclude list.
   */
  suite?: string;
  /** An env name or path, or an already loaded env. Omit to pick the default env. */
  env?: string | LoadedEnv;
}

export interface RunPlan extends FilterResult {
  env: LoadedEnv;
  suite?: LoadedSuite;
  files: string[];
}

/** The fields planRun reads before compiling a file, to filter without compiling. */
const TestHeader = z.object({
  tags: TestCase.shape.tags,
  platforms: TestCase.shape.platforms,
  // Lenient: a malformed `devices:` is reported when the file compiles; it must not stop a
  // platform skip that `platforms:` alone decides.
  devices: z.record(z.string(), z.looseObject({ platform: Platform.optional() })).optional().catch(undefined),
});

export interface LoadSelectedOptions extends TestFilter {
  workspace: Workspace;
  flows: FlowLibrary;
  env?: LoadedEnv | undefined;
  /** The suite's `tags` and `exclude_tags` filter too; a test must pass both filters. */
  suite?: Pick<SuiteFile, 'tags' | 'exclude_tags'> | undefined;
  signal?: AbortSignal | undefined;
}

/**
 * Load the selected files and rows as a run with these filters takes them: tag and platform filters are applied to each
 * file's validated `tags`/`platforms` before the file is compiled, so an error in a test the run
 * leaves out does not count. `onError` gets each file that would run and does not load. Shared by
 * planRun and the listing (list.ts).
 */
export async function loadSelected(
  selection: TestSelection,
  options: LoadSelectedOptions,
  onError: (file: string, err: unknown) => void,
): Promise<FilterResult> {
  const { workspace, flows, env, suite } = options;
  const suiteFilter = { tags: suite?.tags, excludeTags: suite?.exclude_tags };
  const cliFilter = { tags: options.tags, excludeTags: options.excludeTags };

  const result: FilterResult = { selected: [], skipped: [], excluded: [] };
  const compile = async (source: YamlSource): Promise<CompiledTest[] | SpecError> => {
    try {
      return await compileTestSource(source, { workspace, flows, ...(env ? { env } : {}) });
    } catch (err) {
      if (err instanceof SpecError) return err;
      throw err;
    }
  };
  for (const file of selection.files) {
    options.signal?.throwIfAborted();
    const chosen = (tests: readonly CompiledTest[]): CompiledTest[] => tests.filter((t) => selection.keeps(file, t.paramsRow));
    try {
      const source = await YamlSource.read(path.resolve(file));
      const header = TestHeader.safeParse(source.data);
      if (header.success) {
        const { tags, platforms, devices } = header.data;
        if (!tagsMatch(tags, suiteFilter) || !tagsMatch(tags, cliFilter)) {
          // Not reported; compiled only to keep `excluded` informative. Its errors do not count.
          const compiled = await compile(source);
          if (!(compiled instanceof SpecError)) result.excluded.push(...chosen(compiled));
          continue;
        }
        const reason = platformSkipReason(platforms, options.platform, rolesOf(devices));
        if (reason) {
          const compiled = await compile(source);
          const tests = compiled instanceof SpecError ? [stubTest(source, workspace, tags, platforms, rolesOf(devices))] : chosen(compiled);
          result.skipped.push(...tests.map((test) => ({ test, reason })));
          continue;
        }
      }
      const compiled = await compile(source);
      if (compiled instanceof SpecError) onError(file, compiled);
      else result.selected.push(...chosen(compiled));
    } catch (err) {
      onError(file, err);
    }
  }
  return result;
}

/**
 * Select, load and filter the tests for a run.
 * - Tag and platform filters are applied to each file's validated `tags`/`platforms` before the
 *   file is compiled, so an error in a test the run leaves out does not fail the run. Platform
 *   mismatches are still reported as skipped.
 * - Every invalid file that would run is reported in one SpecError.
 * - Two files with the same test id (`x.yaml` and `x.yml`) are an error.
 * - Secrets whose environment variable is unset are an error only if a selected test uses them.
 */
export async function planRun(options: PlanOptions): Promise<RunPlan> {
  const { workspace } = options;
  const env =
    typeof options.env === 'object' ? options.env : await resolveEnv(workspace, options.env, options);
  const suite = options.suite ? await loadSuite(workspace, options.suite, options.cwd) : undefined;
  const selection = await selectForRun(workspace, suite, options.selectors);
  const errors: SpecError[] = [];
  const result = await loadSelected(selection, { ...options, env, suite, flows: new FlowLibrary(workspace.flowsDir) }, (_file, err) => {
    if (!(err instanceof SpecError)) throw err;
    errors.push(err);
  });
  if (errors.length) throw SpecError.merge(errors);

  assertUniqueIds([...result.selected, ...result.skipped.map((s) => s.test)]);
  const neededBy = new Map<string, string[]>();
  for (const test of result.selected) for (const name of [...test.secrets, ...(test.deviceSecrets ?? [])]) neededBy.set(name, [...(neededBy.get(name) ?? []), test.id]);
  requireSecrets(env, neededBy.keys(), neededBy);
  return { ...result, env, suite, files: selection.files };
}

/** The tests of a run: the suite's, the selectors', or (both given) those both select. */
export async function selectForRun(workspace: Workspace, suite: LoadedSuite | undefined, selectors?: readonly string[]): Promise<TestSelection> {
  const given = (selectors ?? []).some((s) => s.trim() !== '');
  if (!suite) return selectTests(workspace, selectors);
  const ofSuite = await selectTests(workspace, suite.tests);
  if (!given) return ofSuite;
  const narrowed = await selectTests(workspace, selectors);
  const narrowedFiles = new Set(narrowed.files);
  const files: string[] = [];
  for (const file of ofSuite.files.filter((f) => narrowedFiles.has(f))) {
    // Both may name rows: a file stays only when they share one.
    if (await sharesCase(file, ofSuite, narrowed)) files.push(file);
  }
  if (files.length === 0) {
    throw new Error(`no test of suite "${suite.name}" matches ${selectors!.join(', ')}; selectors narrow the suite's tests`);
  }
  return { files, keeps: (file, row) => ofSuite.keeps(file, row) && narrowed.keeps(file, row) };
}

async function sharesCase(file: string, a: TestSelection, b: TestSelection): Promise<boolean> {
  const data = (await YamlSource.read(file).then((s) => s.data, () => undefined)) as { params?: unknown } | null | undefined;
  // Without rows (or a file that does not load, which compiling reports) both take the whole file.
  if (!Array.isArray(data?.params)) return true;
  return data.params.some((_, row) => a.keeps(file, row) && b.keeps(file, row));
}

/** Test ids must be unique across a run; `x.yaml` next to `x.yml` (or `x[0].yaml` next to a params file `x.yaml`) collide. */
export function duplicateIdIssues(tests: readonly CompiledTest[]): SpecIssue[] {
  const byId = new Map<string, CompiledTest[]>();
  for (const t of tests) byId.set(t.id, [...(byId.get(t.id) ?? []), t]);
  const issues: SpecIssue[] = [];
  for (const [id, same] of byId) {
    const files = [...new Set(same.map((t) => t.file))];
    if (files.length > 1) {
      issues.push({ file: files[1]!, message: `test id "${id}" is also used by ${files[0]}; rename one of the files` });
    }
  }
  return issues;
}

function assertUniqueIds(tests: readonly CompiledTest[]): void {
  const issues = duplicateIdIssues(tests);
  if (issues.length) throw new SpecError(issues);
}

/** A placeholder for a platform-skipped test that does not compile: enough to report the skip. */
function stubTest(source: YamlSource, workspace: Workspace, tags: string[], platforms: Platform[] | undefined, roles: Roles): CompiledTest {
  const relativePath = toPosix(path.relative(workspace.testsDir, source.file));
  const data = source.data as { name?: unknown };
  return {
    id: testIdFromPath(relativePath),
    name: typeof data.name === 'string' ? data.name : relativePath,
    file: source.file,
    relativePath,
    tags: [...tags],
    platforms: platforms ? [...platforms] : undefined,
    ...(roles ? { devices: roles.map((r) => ({ ...r })) } : {}),
    retries: 0,
    setup: [],
    steps: [],
    expected_state: [],
    teardown: [],
    secrets: [],
  };
}

async function isFile(p: string): Promise<boolean> {
  return (await stat(p).catch(() => undefined))?.isFile() ?? false;
}
