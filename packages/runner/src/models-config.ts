import { lstat, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileSpelling, loadProvidersConfig, modelsConfigFromFile, type Env, type ProvidersConfig } from '@apollo-run/providers';
import { APOLLO_DIR, YamlSource, findWorkspaceRoot, isWithin, realpathOr, type Workspace } from '@apollo-run/spec';

/**
 * Where `apollo-run run` takes its `models:` config from, and how far it trusts it (SECURITY.md,
 * "LLM credentials"). Exactly one source is used, the first that applies:
 *
 *   1. `--models <file>`: trusted when the file is outside the workspace; a file inside the
 *      workspace arrives through pull requests like the workspace config, so it is untrusted.
 *      "Inside" is checked on the lexical path and on its realpath, against both the lexical and
 *      the real workspace root, so a workspace symlink to an outside file is still untrusted. The
 *      git checkout that holds the workspace (its nearest ancestor with a `.git`) counts as the
 *      workspace: a workspace in a subdirectory does not make the rest of the checkout trusted.
 *      Without a workspace (none found, or its config does not load), the directory it would have
 *      been loaded from and the cwd's checkout count instead; a home directory whose `.apollo/`
 *      holds a workspace's directories counts too (insideWorkspace).
 *   2. The user-level config, `$XDG_CONFIG_HOME/apollo/config.yaml` (default
 *      `~/.config/apollo/config.yaml`): trusted. Its `models:` section (or, without one, the
 *      whole file but its `allow:` key, the run's opt-ins: see allow.ts) is the models config.
 *      There is none when neither XDG_CONFIG_HOME nor the home directory is an absolute path,
 *      and one inside the workspace (by the same check as `--models`, e.g. HOME pointing into
 *      the checkout) is untrusted.
 *   3. The `models:` section of the workspace `apollo.config.yaml`: untrusted. It may only name
 *      credential env vars allowlisted in APOLLO_TRUSTED_CREDENTIAL_ENVS, and a non-vendor
 *      `baseUrl` it sets gets no built-in key or ambient credentials (see @apollo-run/providers).
 *
 * Sources are not merged: a trust level belongs to a whole config, so mixing a trusted and an
 * untrusted file would either leak trust to the workspace file or take it from the user's.
 */
export type ModelsConfigSourceKind = 'flag' | 'user' | 'workspace' | 'none';

export interface ModelsConfigSource {
  kind: ModelsConfigSourceKind;
  file?: string;
  trusted: boolean;
}

export interface LoadModelsConfigOptions {
  /** `--models <file>`, resolved against `cwd`. */
  flagPath?: string;
  /** The user-level config file (see defaultUserConfigPath); none when undefined. */
  userConfigPath?: string;
  /** The workspace, when one was found. */
  workspace?: Workspace;
  env: Env;
  /** Also where the workspace is looked for: without one, trust is judged from here (insideWorkspace). */
  cwd: string;
  /** The home directory findWorkspace was given (its `.apollo/` alone is no workspace). Default os.homedir(). */
  home?: string;
}

/**
 * `$XDG_CONFIG_HOME/apollo/config.yaml` when XDG_CONFIG_HOME is an absolute path, else
 * `<home>/.config/apollo/config.yaml` when `home` is an absolute path, else undefined: an empty or
 * relative home would resolve against the cwd, which is usually the workspace.
 */
export function defaultUserConfigPath(env: Env, home: string | undefined): string | undefined {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'apollo', 'config.yaml');
  if (home && path.isAbsolute(home)) return path.join(home, '.config', 'apollo', 'config.yaml');
  return undefined;
}

/**
 * The nearest directory at or above `dir` that holds a `.git` (a directory, or the file of a
 * worktree or submodule): the git checkout `dir` is in. Undefined when there is none.
 */
export async function gitRootOf(dir: string): Promise<string | undefined> {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (await lstat(path.join(d, '.git')).then(() => true, () => false)) return d;
    if (path.dirname(d) === d) return undefined;
  }
}

/** Where the workspace is looked for (findWorkspace's `start` and `home`): what trust is judged from when none loaded. */
export interface WorkspaceFrom {
  cwd: string;
  home?: string;
}

/** The directories of a workspace's default layout in `.apollo/` (workspaceAt); `~/.apollo/` (user-level state) holds none of them. */
const WORKSPACE_DIRS: readonly string[] = ['tests', 'flows', 'env', 'suites'];

/**
 * The workspace a home directory is part of, if any: `home` itself when its `.apollo/` holds a
 * workspace's directories (tests/, flows/, env/ or suites/), or the root findWorkspaceRoot finds from
 * `home` (`apollo.config.yaml` in it, or either marker in a directory above it). That is a copy of a
 * checkout whose root is, or holds, the home directory, such as a container image built from the
 * repository without its `.git`. findWorkspaceRoot never takes `~/.apollo/` alone for a workspace (it
 * holds user-level state: backups), hence the directory check.
 */
async function homeWorkspace(home: string | undefined): Promise<string | undefined> {
  if (!home || !path.isAbsolute(home)) return undefined;
  for (const dir of WORKSPACE_DIRS) {
    if ((await stat(path.join(home, APOLLO_DIR, dir)).catch(() => undefined))?.isDirectory()) return path.resolve(home);
  }
  const found = await findWorkspaceRoot(home, { home });
  return found ? path.resolve(found.root) : undefined;
}

/**
 * Whether `file` is inside the workspace: its lexical path or realpath, against the lexical or real
 * root, or against the git checkout that holds the workspace (gitRootOf either root). A config
 * file there arrives through pull requests, so it is not trusted: HOME or XDG_CONFIG_HOME pointing
 * anywhere into the checkout, or a directory symlink into it, does not make it the user's.
 *
 * Without a workspace (none found, or its config does not load: `paths: 5`), `from` says where it
 * was looked for: the directory it would have been loaded from (findWorkspaceRoot, which reads no
 * config) and the git checkout of `from.cwd` stand in for it, each with its own checkout, so a
 * broken workspace config never makes a user config in the checkout trusted. Without either, false.
 *
 * With `from` (a workspace or not), the workspace its home directory (`from.home`, default
 * os.homedir()) is part of counts too (homeWorkspace): a home that is, or is inside, a copy of a
 * checkout without `.git` brings its `.config/apollo/config.yaml` with it, whatever the cwd. Returns `'home'` when
 * only that rule applies (callers word the warning for it), `'workspace'` for the others, false
 * when the file is outside.
 */
export async function insideWorkspace(workspace: Workspace | undefined, file: string, from?: WorkspaceFrom): Promise<false | 'workspace' | 'home'> {
  const roots: string[] = [];
  if (workspace) {
    roots.push(path.resolve(workspace.root), await realpathOr(workspace.root));
  } else if (from) {
    const found = await findWorkspaceRoot(from.cwd, from.home !== undefined ? { home: from.home } : {});
    if (found) roots.push(path.resolve(found.root), await realpathOr(found.root));
    // The checkout of the cwd, not the cwd itself: started from the home directory, it holds the user config.
    for (const dir of new Set([path.resolve(from.cwd), await realpathOr(from.cwd)])) {
      const checkout = await gitRootOf(dir);
      if (checkout !== undefined) roots.push(checkout);
    }
  } else {
    return false;
  }
  for (const root of [...roots]) {
    const checkout = await gitRootOf(root);
    if (checkout !== undefined) roots.push(checkout);
  }
  const files = [path.resolve(file), await realpathOr(file)];
  if (roots.some((root) => files.some((f) => isWithin(root, f)))) return 'workspace';
  const home = from ? await homeWorkspace(from.home ?? homedir()) : undefined;
  if (home !== undefined) {
    for (const root of new Set([home, await realpathOr(home)])) if (files.some((f) => isWithin(root, f))) return 'home';
  }
  return false;
}

export async function isFile(p: string): Promise<boolean> {
  return (await stat(p).catch(() => undefined))?.isFile() ?? false;
}

const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Top-level sections of the user-level config that are not models config: `limits:` holds the run
 * limits of `apollo-run run` and the MCP server (loadUserLimits).
 */
export const OTHER_CONFIG_SECTIONS: readonly string[] = ['limits'];

/**
 * The `models:` section of a file; with `wholeFileFallback`, a file without one is the section
 * itself, minus the sections in OTHER_CONFIG_SECTIONS and the keys in `otherKeys` (settings of the
 * file that are not models config).
 */
async function readModelsSection(file: string, wholeFileFallback: boolean, otherKeys: readonly string[] = []): Promise<unknown> {
  const { data } = await YamlSource.read(file);
  if (data === null || data === undefined) return {};
  if (!isMapping(data)) throw new Error(`${file}: must be a mapping`);
  if ('models' in data) return data.models ?? {};
  if (!wholeFileFallback) return {};
  return Object.fromEntries(Object.entries(data).filter(([key]) => !OTHER_CONFIG_SECTIONS.includes(key) && !otherKeys.includes(key)));
}

export async function loadModelsConfig(opts: LoadModelsConfigOptions): Promise<{ config: ProvidersConfig; source: ModelsConfigSource }> {
  const load = async (file: string, trusted: boolean, kind: ModelsConfigSourceKind, wholeFile: boolean, otherKeys: readonly string[] = []) => {
    const raw = await readModelsSection(file, wholeFile, otherKeys);
    try {
      return { config: loadProvidersConfig(modelsConfigFromFile(raw), opts.env, { trusted }), source: { kind, file, trusted } };
    } catch (err) {
      throw new Error(`${file}: ${fileSpelling(err instanceof Error ? err.message : String(err))}`, { cause: err });
    }
  };
  const from: WorkspaceFrom = { cwd: opts.cwd, ...(opts.home !== undefined ? { home: opts.home } : {}) };
  if (opts.flagPath !== undefined) {
    const file = path.resolve(opts.cwd, opts.flagPath);
    if (!(await isFile(file))) throw new Error(`--models ${opts.flagPath}: file not found`);
    // A whole-file --models config may carry the user-level config's `allow:`: not models config
    // (it grants nothing from here: loadAllowConfig warns that it is ignored).
    return load(file, !(await insideWorkspace(opts.workspace, file, from)), 'flag', true, ['allow']);
  }
  const user = opts.userConfigPath;
  if (user !== undefined && path.isAbsolute(user) && (await isFile(user))) {
    return load(user, !(await insideWorkspace(opts.workspace, user, from)), 'user', true, ['allow']);
  }
  const wsConfig = opts.workspace?.configPath;
  if (wsConfig && (await isFile(wsConfig))) return load(wsConfig, false, 'workspace', false);
  return { config: loadProvidersConfig({}, opts.env, {}), source: { kind: 'none', trusted: false } };
}
