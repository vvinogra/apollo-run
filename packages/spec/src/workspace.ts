// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by apollo-run.
// Based on packages/common/src/workspace.ts (workspace root lookup, path containment, ids).
// Changes: `.apollo/` or `apollo.config.yaml` marks the root, directory layout is configurable,
// no global registry or interactive picker, and path containment is applied to every lookup (finalrun #129),
// on real paths (symlinks resolved). Test ids keep the relative path so they stay unique and reversible.
import { readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { SpecError } from './errors.js';
import { WorkspacePaths } from './schema.js';
import { YamlSource } from './yamlSource.js';

export const APOLLO_DIR = '.apollo';
export const CONFIG_FILE = 'apollo.config.yaml';

export interface Workspace {
  /** Project root: the directory holding `.apollo/` or `apollo.config.yaml`. */
  root: string;
  apolloDir: string;
  configPath?: string;
  testsDir: string;
  flowsDir: string;
  envDir: string;
  suitesDir: string;
}

/** Build a workspace for a known root without touching the file system. */
export function workspaceAt(root: string, paths: WorkspacePaths = {}, configPath?: string): Workspace {
  const absRoot = path.resolve(root);
  const apolloDir = path.join(absRoot, APOLLO_DIR);
  const dir = (configured: string | null | undefined, fallback: string): string => {
    const resolved = configured ? path.resolve(absRoot, configured) : path.join(apolloDir, fallback);
    assertWithin(absRoot, resolved, `workspace path "${configured ?? fallback}"`);
    return resolved;
  };
  return {
    root: absRoot,
    apolloDir,
    configPath,
    testsDir: dir(paths.tests, 'tests'),
    flowsDir: dir(paths.flows, 'flows'),
    envDir: dir(paths.env, 'env'),
    suitesDir: dir(paths.suites, 'suites'),
  };
}

/**
 * Walk up from `start` to the first directory holding `.apollo/` or `apollo.config.yaml`.
 * `~/.apollo` alone does not make the home directory a workspace (it holds user-level state).
 * `opts.home` overrides the home directory (tests, the CLI's injected deps).
 */
export async function findWorkspace(start: string = process.cwd(), opts: { home?: string } = {}): Promise<Workspace> {
  const found = await findWorkspaceRoot(start, opts);
  if (!found) {
    throw new Error(
      `No apollo workspace found from ${path.resolve(start)}: run "apollo-run init" in the project root to start one ` +
        `(or create ${APOLLO_DIR}/ or ${CONFIG_FILE} there yourself).`,
    );
  }
  return found.configPath !== undefined
    ? workspaceAt(found.root, await readWorkspacePaths(found.configPath), found.configPath)
    : workspaceAt(found.root);
}

/**
 * The directory findWorkspace loads the workspace from (the first at or above `start` holding
 * `apollo.config.yaml` or `.apollo/`, not `.apollo/` alone in the home directory), without reading
 * its config: also known when that config does not load. Undefined when there is none.
 */
export async function findWorkspaceRoot(start: string = process.cwd(), opts: { home?: string } = {}): Promise<{ root: string; configPath?: string } | undefined> {
  // `opts.home` defaults to os.homedir(); an empty or relative home names no directory.
  const homeRaw = opts.home ?? homedir();
  const home = homeRaw && path.isAbsolute(homeRaw) ? path.resolve(homeRaw) : undefined;
  let dir = path.resolve(start);
  for (;;) {
    const configPath = path.join(dir, CONFIG_FILE);
    if (await isFile(configPath)) return { root: dir, configPath };
    if (dir !== home && (await isDirectory(path.join(dir, APOLLO_DIR)))) return { root: dir };
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Read the `paths:` section of apollo.config.yaml; other sections belong to other packages. */
async function readWorkspacePaths(configPath: string): Promise<WorkspacePaths> {
  const source = await YamlSource.read(configPath);
  if (source.data === null || source.data === undefined) return {};
  if (typeof source.data !== 'object' || Array.isArray(source.data)) {
    throw source.error([], 'apollo.config.yaml must be a mapping');
  }
  if (!('paths' in source.data)) return {};
  return source.validate(WorkspacePaths.nullish(), ['paths']) ?? {};
}

/**
 * Every YAML test file under the tests directory, sorted, absolute. Hidden dirs and node_modules
 * are skipped, and so are the other configured directories (flows, env, suites) and the config
 * file when they sit inside the tests directory (e.g. `paths: { tests: . }`). Symlinks are
 * followed only when their target stays inside the workspace root.
 */
export async function listTestFiles(workspace: Workspace): Promise<string[]> {
  return listYamlFiles(workspace.testsDir, { exclude: nonTestPaths(workspace), within: workspace.root });
}

/** Configured directories and files that are not tests, even when they sit under the tests dir. */
export function nonTestPaths(workspace: Workspace): string[] {
  const out = [workspace.flowsDir, workspace.envDir, workspace.suitesDir, workspace.apolloDir];
  if (workspace.configPath) out.push(workspace.configPath);
  return out.filter((p) => p !== workspace.testsDir && !isWithin(p, workspace.testsDir));
}

export interface ListYamlOptions {
  /** Paths (files or directories) to leave out. */
  exclude?: readonly string[];
  /** Follow symlinks only when their real target is inside this directory. Default: `dir`. */
  within?: string;
}

export async function listYamlFiles(dir: string, options: ListYamlOptions = {}): Promise<string[]> {
  const found: { full: string; real: string; viaLink: boolean }[] = [];
  const exclude = (options.exclude ?? []).map((p) => path.resolve(p));
  const realRoot = await realpathOr(path.resolve(options.within ?? dir));
  const excludedReal = await Promise.all(exclude.map(realpathOr));
  const skip = (full: string, real: string): boolean =>
    exclude.some((e) => isWithin(e, full)) || excludedReal.some((e) => isWithin(e, real));
  const walk = async (current: string, real: string, ancestors: ReadonlySet<string>, viaLink: boolean): Promise<void> => {
    if (ancestors.has(real)) return; // a symlink loop
    const inner = new Set([...ancestors, real]);
    const entries = await readdir(current, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(current, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      let target = path.join(real, entry.name);
      const link = entry.isSymbolicLink();
      if (link) {
        target = await realpathOr(full);
        if (!isWithin(realRoot, target)) continue;
        const info = await stat(full).catch(() => undefined);
        isDir = info?.isDirectory() ?? false;
        isFile = info?.isFile() ?? false;
      }
      if (skip(full, target)) continue;
      if (isDir) await walk(full, target, inner, viaLink || link);
      else if (isFile && isYamlFile(entry.name)) found.push({ full, real: target, viaLink: viaLink || link });
    }
  };
  await walk(path.resolve(dir), await realpathOr(dir), new Set(), false);
  // A file reachable through a symlink and directly is listed once, under its direct path.
  const rel = (f: string): string => toPosix(path.relative(dir, f));
  found.sort((a, b) => Number(a.viaLink) - Number(b.viaLink) || rel(a.full).localeCompare(rel(b.full)));
  const byReal = new Map<string, string>();
  for (const f of found) if (!byReal.has(f.real)) byReal.set(f.real, f.full);
  return [...byReal.values()].sort((a, b) => rel(a).localeCompare(rel(b)));
}

export function isYamlFile(file: string): boolean {
  return /\.ya?ml$/i.test(file);
}

/** Throw unless `candidate` is `root` or inside it. Guards every user-supplied path (finalrun #129). */
export function assertWithin(root: string, candidate: string, what: string): void {
  if (!isWithin(root, candidate)) throw new SpecError([{ file: candidate, message: `${what} must stay inside ${root}` }]);
}

/**
 * Like assertWithin, on real paths: symlinks in `candidate` (or its nearest existing parent) are
 * resolved first, so a link inside `root` that points outside it is refused.
 */
export async function assertRealWithin(root: string, candidate: string, what: string): Promise<void> {
  assertWithin(root, candidate, what);
  if (!isWithin(await realpathOr(root), await realpathOr(candidate))) {
    throw new SpecError([{ file: candidate, message: `${what} must stay inside ${root} (it is a symlink to a path outside)` }]);
  }
}

/** The real path of `p`, resolving the nearest existing parent when `p` does not exist. */
export async function realpathOr(p: string): Promise<string> {
  const abs = path.resolve(p);
  try {
    return await realpath(abs);
  } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(await realpathOr(parent), path.basename(abs));
  }
}

export function isWithin(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  // `..` as a whole segment only: `..models.yaml` is a file inside the root.
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Stable, unique id from a path relative to the tests directory: the POSIX path without its
 * .yaml/.yml extension (`auth/login flow.yaml` -> `auth/login flow`). Distinct files get distinct
 * ids, except `x.yaml` next to `x.yml`, which planRun reports as a duplicate. Ids keep `/` and
 * spaces: use `testIdToFileName` (plus `safeJoin`) to build artifact paths from them.
 */
export function testIdFromPath(relativePath: string): string {
  return toPosix(relativePath).replace(/\.ya?ml$/i, '');
}

/**
 * Path-safe, reversible file name for a test id. Ids keep `/`, spaces and brackets
 * (`auth/login flow[0]`), so never use an id as a path directly: write artifacts to
 * `safeJoin(artifactsRoot, testIdToFileName(id), ...)` (`safeJoin` from `@apollo-run/security`).
 *
 * Every byte outside `[A-Za-z0-9._-]` (and `%` itself) becomes `%XX` (UTF-8, upper-case hex),
 * so the name holds no separator, never is `.` or `..`, and has no leading or trailing dot;
 * Windows device names (`CON`, `NUL`, `COM1`, ...) get their first letter encoded. Distinct ids
 * give distinct names, and `testIdFromFileName` turns a name back into its id. Names longer than
 * the file system allows (usually 255 bytes) are not shortened.
 */
export function testIdToFileName(id: string): string {
  if (id === '') throw new Error('test id must not be empty');
  let out = '';
  for (const byte of Buffer.from(id, 'utf8')) {
    const c = String.fromCharCode(byte);
    out += /[A-Za-z0-9._-]/.test(c) ? c : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  if (out.startsWith('.')) out = `%2E${out.slice(1)}`;
  if (out.endsWith('.')) out = `${out.slice(0, -1)}%2E`;
  if (/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(out)) out = `%${out.charCodeAt(0).toString(16).toUpperCase()}${out.slice(1)}`;
  return out;
}

/** Inverse of `testIdToFileName`. */
export function testIdFromFileName(name: string): string {
  return decodeURIComponent(name);
}

/** @deprecated Use testIdFromPath. Kept as an alias; ids now keep the relative path. */
export const sanitizeId = testIdFromPath;

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

async function isFile(p: string): Promise<boolean> {
  return (await stat(p).catch(() => undefined))?.isFile() ?? false;
}

async function isDirectory(p: string): Promise<boolean> {
  return (await stat(p).catch(() => undefined))?.isDirectory() ?? false;
}
