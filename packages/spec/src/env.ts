// Licensed under Apache-2.0. Modified by apollo-run.
// Env file lookup and loading.
// Changes: Zod schema with line-numbered errors, all missing env vars reported at once, env names are
// validated before they touch the file system, secrets live in a SecretVault, unset
// secrets fail only when a selected test needs them, and variable values keep their source text.
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { inboxConfigProblem } from '@apollo-run/otp';
import { SpecError, type SpecIssue } from './errors.js';
import { REFERENCE_PATTERN, isEscaped, misspelledReferences } from './placeholders.js';
import { EnvFile } from './schema.js';
import { MIN_SCRUBBABLE_SECRET_LENGTH, SecretVault, ShortSecretError } from './secrets.js';
import { assertRealWithin, isYamlFile, type Workspace } from './workspace.js';
import { YamlSource } from './yamlSource.js';

export interface LoadedEnv {
  /** Env name (`dev`), or `none` when no env file is used. */
  name: string;
  file?: string;
  app: { android?: string; ios?: string };
  /** `app_file:` per platform, resolved to absolute paths (relative ones from the env file's directory). */
  appFile?: { android?: string; ios?: string };
  /** `symbols:` per platform (Android mapping.txt, iOS dSYM), resolved as `appFile`. */
  symbols?: { android?: string; ios?: string };
  /** Substituted into tests at load time. */
  variables: Record<string, string>;
  /** Secret name -> the environment variable it reads. Safe to log. */
  secretRefs: Record<string, string>;
  /**
   * Resolved secret values. Never log or serialise the values; use vault.scrub(). To type a
   * test's text, use `vault.forTest(test.secrets).resolve(text)`, never `vault.resolve` directly.
   */
  vault: SecretVault;
  /**
   * Declared secrets whose environment variable is not set or empty, with the issue to report.
   * They are an error only for tests that reference them (see requireSecrets / planRun).
   */
  missingSecrets: Record<string, SpecIssue>;
  /**
   * Email inboxes for one-time codes, by name, as written (`api_key`/`password` are still
   * `${secrets.x}` references; `@apollo-run/otp`'s createInbox resolves them through the test's vault).
   */
  inboxes?: Record<string, EnvInbox>;
  /**
   * Inboxes whose settings cannot work, by name, with the issue to report. Like `missingSecrets`,
   * an error only for tests that read from the inbox.
   */
  inboxProblems?: Record<string, SpecIssue>;
  warnings: string[];
}

/** One `inboxes:` entry of an env file. */
export type EnvInbox = EnvFile['inboxes'][string];

export interface EnvLoadOptions {
  /** Where `${ENV_VAR}` references are read from. Defaults to `process.env`. */
  processEnv?: Readonly<Record<string, string | undefined>>;
  /** Directory relative env paths are resolved from. Defaults to `process.cwd()`. */
  cwd?: string;
  /**
   * Accept secret values shorter than 3 characters. They cannot be scrubbed from logs and reports,
   * so by default they are an error.
   */
  allowShortSecrets?: boolean;
}

const ENV_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** An env with no variables, secrets or app ids. */
export function emptyEnv(): LoadedEnv {
  return { name: 'none', app: {}, appFile: {}, symbols: {}, variables: {}, secretRefs: {}, vault: SecretVault.empty(), missingSecrets: {}, inboxes: {}, warnings: [] };
}

/**
 * Load one env file and read its secrets from the process environment. An unset secret is not an
 * error here: it is recorded in `missingSecrets` and fails only when a selected test uses it.
 */
export async function loadEnvFile(file: string, options: EnvLoadOptions & { name?: string } = {}): Promise<LoadedEnv> {
  const source = await YamlSource.read(file);
  const env = source.validate(EnvFile);
  const processEnv = options.processEnv ?? process.env;

  const issues: SpecIssue[] = [];
  const variables: Record<string, string> = {};
  for (const [key, value] of Object.entries(env.variables)) {
    const text = source.scalarString(['variables', key], value);
    // `\${variables.x}` and `\${params.x}` are literal text; a secret or memory reference cannot be.
    const refs = [...text.matchAll(REFERENCE_PATTERN)]
      .filter((m) => !(isEscaped(text, m.index) && (m[1] === 'variables' || m[1] === 'params')))
      .map((m) => m[0]);
    if (refs.length) {
      issues.push(
        source.issue(['variables', key], `variable values cannot reference ${refs.join(', ')}; use the reference in the test instead (secrets belong under secrets:)`),
      );
    }
    for (const problem of misspelledReferences(text)) issues.push(source.issue(['variables', key], problem));
    // Its escapes are removed where the value is inserted.
    variables[key] = text;
  }

  const values: Record<string, string> = {};
  const secretRefs: Record<string, string> = {};
  const missingSecrets: Record<string, SpecIssue> = {};
  for (const [key, ref] of Object.entries(env.secrets)) {
    const envVar = ref.slice(2, -1);
    secretRefs[key] = envVar;
    const value = processEnv[envVar];
    if (value === undefined || value === '') {
      const state = value === undefined ? 'is not set' : 'is empty';
      missingSecrets[key] = source.issue(['secrets', key], `environment variable ${envVar} ${state}; export it before running`);
      continue;
    }
    values[key] = value;
    if (value.length < MIN_SCRUBBABLE_SECRET_LENGTH && !options.allowShortSecrets) {
      issues.push(
        source.issue(
          ['secrets', key],
          `the value of ${envVar} is shorter than ${MIN_SCRUBBABLE_SECRET_LENGTH} characters and could not be scrubbed from logs; use a longer value`,
        ),
      );
    }
  }
  for (const [inbox, config] of Object.entries(env.inboxes)) {
    for (const field of ['api_key', 'password', 'username'] as const) {
      const ref = config[field] && /^\$\{secrets\.([A-Za-z0-9_-]+)\}$/.exec(config[field])?.[1];
      if (ref && !(ref in env.secrets)) {
        issues.push(source.issue(['inboxes', inbox, field], `unknown secret \${secrets.${ref}}; declare it under secrets:`));
      }
    }
  }
  if (issues.length) throw new SpecError(issues);

  let vault: SecretVault;
  try {
    vault = new SecretVault(values, {
      allowShortSecrets: options.allowShortSecrets,
      unavailable: Object.fromEntries(Object.entries(missingSecrets).map(([k, i]) => [k, i.message])),
    });
  } catch (err) {
    if (err instanceof ShortSecretError) throw new SpecError(err.secretNames.map((n) => source.issue(['secrets', n], err.message)));
    throw err;
  }
  const warnings = vault
    .unscrubbableNames()
    .map((n) => `${file}: secret "${n}" is shorter than ${MIN_SCRUBBABLE_SECRET_LENGTH} characters and cannot be scrubbed from logs`);
  const inboxProblems: Record<string, SpecIssue> = {};
  for (const [inbox, config] of Object.entries(env.inboxes)) {
    const problem = inboxConfigProblem(config, inbox);
    if (problem) inboxProblems[inbox] = source.issue(['inboxes', inbox], problem);
  }
  const name = options.name ?? path.basename(file).replace(/\.ya?ml$/i, '');
  const dir = path.dirname(path.resolve(file));
  const appFile = Object.fromEntries(Object.entries(env.app_file).map(([p, f]) => [p, path.resolve(dir, f)])) as LoadedEnv['appFile'];
  const symbols = Object.fromEntries(Object.entries(env.symbols).map(([p, f]) => [p, path.resolve(dir, f)])) as LoadedEnv['symbols'];
  return { name, file: path.resolve(file), app: { ...env.app }, appFile, symbols, variables, secretRefs, vault, missingSecrets, inboxes: { ...env.inboxes }, inboxProblems, warnings };
}

/**
 * Throw one SpecError naming every secret in `names` whose environment variable is not set. Call
 * it with the secrets of the tests that will run; `neededBy` maps a secret to the tests using it.
 */
export function requireSecrets(env: LoadedEnv, names: Iterable<string>, neededBy?: ReadonlyMap<string, readonly string[]>): void {
  const issues: SpecIssue[] = [];
  for (const name of [...new Set(names)].sort()) {
    const issue = (env.missingSecrets as LoadedEnv['missingSecrets'] | undefined)?.[name];
    if (!issue) continue;
    const users = neededBy?.get(name);
    issues.push(users?.length ? { ...issue, message: `${issue.message} (needed by ${users.join(', ')})` } : issue);
  }
  if (issues.length) throw new SpecError(issues);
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
 * - Otherwise it is a name looked up in the workspace env dir (`.apollo/env/<name>.yaml`).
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
    await assertRealWithin(workspace.envDir, match.file, 'env file');
    return loadEnvFile(match.file, { ...options, name: match.name });
  }
  if (available.length === 0) return emptyEnv();
  const pick = available.find((e) => e.name === 'dev') ?? (available.length === 1 ? available[0] : undefined);
  if (!pick) throw new Error(`several envs in ${workspace.envDir}; pass --env <name>. Available: ${names.join(', ')}`);
  return loadEnvFile(pick.file, { ...options, name: pick.name });
}
