// runFromOptions and the files a run leaves (openspec/specs/ci-reporting, "No files on a
// configuration error"): a run whose configuration fails writes nothing, creates no artifacts dir
// and deletes nothing; a run that got past configuration writes its reports whatever its outcome.
// A temp workspace, a fake device pool and a scripted fake planner (@apollo-run/agent/testing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import { DeviceResetError, type DeviceInfo, type DevicePool } from '@apollo-run/devices';
import { dryRunFromOptions, type DryRunResult } from './dry-run.js';
import type { ErrorCode } from './error-codes.js';
import { runResultJson } from './run-result.js';
import { readLastFailed, type LastFailed } from './last-failed.js';
import { runFromOptions, type RunFromOptions, type RunFromOptionsDeps, type RunFromOptionsResult } from './run-from-options.js';
import type { RunSummaryJson } from './reports.js';
import { resultProblem } from './run-result.js';

const FAKE_MITMDUMP = path.join(path.dirname(fileURLToPath(import.meta.resolve('@apollo-run/network'))), 'test-support', 'fake-mitmdump.js');

function counterApp(): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'main',
    screens: {
      main: {
        render: () => [
          { key: 'next', className: 'android.widget.Button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 } },
        ],
      },
    },
  };
}
const NEXT = new FakeApp(counterApp()).find('next').index;
const base = { plan: '[→ step]', think: 'thinking' };
const tap = (): FakeStep => reply({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } });
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });

class Capture {
  text = '';
  write(s: string): void { this.text += s; }
}

interface World {
  /** The workspace root; `artifacts/` is the default artifacts dir in it. */
  root: string;
  home: string;
  userConfigPath: string;
  stdout: Capture;
  stderr: Capture;
  /** How many devices the run asked the pool for. */
  acquired(): number;
  deps: RunFromOptionsDeps;
  run(opts?: Partial<RunFromOptions>, deps?: Partial<RunFromOptionsDeps>): Promise<RunFromOptionsResult>;
  /** The dry run of the same command (`--dry-run`). */
  dry(opts?: Partial<RunFromOptions>, deps?: Partial<RunFromOptionsDeps>): Promise<DryRunResult>;
}

const TEST_YAML = (name: string, extra = ''): string => `name: ${name}\n${extra}steps:\n  - Tap Next\n`;

/** A temp workspace with two tests (`a`, and `ios-only` for iOS alone), a home outside it and fake deps. */
async function world(t: { after(fn: () => Promise<void>): void }, files: Record<string, string> = {}, listed: DeviceInfo[] = []): Promise<World> {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-run-from-options-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  const tmpRoot = path.join(dir, 'tmp');
  const userConfigPath = path.join(home, '.config', 'apollo', 'config.yaml');
  const all: Record<string, string> = {
    '.apollo/tests/a.yaml': TEST_YAML('a'),
    '.apollo/tests/ios-only.yaml': TEST_YAML('ios only', 'platforms: [ios]\n'),
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  await mkdir(path.dirname(userConfigPath), { recursive: true });
  await mkdir(tmpRoot, { recursive: true });
  const stdout = new Capture();
  const stderr = new Capture();
  let acquired = 0;
  const pool: DevicePool = {
    list: async () => listed,
    acquire: async () => { acquired++; return new FakeApp(counterApp()); },
    release: async () => {},
  };
  const deps: RunFromOptionsDeps = {
    cwd: root,
    env: {},
    home,
    userConfigPath,
    stdout,
    stderr,
    pool: () => pool,
    llm: (_config, meter) => fakeLlm({ planner: [tap(), done()] }, { meter }).llm,
    testOptions: { graceMs: 50 },
    // A mitmdump that is not installed, and a temp root outside the dirs the tests compare.
    networkCapture: { command: path.join(dir, 'no-such-mitmdump'), commandArgs: [], env: {}, tmpRoot, exitTarget: new EventEmitter() as never },
  };
  const options = (opts: Partial<RunFromOptions>): RunFromOptions => ({ paths: ['a.yaml'], profile: 'flash', strict: false, artifacts: 'artifacts', cache: 'replay', install: true, ...opts });
  const run = (opts: Partial<RunFromOptions> = {}, extra: Partial<RunFromOptionsDeps> = {}): Promise<RunFromOptionsResult> =>
    runFromOptions(options(opts), { ...deps, ...extra });
  const dry = (opts: Partial<RunFromOptions> = {}, extra: Partial<RunFromOptionsDeps> = {}): Promise<DryRunResult> =>
    dryRunFromOptions(options(opts), { ...deps, ...extra });
  return { root, home, userConfigPath, stdout, stderr, acquired: () => acquired, deps, run, dry };
}

/** Every entry under `dir`, with its type, mode, size, modification time (ns) and content: what "untouched" means. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (at: string): Promise<void> => {
    const st = await lstat(at, { bigint: true });
    const rel = path.relative(dir, at) || '.';
    const meta = `mode=${(st.mode & 0o7777n).toString(8)} mtime=${st.mtimeNs}`;
    if (st.isDirectory()) {
      out[rel] = `dir ${meta}`;
      for (const name of (await readdir(at)).sort()) await walk(path.join(at, name));
    } else if (st.isSymbolicLink()) {
      out[rel] = `link ${meta} -> ${await readlink(at)}`;
    } else {
      out[rel] = `file ${meta} size=${st.size} ${(await readFile(at)).toString('base64')}`;
    }
  };
  await walk(dir);
  return out;
}

/** An earlier run's artifacts dir: its three reports, a test's events and a captured HAR, and a retry's. */
async function earlierRun(artifacts: string): Promise<void> {
  const files: Record<string, string> = {
    'junit.xml': '<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="proj" tests="1" failures="1"></testsuites>\n',
    'summary.md': '## proj\n\n**1 tests**: 0 passed, 1 failed\n',
    'summary.json': `${JSON.stringify({ schemaVersion: 2, outcome: 'failed', exitCode: 1, suiteName: 'proj', tests: [{ id: 'a', status: 'failed' }] }, null, 2)}\n`,
    'tests/a/events.jsonl': '{"type":"step-start","index":0}\n',
    'tests/a/network.har': '{"log":{"entries":[]}}\n',
    'tests/a/screenshot-0.png': '\u0089PNG earlier',
    'attempts/2/a/events.jsonl': '{"type":"step-start","index":0}\n',
    'attempts/2/a/network.har': '{"log":{"entries":[]}}\n',
  };
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(artifacts, rel)), { recursive: true });
    await writeFile(path.join(artifacts, rel), text);
  }
}

/** What `--last-failed` read from a previous summary: these tests failed. */
function previous(tests: { id: string; file?: string | null; status?: string; type?: string | null }[], over: Partial<LastFailed> = {}): LastFailed {
  return {
    from: 'artifacts/summary.json',
    total: tests.length + 2,
    unfinished: false,
    tests: tests.map((x) => ({ id: x.id, file: x.file ?? null, status: x.status ?? 'failed', type: x.type ?? 'step' })),
    ...over,
  };
}

interface ConfigCase {
  name: string;
  /** Extra workspace files. */
  files?: Record<string, string>;
  /** The user-level config's text. */
  userConfig?: string;
  opts?: Partial<RunFromOptions>;
  /** Run from a directory with no workspace. */
  noWorkspace?: boolean;
  kind: 'spec' | 'config';
  /** The problem's code (error-codes.ts). */
  code: ErrorCode;
  problem: RegExp;
}

/** One case per thing runFromOptions checks before its first test asks for a device. */
const CONFIG_CASES: ConfigCase[] = [
  { name: 'no workspace', noWorkspace: true, kind: 'spec', code: 'workspace_not_found', problem: /./ },
  { name: 'a test path that does not exist', opts: { paths: ['nope.yaml'] }, kind: 'spec', code: 'test_not_found', problem: /nope\.yaml/ },
  { name: 'a test file that does not compile', files: { '.apollo/tests/bad.yaml': 'name: bad\n' }, opts: { paths: [] }, kind: 'spec', code: 'test_invalid', problem: /bad\.yaml/ },
  { name: 'an env that does not exist', opts: { env: 'nope' }, kind: 'spec', code: 'env_not_found', problem: /nope/ },
  { name: 'a suite that does not exist', opts: { paths: [], suite: 'nope' }, kind: 'spec', code: 'suite_invalid', problem: /nope/ },
  { name: 'a models file that does not exist', opts: { models: 'no-models.yaml' }, kind: 'config', code: 'models_config_invalid', problem: /no-models\.yaml/ },
  { name: 'no test matches the tags', opts: { tags: ['nope'] }, kind: 'spec', code: 'no_test_matched', problem: /no test matches --tag nope/ },
  { name: 'every test skipped for the run\'s platform', opts: { paths: ['ios-only.yaml'], platform: 'android' }, kind: 'spec', code: 'no_test_matched', problem: /no test ran: every selected test was skipped/ },
  { name: 'an invalid limits: section', userConfig: 'limits:\n  max_cost_usd: -1\n', kind: 'config', code: 'user_config_invalid', problem: /max_cost_usd/ },
  { name: 'an unknown allow: name', userConfig: 'allow: [no-such-opt-in]\n', kind: 'config', code: 'user_config_invalid', problem: /no-such-opt-in/ },
  // Beside models: the models loader never looks at the other keys, so a typo there would set no limit.
  { name: 'a misspelled section beside models:', userConfig: 'models:\n  default: anthropic/claude-sonnet-5-5\nlimit:\n  max_run_cost_usd: 1\n', kind: 'config', code: 'user_config_invalid', problem: /unknown section limit: apollo reads models, allow, limits/ },
  // --models skips the loader that would refuse an unknown key of a user config without models:.
  { name: 'a misspelled limits: section in a run given --models', files: { 'models.yaml': 'default: anthropic/claude-sonnet-5-5\n' }, userConfig: 'limts:\n  max_run_cost_usd: 1\n', opts: { models: 'models.yaml' }, kind: 'config', code: 'user_config_invalid', problem: /unknown section limts: apollo reads models, allow, limits/ },
  { name: '--capture-network on iOS', opts: { captureNetwork: true, platform: 'ios', paths: ['ios-only.yaml'] }, kind: 'config', code: 'network_capture_unavailable', problem: /--capture-network works on Android devices only/ },
  { name: '--capture-network without mitmdump', opts: { captureNetwork: true }, kind: 'config', code: 'network_capture_unavailable', problem: /network capture needs mitmdump/ },
  { name: 'shards that are not a positive integer', opts: { shards: 0 }, kind: 'config', code: 'settings_invalid', problem: /shards must be a positive integer/ },
  { name: 'a run cost limit that is not a number', opts: { maxRunCostUsd: Number.NaN }, kind: 'config', code: 'settings_invalid', problem: /./ },
  {
    name: '--last-failed when every test that did not pass is gone',
    opts: { paths: [], lastFailed: previous([{ id: 'deleted', file: '.apollo/tests/deleted.yaml' }, { id: 'a[3]', file: '.apollo/tests/a.yaml' }]) },
    kind: 'spec',
    code: 'no_test_matched',
    problem: /^problem \(spec\): --last-failed: none of the 2 tests that did not pass in the previous run \(artifacts\/summary\.json\) is left to run: 2 no longer exist$/m,
  },
  {
    name: '--last-failed when the selection leaves out every test that did not pass',
    opts: { paths: ['a.yaml'], lastFailed: previous([{ id: 'ios-only', file: '.apollo/tests/ios-only.yaml' }]) },
    kind: 'spec',
    code: 'no_test_matched',
    problem: /--last-failed: none of the 1 tests that did not pass in the previous run \(artifacts\/summary\.json\) is left to run: 1 left out by the selection \(paths, --suite, --tag, --exclude-tag\)/,
  },
];

for (const c of CONFIG_CASES) {
  test(`a configuration error writes nothing: ${c.name}`, async (t) => {
    for (const earlier of [false, true]) {
      const w = await world(t, c.files);
      if (c.userConfig !== undefined) await writeFile(w.userConfigPath, c.userConfig);
      const cwd = c.noWorkspace ? path.join(path.dirname(w.root), 'elsewhere') : w.root;
      if (c.noWorkspace) await mkdir(cwd);
      const artifacts = path.join(cwd, 'artifacts');
      if (earlier) await earlierRun(artifacts);
      const before = { cwd: await snapshot(cwd), root: await snapshot(w.root), home: await snapshot(w.home) };

      const result = await w.run(c.opts, { cwd });

      const what = `${c.name}${earlier ? ', with an earlier run\'s artifacts' : ''}`;
      assert.equal(result.exitCode, 2, `${what}: ${w.stderr.text}`);
      assert.equal(result.configFailed, true, what);
      assert.equal(result.reports, undefined, what);
      assert.equal(w.acquired(), 0, `${what}: no device is asked for`);
      // Nothing was created, replaced or deleted: not in the artifacts dir, the workspace or the home.
      assert.deepEqual({ cwd: await snapshot(cwd), root: await snapshot(w.root), home: await snapshot(w.home) }, before, what);
      assert.equal(existsSync(artifacts), earlier, `${what}: the artifacts dir is ${earlier ? 'still there' : 'not created'}`);
      assert.equal(result.artifactsDir, artifacts);
      // The problem goes to stderr, the outcome and the problems are in the result.
      assert.match(w.stderr.text, new RegExp(`^problem \\(${c.kind}\\): .*`, 'm'), what);
      assert.match(w.stderr.text, c.problem, what);
      assert.deepEqual(result.problems.filter((p) => !p.warning).map((p) => p.kind), [c.kind], what);
      assert.equal(result.summary.outcome, 'config_error');
      assert.equal(result.summary.exitCode, 2);
      assert.match(w.stdout.text, /^reports: none \(the run did not start, so nothing was written\)\nexit code 2\n/m, what);
      assert.doesNotMatch(w.stdout.text, /junit\.xml|summary\.(md|json)/, what);
      // Each problem has its code (error-codes.ts): what a program reads from `apollo-run run --json`.
      assert.deepEqual(result.problems.filter((p) => !p.warning).map((p) => p.code), [c.code], what);

      // A dry run of the same command goes through the same code up to the first device request:
      // it reports the same problems, with the same codes and messages, and ends with the same
      // exit code. And like the run, it writes nothing and asks for no device.
      const dry = await w.dry(c.opts, { cwd });
      assert.deepEqual(dry.plan.problems, result.problems.map((p) => resultProblem(p, result.scrub)), `${what}: the dry run's problems are the run's`);
      assert.equal(dry.exitCode, result.exitCode, what);
      assert.deepEqual([dry.plan.exitCode, dry.plan.ready, dry.plan.tests], [2, false, []], what);
      assert.equal(w.acquired(), 0, `${what}: the dry run asks for no device`);
      assert.deepEqual({ cwd: await snapshot(cwd), root: await snapshot(w.root), home: await snapshot(w.home) }, before, `${what}: the dry run writes nothing`);
    }
  });
}

test('a run that passes writes its reports', async (t) => {
  const w = await world(t);
  const result = await w.run();
  assert.equal(result.exitCode, 0, w.stderr.text);
  assert.equal(result.configFailed, false);
  assert.equal(w.acquired(), 1);
  const artifacts = path.join(w.root, 'artifacts');
  assert.deepEqual(result.reports, { junit: path.join(artifacts, 'junit.xml'), summary: path.join(artifacts, 'summary.md'), json: path.join(artifacts, 'summary.json') });
  for (const f of ['junit.xml', 'summary.md', 'summary.json', 'tests/a/events.jsonl']) assert.ok(existsSync(path.join(artifacts, f)), f);
  assert.deepEqual(JSON.parse(await readFile(result.reports!.json, 'utf8')), result.summary, 'the summary in the result is the one on disk');
  assert.match(w.stdout.text, /^reports:\n {2}.*junit\.xml\n/m);
  assert.doesNotMatch(w.stdout.text, /reports: none/);
});

test('--capture-network warns when adb\'s server is on another computer: the device\'s own localhost is out of reach', async (t) => {
  const w = await world(t);
  const app = Object.assign(new FakeApp(counterApp()), { attachProxy: async () => {}, detachProxy: async () => {}, remoteAdbServer: true });
  const extra: Partial<RunFromOptionsDeps> = {
    networkCapture: { ...w.deps.networkCapture, command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: process.env },
    pool: () => ({ list: async () => [], acquire: async () => app, release: async () => {} }),
  };
  const result = await w.run({ captureNetwork: true }, extra);
  assert.equal(result.exitCode, 0, w.stderr.text);
  assert.equal(w.stderr.text.match(/^warning: --capture-network: adb's server is on another computer, .*localhost/gm)?.length, 1, w.stderr.text);
});

test('--capture-network warns once, at the start of the run, that HTTPS is not recorded on Android', async (t) => {
  const w = await world(t);
  const app = Object.assign(new FakeApp(counterApp()), { attachProxy: async () => {}, detachProxy: async () => {} });
  const extra: Partial<RunFromOptionsDeps> = {
    networkCapture: { ...w.deps.networkCapture, command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: process.env },
    pool: () => ({ list: async () => [], acquire: async () => app, release: async () => {} }),
  };
  const result = await w.run({ captureNetwork: true }, extra);
  assert.equal(result.exitCode, 0, w.stderr.text);
  assert.equal(w.stderr.text.match(/^warning: --capture-network does not record HTTPS on Android/gm)?.length, 1, w.stderr.text);
  // The fake app sends nothing, as an app that ignores the system proxy.
  assert.match(w.stderr.text, /^warning: --capture-network recorded no finished request for a: .*not answered when its test ended.*ignores the system proxy/m);
  w.stderr.text = '';
  await w.run({}, extra);
  assert.doesNotMatch(w.stderr.text, /HTTPS|proxy/);

  // Cancelled before the app did anything: its empty capture says nothing about the app.
  const cancel = new AbortController();
  const cut = new FakeApp(counterApp());
  const observe = cut.observe.bind(cut);
  Object.assign(cut, { attachProxy: async () => {}, detachProxy: async () => {}, observe: (signal?: AbortSignal) => { cancel.abort(new Error('cancelled by signal')); return observe(signal); } });
  w.stderr.text = '';
  const cancelled = await w.run({ captureNetwork: true }, { ...extra, signal: cancel.signal, pool: () => ({ list: async () => [], acquire: async () => cut, release: async () => {} }) });
  assert.equal(cancelled.cancelled, true, w.stderr.text);
  assert.equal(cancelled.results[0]?.network?.total, 0, 'the capture ran and recorded nothing');
  assert.doesNotMatch(w.stderr.text, /recorded no finished request/);
});

test('--capture-network without --platform warns before the run when a test can get an iOS device', async (t) => {
  const android: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '15', state: 'ready' };
  const simulator: DeviceInfo = { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone', osVersion: '18', state: 'ready' };
  const warned = async (listed: DeviceInfo[], opts: Partial<RunFromOptions>): Promise<string> => {
    const w = await world(t, {}, listed);
    await w.dry({ captureNetwork: true, paths: [], ...opts }, { networkCapture: { ...w.deps.networkCapture, command: process.execPath, commandArgs: [FAKE_MITMDUMP], env: process.env } });
    return w.stderr.text;
  };
  assert.match(await warned([android, simulator], {}), /^warning: --capture-network records Android devices only.* 2 selected tests need or may get an iOS device \(a, ios-only\); --platform android leaves iOS out$/m);
  assert.doesNotMatch(await warned([android, simulator], { platform: 'android' }), /iOS device/);
  // No iOS device: the test for iOS alone is skipped and the other lands on Android.
  assert.doesNotMatch(await warned([android], {}), /iOS device \(/);
});

test('a run that replaces an earlier run\'s reports still does: only a configuration error leaves them', async (t) => {
  const w = await world(t);
  const artifacts = path.join(w.root, 'artifacts');
  await earlierRun(artifacts);
  const result = await w.run();
  assert.equal(result.exitCode, 0, w.stderr.text);
  const onDisk = JSON.parse(await readFile(path.join(artifacts, 'summary.json'), 'utf8')) as RunSummaryJson;
  assert.equal(onDisk.outcome, 'passed');
  assert.match(await readFile(path.join(artifacts, 'junit.xml'), 'utf8'), /tests="1" failures="0"/);
});

test('no usable device is not a configuration error: the reports are written, exit 3', async (t) => {
  // The pool lists an Android emulator only; the one selected test runs on iOS alone.
  const android: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '15', state: 'ready' };
  const w = await world(t, {}, [android]);
  const result = await w.run({ paths: ['ios-only.yaml'] });
  assert.equal(result.exitCode, 3, w.stderr.text);
  assert.equal(result.configFailed, false);
  assert.deepEqual(result.problems.map((p) => p.kind), ['no-device']);
  assert.equal(w.acquired(), 0, 'nothing is leased for a skipped test');
  const onDisk = JSON.parse(await readFile(result.reports!.json, 'utf8')) as RunSummaryJson;
  assert.equal(onDisk.outcome, 'infra_error');
  assert.deepEqual(onDisk.tests.map((x) => [x.id, x.status, x.type]), [['ios-only', 'skipped', 'platform']]);
  assert.match(await readFile(result.reports!.junit, 'utf8'), /<skipped message="test runs on ios only; no ios device connected/);
});

test('a cancel before the first test is not a configuration error: the reports list the tests as not started, exit 4', async (t) => {
  const w = await world(t);
  const cancel = new AbortController();
  cancel.abort(new Error('cancelled by signal'));
  const result = await w.run({}, { signal: cancel.signal });
  assert.equal(result.exitCode, 4, w.stderr.text);
  assert.equal(result.cancelled, true);
  assert.equal(result.configFailed, false);
  assert.equal(w.acquired(), 0);
  const onDisk = JSON.parse(await readFile(result.reports!.json, 'utf8')) as RunSummaryJson;
  assert.equal(onDisk.outcome, 'stopped');
  assert.deepEqual(onDisk.tests.map((x) => [x.id, x.status, x.type]), [['a', 'skipped', 'cancelled']]);
});

test('a cancelled run with a configuration error is a configuration error: nothing is written', async (t) => {
  const w = await world(t);
  const cancel = new AbortController();
  cancel.abort(new Error('cancelled by signal'));
  const result = await w.run({ paths: ['nope.yaml'] }, { signal: cancel.signal });
  assert.equal(result.exitCode, 2);
  assert.equal(result.configFailed, true);
  assert.ok(!existsSync(path.join(w.root, 'artifacts')));
});

// ---- Progress, --quiet, --last-failed and --debug (openspec/specs/ci-reporting and cli-setup) ----

const failed = (): FakeStep => reply({ ...base, decision: { status: 'failed', reason: 'error banner shown' } });

/** A ProgressOutput and a DebugLog that record what they get. */
function watch(): { progress: { line(text: string): void }; lines: string[]; debug: (message: string) => void; debugLines: string[] } {
  const lines: string[] = [];
  const debugLines: string[] = [];
  return { lines, debugLines, progress: { line: (text) => { lines.push(text); } }, debug: (message) => { debugLines.push(message); } };
}

test('progress: one line when the run starts, when a test starts and when it finishes; none unless asked for', async (t) => {
  const w = await world(t, { '.apollo/tests/b.yaml': TEST_YAML('b') });
  const seen = watch();
  const result = await w.run({ paths: ['a.yaml', 'b.yaml'] }, {
    progress: seen.progress,
    llm: (_config, meter, test) => fakeLlm({ planner: test.id === 'b' ? [failed()] : [tap(), done()] }, { meter }).llm,
  });
  assert.equal(result.exitCode, 1, w.stderr.text);
  assert.equal(seen.lines.length, 5, seen.lines.join('\n'));
  assert.deepEqual(seen.lines.slice(0, 2), ['running 2 tests', '[1/2] a: started on fake-1 (android)']);
  assert.match(seen.lines[2]!, /^\[1\/2\] a: passed in \d+(ms|s), \$0\.00 on fake-1 \(android\)$/);
  assert.equal(seen.lines[3], '[2/2] b: started on fake-1 (android)');
  assert.match(seen.lines[4]!, /^\[2\/2\] b: failed \(step\) in \d+(ms|s), \$0\.00 on fake-1 \(android\): .*error banner shown/);
  // The lines went to the progress output only: stdout and stderr are what they were.
  assert.doesNotMatch(w.stdout.text + w.stderr.text, /^\[\d+\/\d+\] |^running \d+ tests?/m);

  // Without a progress output (the MCP server's runs pass none) no line is produced anywhere.
  const plain = await world(t);
  const quietResult = await plain.run();
  assert.equal(quietResult.exitCode, 0);
  assert.doesNotMatch(plain.stdout.text + plain.stderr.text, /^\[\d+\/\d+\] |^running \d+ tests?|started on/m);
});

test('progress: a test that gets no device and a test the run does not start each have one line', async (t) => {
  const w = await world(t, { '.apollo/tests/b.yaml': TEST_YAML('b'), '.apollo/tests/c.yaml': TEST_YAML('c') });
  const seen = watch();
  const cancel = new AbortController();
  let asked = 0;
  const result = await w.run({ paths: ['a.yaml', 'b.yaml', 'c.yaml'] }, {
    progress: seen.progress,
    signal: cancel.signal,
    pool: () => ({
      list: async () => [],
      acquire: async () => {
        asked++;
        if (asked === 1) throw new Error('no device matched: none connected');
        return new FakeApp(counterApp());
      },
      release: async () => {},
    }),
    // b cancels the run as it ends, so c never starts.
    observer: { onResult: (test) => { if (test.id === 'b') cancel.abort(new Error('cancelled by signal')); } },
  });
  assert.equal(result.cancelled, true, w.stderr.text);
  assert.equal(seen.lines[0], 'running 3 tests');
  assert.match(seen.lines[1]!, /^\[1\/3\] a: error \(infra\): not run: no device: .*none connected/);
  assert.equal(seen.lines[2], '[2/3] b: started on fake-1 (android)');
  assert.match(seen.lines[3]!, /^\[2\/3\] b: passed in /);
  assert.equal(seen.lines[4], '[3/3] c: skipped (cancelled): not started: the run was cancelled');
  assert.equal(seen.lines.length, 5, seen.lines.join('\n'));
});

test('progress and debug lines are scrubbed with the run\'s secrets', async (t) => {
  const w = await world(t, {
    '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n',
    // The secret's value is in a test id, in the model's reasoning and in what the test types.
    '.apollo/tests/hunter2-secret.yaml': 'name: S\nsteps:\n  - Tap Next\n  - Type ${secrets.password} into the field\n',
  });
  const seen = watch();
  const result = await w.run({ paths: ['hunter2-secret.yaml'] }, {
    env: { APP_PASSWORD: 'hunter2-secret' },
    progress: seen.progress,
    debug: seen.debug,
    llm: (_config, meter) => fakeLlm({
      planner: [
        reply({ plan: 'PROMPT-LIKE PLAN: type hunter2-secret', think: 'the password is hunter2-secret', decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } }),
        reply({ plan: 'p', think: 'REASONING-TEXT', decision: { status: 'done', reason: 'done' } }),
        reply({ plan: 'p', think: 't', decision: { status: 'failed', reason: 'cannot type hunter2-secret: there is no field' } }),
      ],
    }, { meter }).llm,
  });
  assert.equal(result.exitCode, 1, w.stderr.text);
  // (stdout is left out: its budget block names a test by its id as it is, which this change does not touch.)
  const everything = [...seen.lines, ...seen.debugLines, ...w.stderr.text.split('\n')];
  assert.deepEqual(everything.filter((line) => line.includes('hunter2-secret')), [], 'the secret value is in no progress line, debug line or warning');
  assert.ok(seen.debugLines.some((l) => l.startsWith('run: options {"paths":["${secrets.password}.yaml"]')), 'the lines written before the env was loaded are scrubbed too');
  // The placeholder stands where the value was: in the id, and in the failure's message.
  assert.equal(seen.lines[1], '[1/1] ${secrets.password}: started on fake-1 (android)');
  assert.match(seen.lines[2]!, /^\[1\/1\] \$\{secrets\.password\}: failed \(step\) .*cannot type \$\{secrets\.password\}: there is no field/);
  assert.ok(seen.debugLines.some((l) => /^test \$\{secrets\.password\}: step 2 \(steps\) action: "Type \$\{secrets\.password\} into the field"$/.test(l)), seen.debugLines.join('\n'));
  // Never a prompt, the model's plan or its reasoning.
  assert.doesNotMatch(seen.debugLines.join('\n'), /PROMPT-LIKE PLAN|REASONING-TEXT|the password is/);
});

test('summary.json while the run goes is the caller\'s choice: not written unless asked for', async (t) => {
  // What the MCP server gets: its readers of a run's own dir take summary.json to mean the run is over.
  const plain = await world(t, { '.apollo/env/dev.yaml': `app:\n  android: ${SHOP_APP}\n` });
  const quiet = watch();
  assert.equal((await plain.run({}, { debug: quiet.debug })).exitCode, 0, plain.stderr.text);
  assert.doesNotMatch(quiet.debugLines.join('\n'), /state running/);
  assert.match(quiet.debugLines.join('\n'), /^reports: wrote .*junit\.xml, .*summary\.md and .*summary\.json \(state done, exit code 0\)$/m);
  // What `apollo-run run` asks for.
  const live = await world(t, { '.apollo/env/dev.yaml': `app:\n  android: ${SHOP_APP}\n` });
  const seen = watch();
  assert.equal((await live.run({}, { debug: seen.debug, liveSummary: true, liveSummaryIntervalMs: 0 })).exitCode, 0, live.stderr.text);
  const lines = seen.debugLines.filter((l) => l.startsWith('reports: '));
  assert.match(lines[0]!, /^reports: the run is past configuration: removed the previous junit\.xml and summary\.md, wrote .*summary\.json \(state running\)$/);
  assert.match(lines[1]!, /^reports: wrote .*summary\.json \(state running, 1 of 1 tests finished\)$/);
  assert.match(lines.at(-1)!, /\(state done, exit code 0\)$/);
});

test('debug: what was loaded and from where, the model of each role, leases, steps, model calls and report writes', async (t) => {
  const w = await world(t, { '.apollo/env/dev.yaml': `app:\n  android: ${SHOP_APP}\n` });
  await writeFile(w.userConfigPath, 'models:\n  default: anthropic/claude-sonnet-5-5\nlimits:\n  max_cost_usd: 2\nallow: [deep-links]\n');
  const seen = watch();
  const result = await w.run({}, { debug: seen.debug, liveSummary: true });
  assert.equal(result.exitCode, 0, w.stderr.text);
  const text = seen.debugLines.join('\n');
  const artifacts = path.join(w.root, 'artifacts');
  const expected: RegExp[] = [
    new RegExp(`^run: from ${escape(w.root)}, artifacts in ${escape(artifacts)}$`, 'm'),
    new RegExp(`^workspace: ${escape(w.root)} \\(tests ${escape(path.join(w.root, '.apollo', 'tests'))}, env ${escape(path.join(w.root, '.apollo', 'env'))}, config none\\)$`, 'm'),
    new RegExp(`^env: dev from ${escape(path.join(w.root, '.apollo', 'env', 'dev.yaml'))}; app ids \\{"android":"${escape(SHOP_APP)}"\\}`, 'm'),
    /^plan: 1 selected, 0 skipped for the platform, 0 left out by tags, from 1 files$/m,
    new RegExp(`^models config: ${escape(w.userConfigPath)} \\(user, trusted\\); user-level config ${escape(w.userConfigPath)}$`, 'm'),
    /^model for planner: anthropic\/claude-sonnet-5-5 \(provider anthropic, timeout \d+ms\)$/m,
    /^model for grounder: anthropic\/claude-sonnet-5-5 /m,
    /^model for verifier: anthropic\/claude-sonnet-5-5 /m,
    new RegExp(`^limits: \\{"maxCostUsd":2\\} from ${escape(w.userConfigPath)}$`, 'm'),
    /^allow: --allow \[\], user-level config \[deep-links\]$/m,
    /^replay cache: mode replay, in .*; app install: on$/m,
    /^run: 1 test, 1 at once, artifacts in /m,
    /^lease: test a asks for a device$/m,
    /^lease: test a needs a device matching \{/m,
    /^lease: test a leased fake-1 \(android emulator, Fake Pixel, OS 14\); its driver is started$/m,
    /^lease: test a got fake-1 \(android\) after \d+(\.\d+)?(ms|s) \(driver started\)$/m,
    /^reports: the run is past configuration: removed the previous junit\.xml and summary\.md, wrote .*summary\.json \(state running\)$/m,
    /^test a: attempt 1 of 1 starts on fake-1 \(android\)/m,
    new RegExp(`^test a: events and artifacts in ${escape(path.join(artifacts, 'tests', 'a'))}$`, 'm'),
    /^test a: step 1 \(steps\) action: "Tap Next"$/m,
    /^test a: step 1 observe: screen [0-9a-f]{12}$/m,
    /^test a: step 1 plan \(.+\): tap "the Next button"$/m,
    /^test a: step 1 act: tap \(\d+, \d+\)$/m,
    /^test a: step 1 ended: passed in \d+(ms|s), 1 action, \$0\.00: /m,
    /^model call: planner \S+ \d+(ms|s), \d+ in \/ \d+ out, \$0\.00.* \(test a.*\)$/m,
    /^test a: attempt 1 ended: passed /m,
    /^release: fake-1 \(android\) after test a$/m,
    /^reports: wrote .*junit\.xml, .*summary\.md and .*summary\.json \(state done, exit code 0\)$/m,
    /^run: ended with exit code 0, 0 problems$/m,
  ];
  for (const pattern of expected) assert.match(text, pattern);
  // One line each, and nothing of what the model was shown or said.
  for (const line of seen.debugLines) {
  // eslint-disable-next-line no-control-regex -- checking that no escape sequence is there
    assert.doesNotMatch(line, /[\n\r\u001b]/);
    assert.ok(line.length <= 500, line);
  }
  assert.doesNotMatch(text, /thinking|\[→ step\]/, 'the model\'s plan and reasoning are never logged');
  // Debug lines go to the debug log only: stdout and stderr are what they are without it.
  const plain = await world(t, { '.apollo/env/dev.yaml': `app:\n  android: ${SHOP_APP}\n` });
  await writeFile(plain.userConfigPath, 'models:\n  default: anthropic/claude-sonnet-5-5\nlimits:\n  max_cost_usd: 2\nallow: [deep-links]\n');
  assert.equal((await plain.run()).exitCode, 0);
  const paths = (out: string, root: string): string => out.replaceAll(root, '<root>').replace(/\d+(\.\d+)?(ms|s)\b/g, '<time>');
  assert.equal(paths(w.stdout.text, path.dirname(w.root)), paths(plain.stdout.text, path.dirname(plain.root)));
  assert.equal(w.stderr.text, plain.stderr.text);
});

test('debug: a configuration error says what was loaded before it, and that nothing was written', async (t) => {
  const w = await world(t);
  const seen = watch();
  const result = await w.run({ models: 'no-models.yaml' }, { debug: seen.debug });
  assert.equal(result.exitCode, 2);
  const text = seen.debugLines.join('\n');
  assert.match(text, /^workspace: /m);
  assert.match(text, /^reports: none written \(the configuration failed before any test asked for a device\)$/m);
  assert.match(text, /^run: ended with exit code 2, 1 problems$/m);
  assert.doesNotMatch(text, /^lease: /m);
});

test('--quiet leaves out the informational lines, and nothing else', async (t) => {
  const files = { '.apollo/tests/b.yaml': TEST_YAML('b') };
  const loud = await world(t, files);
  const quiet = await world(t, files);
  for (const w of [loud, quiet]) await writeFile(w.userConfigPath, 'allow: [deep-links]\n');
  const last = previous([{ id: 'a', file: '.apollo/tests/a.yaml' }, { id: 'deleted', file: '.apollo/tests/deleted.yaml' }]);
  // --platform android skips ios-only: one `skipped` line. b fails.
  const opts: Partial<RunFromOptions> = { paths: [], platform: 'android', lastFailed: previous([...last.tests, { id: 'b' }, { id: 'ios-only' }]) };
  const llm: RunFromOptionsDeps['llm'] = (_config, meter, test) => fakeLlm({ planner: test.id === 'b' ? [failed()] : [tap(), done()] }, { meter }).llm;
  const a = await loud.run(opts, { llm });
  const b = await quiet.run({ ...opts, quiet: true }, { llm });
  assert.deepEqual([a.exitCode, b.exitCode], [1, 1]);

  assert.match(loud.stdout.text, /^last-failed: 3 of the 4 tests that did not pass in the previous run \(artifacts\/summary\.json\); 1 no longer exist$/m);
  assert.match(loud.stdout.text, /^models: /m);
  assert.match(loud.stdout.text, /^skipped ios-only: /m);
  assert.match(loud.stdout.text, /^allow: deep-links$/m);
  assert.doesNotMatch(quiet.stdout.text, /^(last-failed|models|skipped ios-only|allow): /m);
  // The result is all there: the totals, the report paths and the exit code.
  assert.match(quiet.stdout.text, /^reports:\n {2}.*junit\.xml\n {2}.*summary\.md\n {2}.*summary\.json\nexit code 1\n$/m);
  const informational = /^(last-failed|models|skipped ios-only|allow): .*\n/gm;
  const normal = (w: World, text: string): string => text.replaceAll(path.dirname(w.root), '<root>').replace(/\d+(\.\d+)?(ms|s)\b/g, '<time>');
  assert.equal(normal(quiet, quiet.stdout.text), normal(loud, loud.stdout.text.replace(informational, '')), 'stdout differs by the informational lines only');
  // Warnings and problems are never suppressed.
  assert.equal(quiet.stderr.text, loud.stderr.text);
  assert.match(quiet.stderr.text, /^warning: --last-failed: test deleted did not pass in the previous run and no longer exists; it is left out$/m);
});

test('--last-failed runs only the tests that did not pass; the rerun\'s reports replace the previous ones, so the next one reruns what still fails', async (t) => {
  const w = await world(t, { '.apollo/tests/b.yaml': TEST_YAML('b'), '.apollo/tests/c.yaml': TEST_YAML('c'), '.apollo/tests/d.yaml': TEST_YAML('d') });
  const artifacts = path.join(w.root, 'artifacts');
  let failing = new Set(['b', 'c', 'd']);
  const ran: string[] = [];
  const llm: RunFromOptionsDeps['llm'] = (_config, meter, test) => {
    ran.push(test.id);
    return fakeLlm({ planner: failing.has(test.id) ? [failed()] : [tap(), done()] }, { meter }).llm;
  };
  const summaryIds = async (): Promise<[string, string][]> =>
    (JSON.parse(await readFile(path.join(artifacts, 'summary.json'), 'utf8')) as RunSummaryJson).tests.map((x) => [x.id, x.status]);

  // The first run: a passes, b, c and d fail; ios-only is skipped (no iOS device).
  assert.equal((await w.run({ paths: [] }, { llm })).exitCode, 1, w.stderr.text);
  assert.deepEqual(ran.splice(0), ['a', 'b', 'c', 'd']);
  assert.deepEqual(await summaryIds(), [['a', 'failed'], ['b', 'failed'], ['c', 'failed'], ['d', 'failed'], ['ios-only', 'skipped']].map(([id, s]) => [id, id === 'a' ? 'passed' : s]));

  // b is fixed and d is deleted; the rerun runs b and c only, and warns about d.
  failing = new Set(['c']);
  await rm(path.join(w.root, '.apollo', 'tests', 'd.yaml'));
  const first = await readLastFailed(artifacts, { shown: 'artifacts/summary.json' });
  assert.deepEqual(first.tests.map((x) => x.id), ['b', 'c', 'd', 'ios-only']);
  const rerun = await w.run({ paths: [], lastFailed: first }, { llm });
  assert.equal(rerun.exitCode, 1, w.stderr.text);
  assert.deepEqual(ran.splice(0), ['b', 'c']);
  assert.match(w.stderr.text, /^warning: --last-failed: test d did not pass in the previous run and no longer exists; it is left out$/m);
  assert.match(w.stdout.text, /^last-failed: 3 of the 4 tests that did not pass in the previous run \(artifacts\/summary\.json\); 1 no longer exist$/m);
  assert.deepEqual(await summaryIds(), [['b', 'passed'], ['c', 'failed'], ['ios-only', 'skipped']], 'the reports are the rerun\'s');

  // A second rerun reads the rerun's summary: c is left, and ios-only, which still has no device.
  const second = await readLastFailed(artifacts);
  assert.deepEqual(second.tests.map((x) => x.id), ['c', 'ios-only']);
  failing = new Set();
  assert.equal((await w.run({ paths: [], lastFailed: second }, { llm })).exitCode, 0, w.stderr.text);
  assert.deepEqual(ran.splice(0), ['c']);
  assert.deepEqual((await readLastFailed(artifacts)).tests.map((x) => x.id), ['ios-only'], 'it stays listed until a device runs it');
});

test('--last-failed is narrowed further by paths and tags', async (t) => {
  const w = await world(t, {
    '.apollo/tests/b.yaml': TEST_YAML('b', 'tags: [checkout]\n'),
    '.apollo/tests/c.yaml': TEST_YAML('c', 'tags: [checkout, slow]\n'),
    '.apollo/tests/auth/login.yaml': TEST_YAML('login'),
  });
  const ran: string[] = [];
  const llm: RunFromOptionsDeps['llm'] = (_config, meter, test) => {
    ran.push(test.id);
    return fakeLlm({ planner: [tap(), done()] }, { meter }).llm;
  };
  const last = previous([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'auth/login' }]);
  const cases: [Partial<RunFromOptions>, string[], RegExp][] = [
    [{ paths: [] }, ['a', 'auth/login', 'b', 'c'], /^last-failed: 4 of the 4 tests/m],
    [{ paths: [], tags: ['checkout'] }, ['b', 'c'], /^last-failed: 2 of the 4 tests that did not pass in the previous run \(artifacts\/summary\.json\); 2 left out by the selection$/m],
    [{ paths: [], tags: ['checkout'], excludeTags: ['slow'] }, ['b'], /^last-failed: 1 of the 4 tests .*; 3 left out by the selection$/m],
    [{ paths: ['auth'] }, ['auth/login'], /^last-failed: 1 of the 4 tests .*; 3 left out by the selection$/m],
  ];
  for (const [opts, expected, line] of cases) {
    w.stdout.text = '';
    const out = await w.run({ ...opts, lastFailed: last }, { llm });
    assert.equal(out.exitCode, 0, w.stderr.text);
    assert.deepEqual(ran.splice(0).sort(), expected, JSON.stringify(opts));
    assert.match(w.stdout.text, line);
    assert.doesNotMatch(w.stderr.text, /no longer exists/, 'a test the selection leaves out is not gone');
  }
  // A killed run's summary is said to be one.
  w.stdout.text = '';
  await w.run({ paths: ['a.yaml'], lastFailed: previous([{ id: 'a', status: 'skipped', type: 'not-finished' }], { unfinished: true }) }, { llm });
  assert.match(w.stdout.text, /^last-failed: 1 of the 1 tests that did not pass in the previous run \(artifacts\/summary\.json\); that run did not finish$/m);
});

/** `text` as a literal in a RegExp. */
function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ---- Which app a leased device is given, and what --last-failed runs again ----

const BOTH_IDS = 'app:\n  android: com.example.android\n  ios: com.example.ios\n';
const PUSH_TEST = (platforms = ''): string => `name: Push\n${platforms}steps:\n  - device: { push: { title: Hi, body: There } }\n`;
const IOS_SIM: DeviceInfo = { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone', osVersion: '18', state: 'ready' };

/** A pool that lists and leases one iOS simulator, and the app on it. */
function iosPool(): { app: FakeApp; pool: () => DevicePool } {
  const app = new FakeApp(counterApp());
  Object.assign(app, { device: { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone', osVersion: '18' } });
  return { app, pool: () => ({ list: async () => [IOS_SIM], acquire: async () => app, release: async () => {} }) };
}

test('a device step is given the app id of the leased device\'s platform, not the first one in the env file', async (t) => {
  for (const platforms of ['platforms: [ios]\n', '']) {
    const w = await world(t, { '.apollo/env/dev.yaml': BOTH_IDS, '.apollo/tests/push.yaml': PUSH_TEST(platforms) });
    const { app, pool } = iosPool();
    const result = await w.run({ paths: ['push.yaml'] }, { pool });
    assert.equal(result.exitCode, 0, w.stderr.text);
    assert.deepEqual(app.performed.flatMap((a) => (a.type === 'send_push' ? [a.appId] : [])), ['com.example.ios'], platforms || 'any platform');
  }
});

test('a push without android_action is warned about before the run, also in a dry run, not for iOS', async (t) => {
  const w = await world(t, { '.apollo/env/dev.yaml': BOTH_IDS, '.apollo/tests/push.yaml': PUSH_TEST() });
  const warning = /^warning: \.apollo\/tests\/push\.yaml: line 3: push without android_action: on Android the step passes, but the app never receives the push/m;
  await w.dry({ paths: ['push.yaml'] });
  assert.match(w.stderr.text, warning);
  w.stderr.text = '';
  await w.dry({ paths: ['push.yaml'], platform: 'ios' });
  assert.doesNotMatch(w.stderr.text, /android_action/);
  const app = new FakeApp(counterApp());
  const android: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '15', state: 'ready' };
  Object.assign(app, { device: android });
  const result = await w.run({ paths: ['push.yaml'] }, { pool: () => ({ list: async () => [android], acquire: async () => app, release: async () => {} }) });
  assert.equal(result.exitCode, 0, w.stderr.text);
  assert.match(w.stderr.text, warning);
  assert.deepEqual(result.summary.problems.map((p) => [p.kind, p.testId, p.warning]), [['spec', 'push', true]]);
  assert.match(result.summary.problems[0]!.message, /com\.example\.android never received the push/);
});

test('a device step on a platform the env file has no app id for does not use the other platform\'s', async (t) => {
  const w = await world(t, { '.apollo/env/dev.yaml': 'app:\n  android: com.example.android\n', '.apollo/tests/push.yaml': PUSH_TEST() });
  const { app, pool } = iosPool();
  const result = await w.run({ paths: ['push.yaml'] }, { pool });
  assert.equal(result.exitCode, 3, w.stderr.text);
  assert.match(result.summary.tests[0]!.message ?? '', /push needs the app id: set app\.ios in the env file/);
  assert.deepEqual(app.performed, []);
});

test('--last-failed runs a test that got no device again, so a later run cannot pass with it never run', async (t) => {
  const android: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '15', state: 'ready' };
  const w = await world(t, {}, [android]);
  const first = await w.run({ paths: [] });
  assert.equal(first.exitCode, 0, w.stderr.text);
  // The result of this run does not count the skip as a failure.
  assert.deepEqual(runResultJson(first, { cwd: w.root, strict: false }).notPassed, []);
  const last = await readLastFailed(path.join(w.root, 'artifacts'));
  assert.deepEqual(last.tests.map((x) => x.id), ['ios-only']);
  const rerun = await w.run({ paths: [], lastFailed: last });
  assert.equal(rerun.exitCode, 3, w.stderr.text);
  // It stays listed until it runs.
  assert.deepEqual((await readLastFailed(path.join(w.root, 'artifacts'))).tests.map((x) => x.id), ['ios-only']);
});

test('--last-failed leaves out a test that --platform skipped', async (t) => {
  const w = await world(t);
  assert.equal((await w.run({ paths: [], platform: 'android' })).exitCode, 0, w.stderr.text);
  assert.deepEqual((await readLastFailed(path.join(w.root, 'artifacts'))).tests, []);
});

const ROWS = (rows: string[]): string => `name: Search\nparams:\n${rows.map((q) => `  - { q: ${q} }`).join('\n')}\nsteps:\n  - Tap Next\n`;

test('--last-failed picks params rows by their values, so reordered or edited rows do not rerun the wrong one', async (t) => {
  const cases: { name: string; now: string[]; reruns: string[]; warning?: RegExp }[] = [
    { name: 'reordered', now: ['two', 'one', 'three'], reruns: ['two'] },
    { name: 'a row added before it', now: ['zero', 'one', 'two', 'three'], reruns: ['two'] },
    { name: 'a row removed before it', now: ['two', 'three'], reruns: ['two'] },
    { name: 'edited', now: ['one', 'TWO', 'three'], reruns: ['TWO'], warning: /^warning: --last-failed: no row of rows\[1\] has the values it had in the previous run; running the rows that run did not have/m },
  ];
  for (const c of cases) {
    const w = await world(t, { '.apollo/tests/rows.yaml': ROWS(['one', 'two', 'three']) });
    const ran: string[] = [];
    const llm: RunFromOptionsDeps['llm'] = (_config, meter, test) => {
      ran.push(test.params!.q!);
      return fakeLlm({ planner: test.params!.q === 'two' || test.params!.q === 'TWO' ? [failed()] : [tap(), done()] }, { meter }).llm;
    };
    assert.equal((await w.run({ paths: ['rows.yaml'] }, { llm })).exitCode, 1, w.stderr.text);
    ran.length = 0;
    w.stderr.text = '';
    await writeFile(path.join(w.root, '.apollo', 'tests', 'rows.yaml'), ROWS(c.now));
    await w.run({ paths: ['rows.yaml'], lastFailed: await readLastFailed(path.join(w.root, 'artifacts')) }, { llm });
    assert.deepEqual(ran, c.reruns, `${c.name}: ${w.stderr.text}`);
    if (c.warning) assert.match(w.stderr.text, c.warning, c.name);
  }
});

test('--last-failed leaves out a params row that was removed, and says so', async (t) => {
  const w = await world(t, { '.apollo/tests/rows.yaml': ROWS(['one', 'two', 'three']) });
  const llm: RunFromOptionsDeps['llm'] = (_config, meter, test) => fakeLlm({ planner: test.params!.q === 'two' ? [failed()] : [tap(), done()] }, { meter }).llm;
  assert.equal((await w.run({ paths: ['rows.yaml'] }, { llm })).exitCode, 1, w.stderr.text);
  await writeFile(path.join(w.root, '.apollo', 'tests', 'rows.yaml'), ROWS(['one', 'three']));
  const rerun = await w.run({ paths: ['rows.yaml'], lastFailed: await readLastFailed(path.join(w.root, 'artifacts')) }, { llm });
  assert.equal(rerun.exitCode, 2, w.stderr.text);
  assert.match(w.stderr.text, /none of the 1 tests that did not pass .* is left to run: 1 no longer exist/);
});

test('debug: a provider\'s base URL is logged without its credentials', async (t) => {
  const w = await world(t);
  await writeFile(w.userConfigPath, [
    'models:',
    '  default: proxy/some-model',
    '  providers:',
    '    proxy:',
    '      type: openai-compatible',
    '      base_url: https://alice:pa55word@llm.example.com/v1?api-key=k3y-value#frag',
    '',
  ].join('\n'));
  const seen = watch();
  const result = await w.run({}, { debug: seen.debug });
  assert.equal(result.exitCode, 0, w.stderr.text);
  const text = seen.debugLines.join('\n');
  assert.match(text, /^model for planner: proxy\/some-model \(provider proxy, timeout \d+ms, base url https:\/\/llm\.example\.com\/v1\)$/m);
  assert.doesNotMatch(text + w.stdout.text + w.stderr.text, /alice|pa55word|k3y-value|api-key/);
});

test('limits: in a --models file and sections apollo does not read are warned about, in a run and a dry run', async (t) => {
  const files = {
    'models.yaml': 'default: anthropic/claude-sonnet-5-5\nlimits:\n  max_run_cost_usd: 1\n',
    'apollo.config.yaml': 'path:\n  tests: e2e\nlimits:\n  max_run_cost_usd: 1\n',
  };
  for (const mode of ['run', 'dry'] as const) {
    const w = await world(t, files);
    await w[mode]({ models: 'models.yaml' });
    const config = escape(path.join(w.root, 'apollo.config.yaml'));
    assert.match(w.stderr.text, new RegExp(`^warning: ${config}:1: unknown section path: is ignored \\(did you mean paths:\\?\\)$`, 'm'), mode);
    assert.match(w.stderr.text, new RegExp(`^warning: ${config}:3: limits: is ignored here`, 'm'), mode);
    assert.match(w.stderr.text, new RegExp(`^warning: ${escape(path.join(w.root, 'models.yaml'))}: limits: is ignored in a --models file`, 'm'), mode);
  }
  // Without limits: there, nothing is said.
  const quiet = await world(t, { 'models.yaml': 'default: anthropic/claude-sonnet-5-5\n' });
  assert.equal((await quiet.run({ models: 'models.yaml' })).exitCode, 0, quiet.stderr.text);
  assert.doesNotMatch(quiet.stderr.text, /limits:|unknown section/);
});

test('a --suite run names the suite and its tests\' flows in summary.json; suiteName stays the workspace', async (t) => {
  const w = await world(t, {
    '.apollo/suites/nightly.yaml': 'name: Nightly checks\ndescription: Runs at night\ntests: [flowed.yaml]\n',
    '.apollo/tests/flowed.yaml': 'name: flowed\nsteps:\n  - flow: outer\n',
    '.apollo/flows/outer.yaml': 'name: Outer flow\ndescription: Calls the inner one\nsteps:\n  - flow: inner\n',
    '.apollo/flows/inner.yaml': 'steps:\n  - Tap Next\n',
    '.apollo/flows/unused.yaml': 'name: Unused\nsteps:\n  - Tap Next\n',
  });
  const result = await w.run({ suite: 'nightly', paths: [] });
  assert.equal(result.exitCode, 0, w.stderr.text);
  const summary = JSON.parse(await readFile(result.reports!.json, 'utf8')) as RunSummaryJson;
  assert.equal(summary.suiteName, 'proj');
  assert.deepEqual(summary.suite, { name: 'Nightly checks', description: 'Runs at night' });
  assert.deepEqual(summary.flows, [
    { flow: 'inner', name: null, description: null },
    { flow: 'outer', name: 'Outer flow', description: 'Calls the inner one' },
  ]);
  assert.match(await readFile(result.reports!.summary, 'utf8'), /^## proj\n\nSuite Nightly checks: Runs at night\n/);
  assert.match(await readFile(result.reports!.junit, 'utf8'), /<property name="flow\.outer\.name" value="Outer flow"\/>/);
});

test('a secret written into a suite or a flow description is masked in every report', async (t) => {
  const w = await world(t, {
    '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n',
    '.apollo/suites/login.yaml': 'name: Login\ndescription: Uses hunter2-secret\ntests: [flowed.yaml]\n',
    '.apollo/tests/flowed.yaml': 'name: flowed\nsteps:\n  - flow: sign-in\n  - Type ${secrets.password} into the field\n',
    '.apollo/flows/sign-in.yaml': 'name: Sign in as hunter2-secret\ndescription: The password is hunter2-secret\nsteps:\n  - Tap Next\n',
  });
  const result = await w.run({ suite: 'login', paths: [] }, { env: { APP_PASSWORD: 'hunter2-secret' } });
  assert.ok(result.summary?.suite && result.summary.flows?.length, w.stderr.text);
  for (const file of Object.values(result.reports!)) assert.doesNotMatch(await readFile(file, 'utf8'), /hunter2-secret/, file);
});

test('load warnings are printed by a run and a dry run and listed in its reports, without changing the exit code', async (t) => {
  const files = { '.apollo/flows/scan.yaml': 'name: Scan\nsteps:\n  - Tap Scan\n  - { assert: { visible: "Face ID" }, platform: ios }\n', '.apollo/tests/warned.yaml': 'name: warned\nplatforms: [android]\nsteps:\n  - { flow: scan }\n' };
  const warning = /warned\.yaml: line 4: flow "scan" checks nothing on android/;
  const printed = new RegExp(`^warning: .*${warning.source}`, 'm');
  const android: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '15', state: 'ready' };
  const dry = await world(t, files, [android]);
  assert.equal((await dry.dry({ paths: ['warned.yaml'] })).exitCode, 0, dry.stderr.text);
  assert.match(dry.stderr.text, printed);

  const w = await world(t, files, [android]);
  const result = await w.run({ paths: ['warned.yaml'] });
  assert.equal(result.exitCode, 0, w.stderr.text);
  assert.match(w.stderr.text, printed);
  const listed = result.problems.filter((p) => p.warning && p.testId === 'warned');
  assert.equal(listed.length, 1, JSON.stringify(result.problems));
  assert.match(listed[0]!.message, warning);
  // Not `test_invalid`, the general code of its kind: the test loaded and ran.
  const coded = runResultJson(result, { cwd: w.root, strict: false }).problems.filter((p) => p.testId === 'warned');
  assert.deepEqual(coded.map((p) => [p.code, p.warning]), [['load_warning', true]]);
});

const OFFLINE_FLOW = 'steps:\n  - device: { network: offline }\n';

test('without --platform, a step the leased device refuses is warned about once, when a run has that device', async (t) => {
  const files = {
    '.apollo/flows/offline.yaml': OFFLINE_FLOW,
    '.apollo/tests/one.yaml': 'name: One\nsteps:\n  - Tap Next\n  - flow: offline\n',
    '.apollo/tests/two.yaml': 'name: Two\nsteps:\n  - Tap Next\n  - flow: offline\n',
  };
  const warning = /^warning: \.apollo\/flows\/offline\.yaml: line 2: this step fails on iOS .*; limit it with platform: android$/gm;
  const w = await world(t, files);
  await w.dry({ paths: ['one.yaml', 'two.yaml'] });
  assert.doesNotMatch(w.stderr.text, /this step fails/, 'no device yet');
  await w.run({ paths: ['one.yaml', 'two.yaml'] }, { pool: iosPool().pool });
  assert.equal(w.stderr.text.match(warning)?.length, 1, w.stderr.text);
  w.stderr.text = '';
  await w.run({ paths: ['one.yaml', 'two.yaml'] });
  assert.doesNotMatch(w.stderr.text, /this step fails/, 'an Android device runs it');
});

test('the warnings about steps a platform refuses are in the reports, from --platform or from the leased device', async (t) => {
  const files = {
    '.apollo/flows/offline.yaml': OFFLINE_FLOW,
    '.apollo/tests/one.yaml': 'name: One\nsteps:\n  - Tap Next\n  - flow: offline\n',
    '.apollo/tests/two.yaml': 'name: Two\nsteps:\n  - Tap Next\n  - flow: offline\n',
  };
  for (const platform of [undefined, 'ios'] as const) {
    const w = await world(t, files);
    const result = await w.run({ paths: ['one.yaml', 'two.yaml'], ...(platform ? { platform } : {}) }, { pool: iosPool().pool });
    const warnings = result.problems.filter((p) => p.warning);
    // Both tests share the flow: each has the warning, once.
    assert.deepEqual(warnings.map((p) => [p.code, p.testId]).sort(), [['load_warning', 'one'], ['load_warning', 'two']], `--platform ${platform}`);
    assert.match(warnings[0]!.message, /^\.apollo\/flows\/offline\.yaml: line 2: this step fails on iOS /);
    assert.match(await readFile(path.join(w.root, 'artifacts', 'summary.md'), 'utf8'), /### Warnings\n\n- (one|two): .*this step fails on iOS.*\n- (one|two): .*this step fails on iOS/);
    assert.match(await readFile(path.join(w.root, 'artifacts', 'summary.json'), 'utf8'), /this step fails on iOS/);
  }
});

test('what cleanup could not do is said when the device reset fails too', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n' });
  const { pool } = iosPool();
  const release = async (): Promise<void> => {
    throw new DeviceResetError('sim-1', 'the app data stayed', { cause: new AggregateError([new Error('cleanup restore appearance: no such luck')]) });
  };
  await w.run({ paths: ['a.yaml'] }, { pool: () => ({ ...pool(), release }) });
  assert.match(w.stderr.text, /^warning: releasing device sim-1 after test a: cleanup restore appearance: no such luck$/m);
});

test('a driver that did not stop is warned about once, by the failed reset', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n' });
  const { pool } = iosPool();
  const stuck = new Error('cleanup runner: the XCTest runner did not stop: no answer');
  const release = async (): Promise<void> => {
    throw new DeviceResetError('sim-1', `the on-device driver did not stop: ${stuck.message}`, { cause: new AggregateError([stuck]) });
  };
  await w.run({ paths: ['a.yaml'] }, { pool: () => ({ ...pool(), release }) });
  assert.equal(w.stderr.text.split('the XCTest runner did not stop').length - 1, 1, w.stderr.text);
});

test('dry run: a device behind a tunneled adb server is not usable, and only a dry run looks for a tunnel', async (t) => {
  const emu: DeviceInfo = { id: 'emu-1', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' };
  const w = await world(t);
  const asked: (boolean | undefined)[] = [];
  const pool: DevicePool = { ...w.deps.pool(), list: async (_signal, opts) => { asked.push(opts?.checkTunnel); return [opts?.checkTunnel ? { ...emu, adbTunneled: true } : emu]; } };
  const { plan, exitCode } = await w.dry({ platform: 'android' }, { pool: () => pool });
  assert.equal(exitCode, 3);
  assert.equal(plan.tests[0]!.device.usable, false);
  assert.match(plan.tests[0]!.device.reason ?? '', /emu-1 needs action: adb's server seems to be reached through a tunnel.*Run apollo-run there/);
  assert.doesNotMatch(plan.tests[0]!.device.reason ?? '', /connect or boot/);
  assert.deepEqual(plan.devices?.map((d) => [d.state, d.usable]), [['needs_action', false]]);
  assert.deepEqual(asked, [true]);
  asked.length = 0;
  await w.run({}, { pool: () => pool });
  assert.ok(asked.every((a) => a === undefined), JSON.stringify(asked));
});

test('dry run: a device behind an adb server on another computer is not usable', async (t) => {
  const emu: DeviceInfo = { id: 'emu-1', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' };
  for (const state of ['ready', 'booting', 'offline'] as const) {
    const w = await world(t, {}, [{ ...emu, state, remoteAdbHost: '192.0.2.2' }]);
    const { plan, exitCode } = await w.dry({ platform: 'android' });
    assert.equal(exitCode, 3, state);
    assert.equal(plan.ready, false);
    assert.equal(plan.tests[0]!.device.usable, false);
    assert.doesNotMatch(plan.tests[0]!.device.reason ?? '', /connect or boot/, state);
    assert.match(plan.tests[0]!.device.reason ?? '', /emu-1 needs action: adb's server counts as on another computer \(192\.0\.2\.2\).*name it `localhost`/, state);
    assert.deepEqual(plan.devices?.map((d) => [d.state, d.usable]), [['needs_action', false]]);
    assert.deepEqual(plan.problems.map((p) => p.code), ['no_usable_device']);
    assert.equal(w.acquired(), 0);
  }
  // The run itself still leases it: the name may reach this computer.
  const w = await world(t, {}, [{ ...emu, remoteAdbHost: 'my-mac.local' }]);
  assert.equal((await w.run({ platform: 'android' })).exitCode, 0);
  assert.equal(w.acquired(), 1);
});
