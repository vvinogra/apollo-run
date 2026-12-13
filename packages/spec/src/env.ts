// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by appolo-run.
// Based on packages/common/src/testLoader.ts (loadEnvironmentConfig) and workspace.ts (resolveEnvironmentFile).
// Changes: Zod schema with line-numbered errors, all missing env vars reported at once, env names are
// validated before they touch the file system (finalrun #129), and secrets live in a SecretVault.
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { SpecError, type SpecIssue } from './errors.js';
import { scalarToString } from './placeholders.js';
import { EnvFile } from './schema.js';
import { MIN_SCRUBBABLE_SECRET_LENGTH, SecretVault } from './secrets.js';
import { assertWithin, isYamlFile, type Workspace } from './workspace.js';
import { YamlSource } from './yamlSource.js';

export interface LoadedEnv {
  /** Env name (`dev`), or `none` when no env file is used. */
  name: string;
  file?: string;
  app: { android?: string; ios?: string };
  /** Substituted into tests at load time. */
  variables: Record<string, string>;
  /** Secret name -> the environment variable it reads. Safe to log. */
  secretRefs: Record<string, string>;
  /** Resolved secret values. Never log or serialise the values; use vault.scrub(). */
  vault: SecretVault;
  warnings: string[];
}

export interface EnvLoadOptions {
  /** Where `${ENV_VAR}` references are read from. Defaults to `process.env`. */
  processEnv?: Readonly<Record<string, string | undefined>>;
  /** Directory relative env paths are resolved from. Defaults to `process.cwd()`. */
  cwd?: string;
}

const ENV_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** An env with no variables, secrets or app ids. */
export function emptyEnv(): LoadedEnv {
  return { name: 'none', app: {}, variables: {}, secretRefs: {}, vault: SecretVault.empty(), warnings: [] };
}

/** Load one env file and resolve its secrets from the process environment. */
export async function loadEnvFile(file: string, options: EnvLoadOptions & { name?: string } = {}): Promise<LoadedEnv> {
  const source = await YamlSource.read(file);
  const env = source.validate(EnvFile);
  const processEnv = options.processEnv ?? process.env;

  const issues: SpecIssue[] = [];
  const values: Record<string, string> = {};
  const secretRefs: Record<string, string> = {};
  for (const [key, ref] of Object.entries(env.secrets)) {
    const envVar = ref.slice(2, -1);
    secretRefs[key] = envVar;
    const value = processEnv[envVar];
    if (value === undefined || value === '') {
      const state = value === undefined ? 'is not set' : 'is empty';
      issues.push(source.issue(['secrets', key], `environment variable ${envVar} ${state}; export it before running`));
      continue;
    }
    values[key] = value;
  }
  if (issues.length) throw new SpecError(issues);

  const vault = new SecretVault(values);
  const warnings = vault
    .unscrubbableNames()
    .map((n) => `${file}: secret "${n}" is shorter than ${MIN_SCRUBBABLE_SECRET_LENGTH} characters and cannot be scrubbed from logs`);
  const name = options.name ?? path.basename(file).replace(/\.ya?ml$/i, '');
  return {
    name,
    file: path.resolve(file),
    app: { ...env.app },
    variables: Object.fromEntries(Object.entries(env.variables).map(([k, v]) => [k, scalarToString(v)])),
    secretRefs,
    vault,
    warnings,
  };
}

/** Env files in the workspace env dir, by name. */
export async function listEnvNames(workspace: Workspace): Promise<{ name: string; file: string }[]> {
  const entries = await readdir(workspace.envDir, { withFileTypes: true }).catch(() => []);
  const found = entries
    .filter((e) => e.isFile() && isYamlFile(e.name))
    .map((e) => ({ name: e.name.replace(/\.ya?ml$/i, ''), file: path.join(workspace.envDir, e.name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const seen = new Set<string>();
  for (const { name } of found) {
    if (seen.has(name)) throw new Error(`${workspace.envDir} has both ${name}.yaml and ${name}.yml; keep one`);
    seen.add(name);
  }
  return found;
}

/**
 * Pick and load the env for a run.
 * - A value with a path separator or a .yaml/.yml extension is a file path (relative to `cwd`).
 * - Otherwise it is a name looked up in the workspace env dir (`.appolo/env/<name>.yaml`).
 * - With no value: no env files -> empty env; `dev` if present; the only file if there is one;
 *   otherwise an error listing the choices.
 */
export async function resolveEnv(
  workspace: Workspace,
  nameOrPath?: string,
  options: EnvLoadOptions = {},
): Promise<LoadedEnv> {
  const requested = nameOrPath?.trim();
  if (requested && (/[\\/]/.test(requested) || isYamlFile(requested))) {
    return loadEnvFile(path.resolve(options.cwd ?? process.cwd(), requested), options);
  }
  const available = await listEnvNames(workspace);
  const names = available.map((e) => e.name);
  if (requested) {
    if (!ENV_NAME.test(requested)) throw new Error(`invalid env name "${requested}": use letters, digits, ., _ and -`);
    const match = available.find((e) => e.name === requested);
    if (!match) {
      throw new Error(
        `env "${requested}" not found in ${workspace.envDir}` +
          (names.length ? `; available: ${names.join(', ')}` : '; that directory has no env files'),
      );
    }
    assertWithin(workspace.envDir, match.file, 'env file');
    return loadEnvFile(match.file, { ...options, name: match.name });
  }
  if (available.length === 0) return emptyEnv();
  const pick = available.find((e) => e.name === 'dev') ?? (available.length === 1 ? available[0] : undefined);
  if (!pick) throw new Error(`several envs in ${workspace.envDir}; pass --env <name>. Available: ${names.join(', ')}`);
  return loadEnvFile(pick.file, { ...options, name: pick.name });
}
