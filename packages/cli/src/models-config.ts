import { stat } from 'node:fs/promises';
import path from 'node:path';
import { loadProvidersConfig, type Env, type ProvidersConfig } from '@appolo/providers';
import { YamlSource, isWithin, realpathOr, type Workspace } from '@appolo/spec';

/**
 * Where `appolo run` takes its `models:` config from, and how far it trusts it (SECURITY.md,
 * "LLM credentials"). Exactly one source is used, the first that applies:
 *
 *   1. `--models <file>`: trusted when the file is outside the workspace; a file inside the
 *      workspace arrives through pull requests like the workspace config, so it is untrusted.
 *   2. The user-level config, `$XDG_CONFIG_HOME/appolo/config.yaml` (default
 *      `~/.config/appolo/config.yaml`): trusted. Its `models:` section (or, without one, the
 *      whole file) is the models config.
 *   3. The `models:` section of the workspace `appolo.config.yaml`: untrusted. It may only name
 *      credential env vars allowlisted in APPOLO_TRUSTED_CREDENTIAL_ENVS, and a non-vendor
 *      `baseUrl` it sets gets no built-in key or ambient credentials (see @appolo/providers).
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
  /** The user-level config file. Default: defaultUserConfigPath(env, home). */
  userConfigPath: string;
  /** The workspace, when one was found. */
  workspace?: Workspace;
  env: Env;
  cwd: string;
}

/** `$XDG_CONFIG_HOME/appolo/config.yaml` when XDG_CONFIG_HOME is an absolute path, else `<home>/.config/appolo/config.yaml`. */
export function defaultUserConfigPath(env: Env, home: string): string {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.config');
  return path.join(base, 'appolo', 'config.yaml');
}

async function isFile(p: string): Promise<boolean> {
  return (await stat(p).catch(() => undefined))?.isFile() ?? false;
}

const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The `models:` section of a file; with `wholeFileFallback`, a file without one is the section itself. */
async function readModelsSection(file: string, wholeFileFallback: boolean): Promise<unknown> {
  const { data } = await YamlSource.read(file);
  if (data === null || data === undefined) return {};
  if (!isMapping(data)) throw new Error(`${file}: must be a mapping`);
  if ('models' in data) return data.models ?? {};
  return wholeFileFallback ? data : {};
}

export async function loadModelsConfig(opts: LoadModelsConfigOptions): Promise<{ config: ProvidersConfig; source: ModelsConfigSource }> {
  const load = async (file: string, trusted: boolean, kind: ModelsConfigSourceKind, wholeFile: boolean) => {
    const raw = await readModelsSection(file, wholeFile);
    try {
      return { config: loadProvidersConfig(raw, opts.env, { trusted }), source: { kind, file, trusted } };
    } catch (err) {
      throw new Error(`${file}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  };
  if (opts.flagPath !== undefined) {
    const file = path.resolve(opts.cwd, opts.flagPath);
    if (!(await isFile(file))) throw new Error(`--models ${opts.flagPath}: file not found`);
    const inWorkspace = opts.workspace !== undefined && isWithin(await realpathOr(opts.workspace.root), await realpathOr(file));
    return load(file, !inWorkspace, 'flag', true);
  }
  if (await isFile(opts.userConfigPath)) return load(opts.userConfigPath, true, 'user', true);
  const wsConfig = opts.workspace?.configPath;
  if (wsConfig && (await isFile(wsConfig))) return load(wsConfig, false, 'workspace', false);
  return { config: loadProvidersConfig({}, opts.env, {}), source: { kind: 'none', trusted: false } };
}
