/**
 * `apollo-run init`: start an apollo workspace in the current directory: an env file with the app ids
 * and one smoke test. With `--model`, also the user-level models config, when there is none yet.
 * Never overwrites a file: one that exists is kept and reported, and the next steps are about what
 * the files there hold.
 */
import { existsSync } from 'node:fs';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Env } from '@apollo-run/providers';
import type { Workspace } from '@apollo-run/spec';
import { detectAppIds, type AppIdCandidate } from './app-ids.js';
import { EXIT_USAGE, UsageError, parseFlags, usageError } from './args.js';
import { DOCS_URL, INIT_USAGE } from './help.js';

export { INIT_USAGE };

/** A file could not be written. */
export const EXIT_INIT_FAILED = 1;

export interface InitCommandDeps {
  cwd: string;
  home: string;
  env: Env;
  /** The user-level models config. Default: as `apollo-run run` finds it. */
  userConfigPath?: string;
  /** `--debug` / APOLLO_DEBUG: gets each debug line (main writes it to stderr). */
  debug?: (message: string) => void;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  /**
   * Ask which of several found app ids to use; resolves to an index into `candidates`. Default: a
   * prompt on the terminal when stdin and stdout are one, else none (the first is used).
   */
  choose?: (platform: 'android' | 'ios', candidates: readonly AppIdCandidate[]) => Promise<number>;
}

/** Ask on the terminal; undefined when there is none. */
function terminalChooser(): InitCommandDeps['choose'] {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return undefined;
  return async (platform, candidates) => {
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      process.stdout.write(`Found several ${platform} app ids:\n${candidates.map((c, i) => `  ${i + 1}. ${c.id}  (${c.source})`).join('\n')}\n`);
      for (;;) {
        const answer = (await rl.question(`Which one should apollo test? [1-${candidates.length}, default 1] `)).trim();
        if (answer === '') return 0;
        const n = Number(answer);
        if (Number.isInteger(n) && n >= 1 && n <= candidates.length) return n - 1;
      }
    } finally {
      rl.close();
    }
  };
}

/** Android application ids and iOS bundle ids: dot-separated segments, at least two. */
const APP_ID = /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/;
/** `provider/model`; the provider is checked when a run loads the config. */
const MODEL = /^[a-z][a-z0-9-]*\/[A-Za-z0-9]([A-Za-z0-9._:@/-]*[A-Za-z0-9])?$/;
const PLACEHOLDER_APP = 'com.example.app';

export function envFile(apps: { android?: string; ios?: string }): string {
  const placeholder = !apps.android && !apps.ios;
  const lines = [
    '# The app under test. `apollo-run run` uses this env by default (--env dev).',
    `# Docs: ${DOCS_URL}#env-files-and-suites`,
    'app:',
  ];
  if (placeholder) {
    lines.push('  # Replace with your app\'s id; keep only the platforms you test.');
    lines.push(`  android: ${PLACEHOLDER_APP}`, `  ios: ${PLACEHOLDER_APP}`);
  } else {
    if (apps.android) lines.push(`  android: ${apps.android}`);
    if (apps.ios) lines.push(`  ios: ${apps.ios}`);
  }
  lines.push(
    '# Optional: the build to install on each device before its first test, relative to this file.',
    '# It also pins the replay cache to that build, so later runs replay passing steps with no model call.',
    '# app_file:',
    '#   android: ../../app/build/outputs/apk/debug/app-debug.apk',
    '# variables:',
    '#   base_url: https://dev.example.com',
    '# Secrets are read from the environment; the model only ever sees ${secrets.email}.',
    '# secrets:',
    '#   email: ${APP_TEST_EMAIL}',
    '',
  );
  return lines.join('\n');
}

export const SMOKE_TEST = `# Run it with: apollo-run run   (or: apollo-run run --tag smoke)
# Steps are plain language; assert: checks are deterministic and win over the model's verdict.
name: The app opens to its first screen
tags: [smoke]
timeout_s: 180
max_cost_usd: 0.20
steps:
  - Launch the app
  - Dismiss any onboarding, permission or notification dialogs
expected_state:
  - The app shows its first screen, with no error message or crash dialog
`;

export function userConfigFile(model: string): string {
  return `# apollo user config: models, and opt-ins (allow:). Kept out of the project on purpose.\nmodels:\n  default: ${model}\n`;
}

/** `file` (`*.yaml`), or its `.yml` when only that is there: writing both would give the workspace two files of one name. */
function existingOr(file: string): string {
  const yml = file.replace(/\.yaml$/, '.yml');
  return !existsSync(file) && existsSync(yml) ? yml : file;
}

/** The `app:` ids of an env file that is there; none when it does not load (`apollo-run list` says why). */
async function appsOf(file: string): Promise<{ android?: string; ios?: string }> {
  const { loadEnvFile } = await import('@apollo-run/spec');
  return loadEnvFile(file, { processEnv: {} }).then((env) => env.app, () => ({}));
}

const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The planner's model as the models config of a run names it, read without loading the providers:
 * the user-level config when there is one, else the workspace's apollo.config.yaml (loadModelsConfig's
 * sources in its order). `model` is undefined when that file names none or does not read. `key` is
 * where a user-level config takes its default model: without `models:`, a file that holds model
 * settings is the models config itself, and adding the section would hide them.
 */
async function modelInFiles(
  userConfig: string | undefined,
  workspaceConfig: string | undefined,
): Promise<{ model: string | undefined; key: 'models.default' | 'default' }> {
  const user = userConfig !== undefined && existsSync(userConfig);
  const file = user ? userConfig : workspaceConfig;
  const none = { model: undefined, key: 'models.default' } as const;
  if (file === undefined || !existsSync(file)) return none;
  const { YamlSource } = await import('@apollo-run/spec');
  const data = await YamlSource.read(file).then((source) => source.data, () => undefined);
  // A user-level config without `models:` is the models config itself.
  const models = isMapping(data) && 'models' in data ? data.models : user ? data : undefined;
  if (!isMapping(models)) return none;
  // `allow:` and `limits:` are the file's own settings, not the models config.
  const bare = isMapping(data) && !('models' in data) && Object.keys(data).some((k) => k !== 'allow' && k !== 'limits');
  const planner = isMapping(models.roles) && isMapping(models.roles.planner) ? models.roles.planner.model : undefined;
  const model = planner ?? models.default;
  return { model: typeof model === 'string' ? model : undefined, key: bare ? 'default' : 'models.default' };
}

/** Paths as the file system compares them: case-insensitive on Windows and macOS (by default). */
function samePath(a: string, b: string): boolean {
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  return fold ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Write `text` to `file` unless it exists. Returns whether it was written. The file's directory,
 * once created, must resolve inside `realRoot`: a symlinked folder in a cloned repository must not
 * make init write elsewhere. `wx` refuses a file that exists, a symlink included.
 */
async function writeNew(file: string, text: string, realRoot: string): Promise<boolean> {
  if (existsSync(file)) return false;
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const realDir = await realpath(dir);
  const { isWithin } = await import('@apollo-run/spec');
  if (!isWithin(realRoot, realDir)) throw new Error(`${dir} resolves to ${realDir}, outside the workspace ${realRoot}; not writing there`);
  try {
    await writeFile(file, text, { flag: 'wx' });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

export async function initCommand(args: readonly string[], deps: InitCommandDeps): Promise<number> {
  let values: { android?: string; ios?: string; model?: string; debug?: boolean; help?: boolean };
  try {
    ({ values } = parseFlags({
      args: [...args],
      options: {
        android: { type: 'string' },
        ios: { type: 'string' },
        model: { type: 'string' },
        debug: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    return usageError(deps.stderr, 'init', err.message);
  }
  if (values.help) {
    deps.stdout.write(INIT_USAGE);
    return 0;
  }
  for (const flag of ['android', 'ios'] as const) {
    const id = values[flag];
    if (id !== undefined && !APP_ID.test(id)) {
      return usageError(deps.stderr, 'init', `--${flag} must be an app id like com.example.app, got "${id}"`);
    }
  }
  if (values.model !== undefined && !MODEL.test(values.model)) {
    return usageError(deps.stderr, 'init', `--model must be provider/model, like anthropic/claude-sonnet-5-5, got "${values.model}"`);
  }

  // Loaded here, after the flags are checked: a usage error does not wait for these. Only the
  // workspace code and the config path's one function: not the runner, which loads every device,
  // model and network package (help.test.ts checks it).
  const { findWorkspace, findWorkspaceRoot, realpathOr, workspaceAt } = await import('@apollo-run/spec');
  const { defaultUserConfigPath } = await import('@apollo-run/runner/user-config-path');
  const { stdout, debug } = deps;
  const cwd = path.resolve(deps.cwd);
  const realCwd = await realpathOr(cwd);
  if (deps.home && path.isAbsolute(deps.home) && samePath(await realpathOr(path.resolve(deps.home)), realCwd)) {
    deps.stderr.write('apollo-run init: run it in your project\'s directory, not your home directory (~/.apollo holds user-level state).\n');
    return EXIT_USAGE;
  }
  const existing = await findWorkspaceRoot(cwd, { home: deps.home }).catch(() => undefined);
  if (existing && existing.root !== cwd) {
    deps.stderr.write(
      `apollo-run init: ${cwd} is inside the workspace at ${existing.root}; run "apollo-run init" there, ` +
        `or add tests to that workspace instead.\n`,
    );
    return EXIT_USAGE;
  }
  let workspace: Workspace;
  try {
    // An apollo.config.yaml here may move the tests and env folders (paths:): write where runs read.
    workspace = existing ? await findWorkspace(cwd, { home: deps.home }) : workspaceAt(cwd);
  } catch (err) {
    deps.stderr.write(`apollo-run init: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_USAGE;
  }
  debug?.(`init: workspace ${workspace.root} (${existing ? `exists, config ${workspace.configPath ?? 'none'}` : 'new'}; tests ${workspace.testsDir}, env ${workspace.envDir})`);

  const envPath = existingOr(path.join(workspace.envDir, 'dev.yaml'));
  const apps: { android?: string; ios?: string } = { ...(values.android ? { android: values.android } : {}), ...(values.ios ? { ios: values.ios } : {}) };
  // Ids are looked for, and asked about, only when there is an env file to write them into.
  if (existsSync(envPath)) {
    debug?.(`init: ${envPath} is there, so no app ids are looked for`);
  } else if (!apps.android || !apps.ios) {
    const found = await detectAppIds(cwd);
    debug?.(`init: app ids found in ${cwd}: android [${found.android.map((c) => `${c.id} from ${c.source}`).join(', ')}], ios [${found.ios.map((c) => `${c.id} from ${c.source}`).join(', ')}]`);
    const choose = deps.choose ?? terminalChooser();
    for (const platform of ['android', 'ios'] as const) {
      const list = found[platform];
      if (apps[platform] || !list.length) continue;
      let pick = 0;
      if (list.length > 1) {
        pick = choose ? await choose(platform, list) : 0;
        if (!choose) {
          stdout.write(`found ${list.length} ${platform} app ids, using the first (pass --${platform} to pick another):\n`);
          for (const c of list) stdout.write(`  ${c.id}  (${c.source})\n`);
        }
      }
      const chosen = list[Math.min(Math.max(pick, 0), list.length - 1)]!;
      apps[platform] = chosen.id;
      stdout.write(`${platform} app id: ${chosen.id} (from ${chosen.source})\n`);
    }
  }
  const files: Array<{ file: string; text: string }> = [
    { file: envPath, text: envFile(apps) },
    { file: existingOr(path.join(workspace.testsDir, 'smoke', 'app-opens.yaml')), text: SMOKE_TEST },
  ];
  const userConfig = deps.userConfigPath ?? defaultUserConfigPath(deps.env, deps.home);
  /** The app ids of the env file that was there and is kept; undefined when init wrote it. */
  let keptApps: { android?: string; ios?: string } | undefined;
  try {
    for (const { file, text } of files) {
      const wrote = await writeNew(file, text, await realpathOr(workspace.root));
      debug?.(`init: ${wrote ? 'wrote' : 'kept (it exists)'} ${file}`);
      stdout.write(`${wrote ? 'created' : 'kept   '} ${path.relative(cwd, file)}\n`);
      if (file === envPath && !wrote) keptApps = await appsOf(envPath);
    }
    for (const platform of ['android', 'ios'] as const) {
      const id = values[platform];
      if (keptApps && id !== undefined && keptApps[platform] !== id) {
        stdout.write(`--${platform} ${id} was not written: set app.${platform} in ${path.relative(cwd, envPath)} yourself\n`);
      }
    }
    if (values.model !== undefined) {
      debug?.(`init: user-level models config ${userConfig ?? 'none (HOME is not set)'}`);
      if (!userConfig) {
        stdout.write(`No user config location (HOME is not set): set APOLLO_MODEL=${values.model} instead.\n`);
      } else if (await writeNew(userConfig, userConfigFile(values.model), path.parse(path.resolve(userConfig)).root)) {
        stdout.write(`created ${userConfig} (models.default: ${values.model})\n`);
      } else {
        const { model: named, key } = await modelInFiles(userConfig, undefined);
        stdout.write(
          named === undefined
            ? `kept    ${userConfig}: set ${key}: ${values.model} in it yourself\n`
            : named === values.model
              ? `kept    ${userConfig} (it already names ${named})\n`
              : `kept    ${userConfig}: it already names a model (${named}); edit it to use ${values.model}\n`,
        );
      }
    }
  } catch (err) {
    deps.stderr.write(`apollo-run init: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_INIT_FAILED;
  }

  const inEnv = keptApps ?? (apps.android || apps.ios ? apps : { android: PLACEHOLDER_APP });
  const inFiles = await modelInFiles(userConfig, workspace.configPath);
  const named = deps.env.APOLLO_MODEL_PLANNER || deps.env.APOLLO_MODEL || inFiles.model;
  // `init --model` writes only a user config that is not there yet: one that is, is edited by hand.
  const nameModel = !userConfig
    ? 'Name a model: APOLLO_MODEL=... in the environment.'
    : existsSync(userConfig)
      ? `Name a model: set ${inFiles.key} in ${userConfig}, or APOLLO_MODEL=... in the environment.`
      : 'Name a model: apollo-run init --model anthropic/claude-sonnet-5-5, or APOLLO_MODEL=... in the environment.';
  const steps = [
    ...(Object.values(inEnv).includes(PLACEHOLDER_APP) ? [`Put your app's id in ${path.relative(cwd, envPath)} (now ${PLACEHOLDER_APP}).`] : []),
    ...(named ? [] : [nameModel]),
    'Set your provider\'s key (e.g. ANTHROPIC_API_KEY).',
    'Keep run output out of git: add artifacts/ (and .apollo/cache/ unless you want to share it) to .gitignore.',
    'Check the machine: apollo-run doctor',
    'Run the test: apollo-run run',
  ];
  stdout.write(`\nNext:\n${steps.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}\n`);
  return 0;
}
