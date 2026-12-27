// `apollo-run init` and `apollo-run doctor` through main(): files written, flags, output and exit codes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DoctorOptions, DoctorReport } from '@apollo-run/runner';
import { loadModelsConfig } from '@apollo-run/runner';
import { compileTestFile, findWorkspace, loadEnvFile } from '@apollo-run/spec';
import { USAGE, main, type CliDeps } from './main.js';

class Capture {
  text = '';
  write(s: string): void {
    this.text += s;
  }
}

function box(t: { after(fn: () => void): void }) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'apollo-cli-init-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const proj = path.join(root, 'proj');
  const home = path.join(root, 'home');
  mkdirSync(proj);
  mkdirSync(home);
  const stdout = new Capture();
  const stderr = new Capture();
  const userConfigPath = path.join(home, '.config', 'apollo', 'config.yaml');
  const deps = (over: Partial<CliDeps> = {}): Partial<CliDeps> => ({
    cwd: proj,
    home,
    env: {},
    userConfigPath,
    stdout,
    stderr,
    ...over,
  });
  return { root, proj, home, stdout, stderr, userConfigPath, deps };
}

test('apollo-run --help lists init and doctor', async () => {
  assert.match(USAGE, /^ {2}init /m);
  assert.match(USAGE, /^ {2}doctor /m);
});

test('init writes an env file and a smoke test that load and compile', async (t) => {
  const b = box(t);
  assert.equal(await main(['init', '--android', 'com.acme.shop'], b.deps()), 0, b.stderr.text);
  const envPath = path.join(b.proj, '.apollo', 'env', 'dev.yaml');
  const testPath = path.join(b.proj, '.apollo', 'tests', 'smoke', 'app-opens.yaml');
  assert.match(b.stdout.text, /created \.apollo\/env\/dev\.yaml/);
  assert.match(b.stdout.text, /created \.apollo\/tests\/smoke\/app-opens\.yaml/);
  assert.match(b.stdout.text, /apollo-run doctor/);
  assert.match(b.stdout.text, /Name a model/);
  assert.doesNotMatch(b.stdout.text, /com\.example\.app/);

  const env = await loadEnvFile(envPath, { processEnv: {}, name: 'dev' });
  assert.deepEqual(env.app, { android: 'com.acme.shop' });
  const workspace = await findWorkspace(b.proj, { home: b.home });
  assert.equal(workspace.root, b.proj);
  const [compiled] = await compileTestFile(testPath, { workspace, env });
  assert.equal(compiled?.name, 'The app opens to its first screen');
  assert.deepEqual(compiled?.tags, ['smoke']);
});

test('init without app ids writes the placeholder and says to replace it', async (t) => {
  const b = box(t);
  assert.equal(await main(['init'], b.deps()), 0, b.stderr.text);
  const env = await loadEnvFile(path.join(b.proj, '.apollo', 'env', 'dev.yaml'), { processEnv: {} });
  assert.deepEqual(env.app, { android: 'com.example.app', ios: 'com.example.app' });
  assert.match(b.stdout.text, /Put your app's id in \.apollo\/env\/dev\.yaml/);
});

test('init again keeps every file, never overwriting', async (t) => {
  const b = box(t);
  assert.equal(await main(['init', '--ios', 'com.acme.shop'], b.deps()), 0);
  const envPath = path.join(b.proj, '.apollo', 'env', 'dev.yaml');
  writeFileSync(envPath, 'app:\n  ios: com.mine.edited\n');
  const out = new Capture();
  assert.equal(await main(['init', '--android', 'com.other'], b.deps({ stdout: out })), 0);
  assert.equal(readFileSync(envPath, 'utf8'), 'app:\n  ios: com.mine.edited\n');
  assert.match(out.text, /kept {4}\.apollo\/env\/dev\.yaml/);
  assert.match(out.text, /kept {4}\.apollo\/tests\/smoke\/app-opens\.yaml/);
});

test('init again in a set-up project asks for no app id and hints at nothing the files already hold', async (t) => {
  const b = box(t);
  assert.equal(await main(['init', '--android', 'com.acme.shop', '--model', 'anthropic/claude-sonnet-5-5'], b.deps()), 0, b.stderr.text);
  // Two ids in the project: a new env file would ask which one.
  mkdirSync(path.join(b.proj, 'app'));
  writeFileSync(path.join(b.proj, 'app', 'build.gradle'), "android {\n  flavorDimensions 'e'\n  productFlavors {\n    dev { applicationId 'com.acme.dev' }\n    prod { applicationId 'com.acme.prod' }\n  }\n}\n");
  const out = new Capture();
  const choose = async (): Promise<number> => assert.fail('no env file is written, so no app id is asked for');
  assert.equal(await main(['init'], b.deps({ stdout: out, chooseAppId: choose })), 0, b.stderr.text);
  assert.doesNotMatch(out.text, /app id/);
  assert.doesNotMatch(out.text, /com\.example\.app/);
  assert.doesNotMatch(out.text, /Name a model/);
  assert.match(out.text, /apollo-run doctor/);
});

test('init says which id it did not write into a kept env file, and asks to replace a placeholder that is still there', async (t) => {
  const b = box(t);
  assert.equal(await main(['init'], b.deps()), 0, b.stderr.text);
  const out = new Capture();
  assert.equal(await main(['init', '--android', 'com.other'], b.deps({ stdout: out })), 0);
  assert.match(out.text, /--android com\.other was not written: set app\.android in \.apollo\/env\/dev\.yaml yourself/);
  assert.match(out.text, /Put your app's id in \.apollo\/env\/dev\.yaml \(now com\.example\.app\)/);
});

test('init counts a .yml env file and test as the ones it would write', async (t) => {
  const b = box(t);
  const envDir = path.join(b.proj, '.apollo', 'env');
  const testDir = path.join(b.proj, '.apollo', 'tests', 'smoke');
  mkdirSync(envDir, { recursive: true });
  mkdirSync(testDir, { recursive: true });
  writeFileSync(path.join(envDir, 'dev.yml'), 'app:\n  android: com.acme.shop\n');
  writeFileSync(path.join(testDir, 'app-opens.yml'), 'name: mine\nsteps:\n  - Launch the app\n');
  assert.equal(await main(['init'], b.deps()), 0, b.stderr.text);
  assert.match(b.stdout.text, /kept {4}\.apollo\/env\/dev\.yml/);
  assert.match(b.stdout.text, /kept {4}\.apollo\/tests\/smoke\/app-opens\.yml/);
  assert.ok(!existsSync(path.join(envDir, 'dev.yaml')));
  assert.ok(!existsSync(path.join(testDir, 'app-opens.yaml')));
});

test('init asks to name a model only when none is configured', async (t) => {
  const b = box(t);
  const run = async (over: Partial<CliDeps> = {}, args: string[] = []): Promise<string> => {
    const out = new Capture();
    assert.equal(await main(['init', ...args], b.deps({ stdout: out, ...over })), 0, b.stderr.text);
    return out.text;
  };
  assert.match(await run(), /Name a model: apollo-run init --model /);
  assert.doesNotMatch(await run({ env: { APOLLO_MODEL: 'openai/gpt-5' } }), /Name a model/);
  writeFileSync(path.join(b.proj, 'apollo.config.yaml'), 'models:\n  roles:\n    planner:\n      model: openai/gpt-5\n');
  assert.doesNotMatch(await run(), /Name a model/);
  // A user-level config takes the workspace's place; this one names no model, and init does not write into it.
  mkdirSync(path.dirname(b.userConfigPath), { recursive: true });
  writeFileSync(b.userConfigPath, 'allow: [biometrics]\n');
  assert.match(await run(), /Name a model: set models\.default in .*config\.yaml, or APOLLO_MODEL=/);
  writeFileSync(b.userConfigPath, 'default: anthropic/claude-sonnet-5-5\n');
  assert.doesNotMatch(await run(), /Name a model/);
  // A file that is the models config itself takes `default:`: a `models:` section would hide its settings.
  writeFileSync(b.userConfigPath, 'roles:\n  grounder:\n    model: openai/gpt-5\n');
  assert.match(await run(), /Name a model: set default in .*config\.yaml/);
  assert.match(await run({}, ['--model', 'openai/gpt-5']), /set default: openai\/gpt-5 in it yourself/);
  writeFileSync(b.userConfigPath, 'default: anthropic/claude-sonnet-5-5\n');
  assert.match(await run({}, ['--model', 'openai/gpt-5']), /it already names a model \(anthropic\/claude-sonnet-5-5\); edit it to use openai\/gpt-5/);
});

test('init --model writes the user config when there is none, and keeps one that exists', async (t) => {
  const b = box(t);
  assert.equal(await main(['init', '--android', 'com.acme.shop', '--model', 'anthropic/claude-sonnet-5-5'], b.deps()), 0, b.stderr.text);
  assert.match(b.stdout.text, /models\.default: anthropic\/claude-sonnet-5-5/);
  assert.doesNotMatch(b.stdout.text, /Name a model/);
  const workspace = await findWorkspace(b.proj, { home: b.home });
  const { config } = await loadModelsConfig({ userConfigPath: b.userConfigPath, workspace, env: {}, cwd: b.proj, home: b.home });
  assert.equal(config.default, 'anthropic/claude-sonnet-5-5');

  writeFileSync(b.userConfigPath, 'allow: [biometrics]\n');
  const out = new Capture();
  assert.equal(await main(['init', '--model', 'openai/gpt-5'], b.deps({ stdout: out })), 0);
  assert.equal(readFileSync(b.userConfigPath, 'utf8'), 'allow: [biometrics]\n');
  assert.match(out.text, /set models\.default: openai\/gpt-5 in it yourself/);
});

test('init follows the paths: of an apollo.config.yaml already here', async (t) => {
  const b = box(t);
  writeFileSync(path.join(b.proj, 'apollo.config.yaml'), 'paths:\n  tests: e2e\n  env: e2e/env\n');
  assert.equal(await main(['init', '--android', 'com.acme.shop'], b.deps()), 0, b.stderr.text);
  assert.ok(existsSync(path.join(b.proj, 'e2e', 'env', 'dev.yaml')));
  assert.ok(existsSync(path.join(b.proj, 'e2e', 'smoke', 'app-opens.yaml')));
  assert.ok(!existsSync(path.join(b.proj, '.apollo', 'tests')));
});

test('init refuses bad flags, a directory inside another workspace and the home directory', async (t) => {
  const b = box(t);
  const write = (): boolean => existsSync(path.join(b.proj, '.apollo'));
  assert.equal(await main(['init', '--android', 'not an id'], b.deps()), 2);
  assert.match(b.stderr.text, /--android must be an app id/);
  assert.equal(await main(['init', '--model', 'sonnet'], b.deps()), 2);
  assert.match(b.stderr.text, /--model must be provider\/model/);
  assert.equal(await main(['init', 'extra'], b.deps()), 2);
  assert.equal(write(), false);

  mkdirSync(path.join(b.proj, '.apollo'));
  const sub = path.join(b.proj, 'app');
  mkdirSync(sub);
  assert.equal(await main(['init'], b.deps({ cwd: sub })), 2);
  assert.match(b.stderr.text, /is inside the workspace at/);
  assert.ok(!existsSync(path.join(sub, '.apollo')));

  assert.equal(await main(['init'], b.deps({ cwd: b.home })), 2);
  assert.match(b.stderr.text, /not your home directory/);
  assert.ok(!existsSync(path.join(b.home, '.apollo')));
});

function report(status: 'ok' | 'fail'): DoctorReport {
  const checks = [
    { id: 'node', title: 'Node.js', platform: null, status: 'ok' as const, summary: 'Node 22.12.0', fix: null },
    status === 'fail'
      ? { id: 'adb', title: 'adb', platform: 'android' as const, status: 'fail' as const, summary: 'adb is not on PATH', fix: 'Install the platform-tools.' }
      : { id: 'scrcpy', title: 'scrcpy', platform: 'android' as const, status: 'warn' as const, summary: 'not installed', fix: 'brew install scrcpy' },
  ];
  const counts = { ok: 1, warn: status === 'ok' ? 1 : 0, fail: status === 'fail' ? 1 : 0, skip: 0 };
  return { schemaVersion: 1, checks, ok: status === 'ok', counts };
}

test('doctor prints each check with its fix and exits 1 when one fails', async (t) => {
  const b = box(t);
  const seen: DoctorOptions[] = [];
  const runDoctor = async (o: DoctorOptions): Promise<DoctorReport> => {
    seen.push(o);
    return report('fail');
  };
  assert.equal(await main(['doctor', '--platform', 'android'], b.deps({ runDoctor })), 1);
  assert.equal(seen[0]?.platform, 'android');
  assert.equal(seen[0]?.cwd, b.proj);
  assert.equal(seen[0]?.userConfigPath, b.userConfigPath);
  assert.match(b.stdout.text, /\[FAIL\] adb \(android\): adb is not on PATH\n {7}fix: Install the platform-tools\./);
  assert.match(b.stdout.text, /\[ok {2}\] Node\.js: Node 22\.12\.0\n\[/);
  assert.match(b.stdout.text, /1 fail.*Fix the FAIL lines/);
});

test('doctor exits 0 with warnings, prints JSON with --json, and refuses a bad platform', async (t) => {
  const b = box(t);
  const runDoctor = async (): Promise<DoctorReport> => report('ok');
  assert.equal(await main(['doctor'], b.deps({ runDoctor })), 0);
  assert.match(b.stdout.text, /\[warn\] scrcpy \(android\): not installed\n {7}fix: brew install scrcpy/);
  assert.match(b.stdout.text, /Ready to run tests; the warnings/);

  const json = new Capture();
  assert.equal(await main(['doctor', '--json'], b.deps({ runDoctor, stdout: json })), 0);
  assert.deepEqual(JSON.parse(json.text), report('ok'));
  // The report's version is its first key, so a script can check it before reading the rest.
  assert.deepEqual(Object.keys(JSON.parse(json.text) as object)[0], 'schemaVersion');
  assert.match(json.text, /^\{\n {2}"schemaVersion": 1,\n/);

  assert.equal(await main(['doctor', '--platform', 'windows'], b.deps({ runDoctor })), 2);
  assert.match(b.stderr.text, /--platform must be android or ios/);
});

test('init in a symlink to the home directory is refused', async (t) => {
  const b = box(t);
  const link = path.join(b.root, 'home-link');
  symlinkSync(b.home, link);
  assert.equal(await main(['init'], b.deps({ cwd: link })), 2);
  assert.match(b.stderr.text, /not your home directory/);
  assert.ok(!existsSync(path.join(b.home, '.apollo')));
});

test('init does not write through a symlinked folder that leads out of the workspace', async (t) => {
  const b = box(t);
  const outside = path.join(b.root, 'outside');
  mkdirSync(outside);
  mkdirSync(path.join(b.proj, '.apollo'));
  symlinkSync(outside, path.join(b.proj, '.apollo', 'env'));
  assert.equal(await main(['init', '--android', 'com.acme.shop'], b.deps()), 1);
  assert.match(b.stderr.text, /outside the workspace/);
  assert.ok(!existsSync(path.join(outside, 'dev.yaml')));
});

test('init where .apollo/ exists already fills in what is missing; -h prints usage', async (t) => {
  const b = box(t);
  mkdirSync(path.join(b.proj, '.apollo', 'tests'), { recursive: true });
  assert.equal(await main(['init', '--ios', 'com.acme.shop'], b.deps()), 0, b.stderr.text);
  assert.ok(existsSync(path.join(b.proj, '.apollo', 'env', 'dev.yaml')));
  assert.ok(existsSync(path.join(b.proj, '.apollo', 'tests', 'smoke', 'app-opens.yaml')));
  assert.match(b.stdout.text, /\.gitignore/);
  const out = new Capture();
  assert.equal(await main(['init', '-h'], b.deps({ stdout: out })), 0);
  assert.match(out.text, /^Usage: apollo-run init/);
  assert.equal(await main(['doctor', '-h'], b.deps({ stdout: out })), 0);
  assert.match(out.text, /Usage: apollo-run doctor/);
});

test('init --model rejects a model id that ends in : or /', async (t) => {
  const b = box(t);
  assert.equal(await main(['init', '--model', 'anthropic/foo:'], b.deps()), 2);
  assert.equal(await main(['init', '--model', 'anthropic/'], b.deps()), 2);
  assert.ok(!existsSync(b.userConfigPath));
});

test('doctor reports checks that could not run and exits 2', async (t) => {
  const b = box(t);
  const runDoctor = async (): Promise<DoctorReport> => {
    throw new Error('boom');
  };
  assert.equal(await main(['doctor'], b.deps({ runDoctor })), 2);
  assert.match(b.stderr.text, /the checks could not run: boom/);
});
