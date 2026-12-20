/**
 * `apollo-run init`: start an apollo workspace in the current directory: an env file with the app ids
 * and one smoke test. With `--model`, also the user-level models config, when there is none yet.
 * Never overwrites a file: one that exists is kept and reported.
 */
import { existsSync } from 'node:fs';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { Env } from '@apollo-run/providers';
import { defaultUserConfigPath } from '@apollo-run/runner';
import { findWorkspace, findWorkspaceRoot, isWithin, realpathOr, workspaceAt, type Workspace } from '@apollo-run/spec';
import { detectAppIds, type AppIdCandidate } from './app-ids.js';

const EXIT_USAGE = 2;
/** A file could not be written. */
export const EXIT_INIT_FAILED = 1;

export const INIT_USAGE = `Usage: apollo-run init [--android <app id>] [--ios <bundle id>] [--model <provider/model>]

Start an apollo workspace in the current directory:

  .apollo/env/dev.yaml               the app under test (app ids per platform), variables, secrets
  .apollo/tests/smoke/app-opens.yaml a first test: the app opens to its first screen

  --android <app id>        The Android application id (e.g. com.example.app); default: found in the project
  --ios <bundle id>         The iOS bundle id; default: found in the project
  --model <provider/model>  Also write the user-level models config ($XDG_CONFIG_HOME/apollo/config.yaml,
                            default ~/.config/apollo/config.yaml) with this default model, when that
                            file does not exist yet (e.g. anthropic/claude-sonnet-5-5)
  -h, --help                Show this help

Run it in your app's repository: init reads the Android applicationId from the app module's Gradle
file and the iOS bundle id from the Xcode project, in native, Flutter (android/app, ios/Runner.xcodeproj)
and React Native (android/app, ios/<Name>.xcodeproj) layouts. When it finds several (flavors, build
types, targets), it asks which one to test, or uses the first and lists the others when there is no
terminal to ask on. --android and --ios override what it finds. With no id found or given, the env
file gets the placeholder com.example.app: replace it with your app's id.

Files that exist already are kept, never overwritten.
`;

export interface InitCommandDeps {
  cwd: string;
  home: string;
  env: Env;
  /** The user-level models config. Default: as `apollo-run run` finds it. */
  userConfigPath?: string;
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
    '# Docs: https://github.com/vvinogra/apollo-run/blob/main/docs/how-it-works.md#env-files-and-suites',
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
  let values: { android?: string; ios?: string; model?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        android: { type: 'string' },
        ios: { type: 'string' },
        model: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch (err) {
    deps.stderr.write(`apollo-run init: ${err instanceof Error ? err.message : String(err)}\n\n${INIT_USAGE}`);
    return EXIT_USAGE;
  }
  if (values.help) {
    deps.stdout.write(INIT_USAGE);
    return 0;
  }
  for (const flag of ['android', 'ios'] as const) {
    const id = values[flag];
    if (id !== undefined && !APP_ID.test(id)) {
      deps.stderr.write(`apollo-run init: --${flag} must be an app id like com.example.app, got "${id}"\n`);
      return EXIT_USAGE;
    }
  }
  if (values.model !== undefined && !MODEL.test(values.model)) {
    deps.stderr.write(`apollo-run init: --model must be provider/model, like anthropic/claude-sonnet-5-5, got "${values.model}"\n`);
    return EXIT_USAGE;
  }

  const { stdout } = deps;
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

  const apps: { android?: string; ios?: string } = { ...(values.android ? { android: values.android } : {}), ...(values.ios ? { ios: values.ios } : {}) };
  if (!apps.android || !apps.ios) {
    const found = await detectAppIds(cwd);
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
  const envPath = path.join(workspace.envDir, 'dev.yaml');
  const files: Array<{ file: string; text: string }> = [
    { file: envPath, text: envFile(apps) },
    { file: path.join(workspace.testsDir, 'smoke', 'app-opens.yaml'), text: SMOKE_TEST },
  ];
  const userConfig = deps.userConfigPath ?? defaultUserConfigPath(deps.env, deps.home);
  try {
    for (const { file, text } of files) {
      const wrote = await writeNew(file, text, await realpathOr(workspace.root));
      stdout.write(`${wrote ? 'created' : 'kept   '} ${path.relative(cwd, file)}\n`);
    }
    if (values.model !== undefined) {
      if (!userConfig) {
        stdout.write(`No user config location (HOME is not set): set APOLLO_MODEL=${values.model} instead.\n`);
      } else if (await writeNew(userConfig, userConfigFile(values.model), path.parse(path.resolve(userConfig)).root)) {
        stdout.write(`created ${userConfig} (models.default: ${values.model})\n`);
      } else {
        stdout.write(`kept    ${userConfig}: set models.default: ${values.model} in it yourself if it has none\n`);
      }
    }
  } catch (err) {
    deps.stderr.write(`apollo-run init: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_INIT_FAILED;
  }

  const placeholder = !apps.android && !apps.ios;
  const steps = [
    ...(placeholder ? [`Put your app's id in ${path.relative(cwd, envPath)} (now ${PLACEHOLDER_APP}).`] : []),
    ...(values.model === undefined
      ? ['Name a model: apollo-run init --model anthropic/claude-sonnet-5-5, or APOLLO_MODEL=... in the environment.']
      : []),
    'Set your provider\'s key (e.g. ANTHROPIC_API_KEY).',
    'Keep run output out of git: add artifacts/ (and .apollo/cache/ unless you want to share it) to .gitignore.',
    'Check the machine: apollo-run doctor',
    'Run the test: apollo-run run',
  ];
  stdout.write(`\nNext:\n${steps.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}\n`);
  return 0;
}
