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
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import type { DeviceInfo, DevicePool } from '@apollo-run/devices';
import { runFromOptions, type RunFromOptions, type RunFromOptionsDeps, type RunFromOptionsResult } from './run-from-options.js';
import type { RunSummaryJson } from './reports.js';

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
  const run = (opts: Partial<RunFromOptions> = {}, extra: Partial<RunFromOptionsDeps> = {}): Promise<RunFromOptionsResult> =>
    runFromOptions({ paths: ['a.yaml'], profile: 'flash', strict: false, artifacts: 'artifacts', cache: 'replay', install: true, ...opts }, { ...deps, ...extra });
  return { root, home, userConfigPath, stdout, stderr, acquired: () => acquired, deps, run };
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
  problem: RegExp;
}

/** One case per thing runFromOptions checks before its first test asks for a device. */
const CONFIG_CASES: ConfigCase[] = [
  { name: 'no workspace', noWorkspace: true, kind: 'spec', problem: /./ },
  { name: 'a test path that does not exist', opts: { paths: ['nope.yaml'] }, kind: 'spec', problem: /nope\.yaml/ },
  { name: 'a test file that does not compile', files: { '.apollo/tests/bad.yaml': 'name: bad\n' }, opts: { paths: [] }, kind: 'spec', problem: /bad\.yaml/ },
  { name: 'an env that does not exist', opts: { env: 'nope' }, kind: 'spec', problem: /nope/ },
  { name: 'a suite that does not exist', opts: { paths: [], suite: 'nope' }, kind: 'spec', problem: /nope/ },
  { name: 'a models file that does not exist', opts: { models: 'no-models.yaml' }, kind: 'config', problem: /no-models\.yaml/ },
  { name: 'no test matches the tags', opts: { tags: ['nope'] }, kind: 'spec', problem: /no test matches --tag nope/ },
  { name: 'every test skipped for the run\'s platform', opts: { paths: ['ios-only.yaml'], platform: 'android' }, kind: 'spec', problem: /no test ran: every selected test was skipped/ },
  { name: 'an invalid limits: section', userConfig: 'limits:\n  max_cost_usd: -1\n', kind: 'config', problem: /max_cost_usd/ },
  { name: 'an unknown allow: name', userConfig: 'allow: [no-such-opt-in]\n', kind: 'config', problem: /no-such-opt-in/ },
  { name: '--capture-network on iOS', opts: { captureNetwork: true, platform: 'ios', paths: ['ios-only.yaml'] }, kind: 'config', problem: /--capture-network works on Android devices only/ },
  { name: '--capture-network without mitmdump', opts: { captureNetwork: true }, kind: 'config', problem: /network capture needs mitmdump/ },
  { name: 'shards that are not a positive integer', opts: { shards: 0 }, kind: 'config', problem: /shards must be a positive integer/ },
  { name: 'a run cost limit that is not a number', opts: { maxRunCostUsd: Number.NaN }, kind: 'config', problem: /./ },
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
