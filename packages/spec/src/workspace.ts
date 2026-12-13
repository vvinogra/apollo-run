// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by appolo-run.
// Based on packages/common/src/workspace.ts (workspace root lookup, path containment, ids).
// Changes: `.appolo/` or `appolo.config.yaml` marks the root, directory layout is configurable,
// no global registry or interactive picker, and path containment is applied to every lookup (finalrun #129).
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { SpecError } from './errors.js';
import { WorkspacePaths } from './schema.js';
import { YamlSource } from './yamlSource.js';

export const APPOLO_DIR = '.appolo';
export const CONFIG_FILE = 'appolo.config.yaml';

export interface Workspace {
  /** Project root: the directory holding `.appolo/` or `appolo.config.yaml`. */
  root: string;
  appoloDir: string;
  configPath?: string;
  testsDir: string;
  flowsDir: string;
  envDir: string;
  suitesDir: string;
}

/** Build a workspace for a known root without touching the file system. */
export function workspaceAt(root: string, paths: WorkspacePaths = {}, configPath?: string): Workspace {
  const absRoot = path.resolve(root);
  const appoloDir = path.join(absRoot, APPOLO_DIR);
  const dir = (configured: string | undefined, fallback: string): string => {
    const resolved = configured ? path.resolve(absRoot, configured) : path.join(appoloDir, fallback);
    assertWithin(absRoot, resolved, `workspace path "${configured ?? fallback}"`);
    return resolved;
  };
  return {
    root: absRoot,
    appoloDir,
    configPath,
    testsDir: dir(paths.tests, 'tests'),
    flowsDir: dir(paths.flows, 'flows'),
    envDir: dir(paths.env, 'env'),
    suitesDir: dir(paths.suites, 'suites'),
  };
}

/**
 * Walk up from `start` to the first directory holding `.appolo/` or `appolo.config.yaml`.
 * `~/.appolo` alone does not make the home directory a workspace (it holds user-level state).
 */
export async function findWorkspace(start: string = process.cwd()): Promise<Workspace> {
  const home = path.resolve(homedir());
  let dir = path.resolve(start);
  for (;;) {
    const configPath = path.join(dir, CONFIG_FILE);
    const hasConfig = await isFile(configPath);
    const hasAppoloDir = dir !== home && (await isDirectory(path.join(dir, APPOLO_DIR)));
    if (hasConfig) return workspaceAt(dir, await readWorkspacePaths(configPath), configPath);
    if (hasAppoloDir) return workspaceAt(dir);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(
    `No appolo workspace found from ${path.resolve(start)}: create ${APPOLO_DIR}/ or ${CONFIG_FILE} in the project root.`,
  );
}

/** Read the `paths:` section of appolo.config.yaml; other sections belong to other packages. */
async function readWorkspacePaths(configPath: string): Promise<WorkspacePaths> {
  const source = await YamlSource.read(configPath);
  if (source.data === null || source.data === undefined) return {};
  if (typeof source.data !== 'object' || Array.isArray(source.data)) {
    throw source.error([], 'appolo.config.yaml must be a mapping');
  }
  if (!('paths' in source.data)) return {};
  return source.validate(WorkspacePaths.optional(), ['paths']) ?? {};
}

/** Every YAML file under the tests directory, sorted, absolute. Hidden dirs and node_modules are skipped. */
export async function listTestFiles(workspace: Workspace): Promise<string[]> {
  return listYamlFiles(workspace.testsDir);
}

export async function listYamlFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true }).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    });
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && isYamlFile(entry.name)) out.push(full);
    }
  };
  await walk(dir);
  return out.sort((a, b) => toPosix(path.relative(dir, a)).localeCompare(toPosix(path.relative(dir, b))));
}

export function isYamlFile(file: string): boolean {
  return /\.ya?ml$/i.test(file);
}

/** Throw unless `candidate` is `root` or inside it. Guards every user-supplied path (finalrun #129). */
export function assertWithin(root: string, candidate: string, what: string): void {
  if (!isWithin(root, candidate)) throw new SpecError([{ file: candidate, message: `${what} must stay inside ${root}` }]);
}

export function isWithin(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Stable id from a path relative to the tests directory: `auth/login.yaml` -> `auth__login`. */
export function sanitizeId(relativePath: string): string {
  return toPosix(relativePath)
    .replace(/\.[^./]+$/, '')
    .replace(/\/+/g, '__')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-+/g, '-');
}

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

async function isFile(p: string): Promise<boolean> {
  return (await stat(p).catch(() => undefined))?.isFile() ?? false;
}

async function isDirectory(p: string): Promise<boolean> {
  return (await stat(p).catch(() => undefined))?.isDirectory() ?? false;
}
