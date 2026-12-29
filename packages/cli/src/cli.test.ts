// `apollo-run run` end to end with injected deps: a temp workspace, fake devices and a scripted fake
// planner (@apollo-run/agent/testing), plus the models-config trust rules (SECURITY.md, "LLM credentials").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { closeSync, existsSync, openSync, readdirSync, writeFileSync, writeSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeApp, PLANNER_MODEL, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import { CleanupStack, DeviceResetError, LocalDevicePool, type DeviceFilter, type DeviceInfo, type DisposeOptions, type Driver, type InstallAppOptions, type InstalledApp, type Platform } from '@apollo-run/devices';
import { resolveRoleModel } from '@apollo-run/providers';
import { workspaceAt } from '@apollo-run/spec';
import { allowPolicy, defaultUserConfigPath, hashAppBuild, jsonlSink, loadAllowConfig, loadModelsConfig, parseAllow, versionLabel, type TestResult } from '@apollo-run/runner';
import { RUN_USAGE } from './help.js';
import { main, type CliDeps, type CliPool } from './main.js';
import { parseRunArgs } from './run-command.js';

function counterApp(): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'main',
    screens: {
      main: {
        render: (app) => [
          { key: 'count', className: 'android.widget.TextView', id: 'count', text: `Count: ${Number(app.data.count ?? 0)}`, bounds: { x: 0, y: 200, width: 1080, height: 120 } },
          {
            key: 'next', className: 'android.widget.Button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 },
            onTap: (a) => { a.data.count = Number(a.data.count ?? 0) + 1; },
          },
        ],
      },
    },
  };
}
const NEXT = new FakeApp(counterApp()).find('next').index;
const base = { plan: '[→ step]', think: 'thinking' };
const tap = (): FakeStep => reply({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } });
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });
const failed = (): FakeStep => reply({ ...base, decision: { status: 'failed', reason: 'error banner shown' } });

class Capture {
  text = '';
  write(s: string): void { this.text += s; }
}

interface World {
  root: string;
  home: string;
  stdout: Capture;
  stderr: Capture;
  signals: EventEmitter;
  exits: number[];
  released: Driver[];
  deps: Partial<CliDeps>;
}

/** A temp workspace with `files` (relative to the root) and fake deps. */
async function world(t: { after(fn: () => Promise<void>): void }, files: Record<string, string>, scripts: Record<string, FakeStep[]> = {}): Promise<World> {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(path.join(root, '.apollo', 'tests'), { recursive: true });
  await mkdir(home, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  const stdout = new Capture();
  const stderr = new Capture();
  const signals = new EventEmitter();
  const exits: number[] = [];
  const released: Driver[] = [];
  const pool: CliPool = {
    list: async () => [],
    acquire: async () => new FakeApp(counterApp()),
    release: async (d) => { released.push(d); },
  };
  const deps: Partial<CliDeps> = {
    cwd: root,
    env: {},
    home,
    stdout,
    stderr,
    signals,
    exit: (code) => { exits.push(code); },
    createPool: () => pool,
    llm: (_config, meter, t) => fakeLlm({ planner: scripts[t.id] ?? [tap(), done()] }, { meter }).llm,
    testOptions: { graceMs: 50 },
  };
  return { root, home, stdout, stderr, signals, exits, released, deps };
}

const TEST_YAML = (name: string) => `name: ${name}\nsteps:\n  - Tap Next\n`;

test('parseRunArgs: flags, defaults and validation', () => {
  const o = parseRunArgs(['a.yaml', 'dir', '--profile', 'pro', '--strict', '--max-cost-usd', '0.5', '--timeout-s', '30', '--max-actions', '12', '--platform', 'ios', '--device', 'X1', '--models', 'm.yaml', '--env', 'ci']);
  assert.deepEqual(o, {
    paths: ['a.yaml', 'dir'], profile: 'pro', strict: true, artifacts: 'artifacts', cache: 'replay', install: true, recordVideo: false, help: false, env: 'ci',
    maxCostUsd: 0.5, timeoutS: 30, maxActions: 12, platform: 'ios', devices: ['X1'], models: 'm.yaml',
  });
  assert.deepEqual(parseRunArgs([]), { paths: [], profile: 'flash', strict: false, artifacts: 'artifacts', cache: 'replay', install: true, recordVideo: false, help: false });
  assert.equal(parseRunArgs(['--record-video']).recordVideo, true);
  assert.match(RUN_USAGE, /--record-video/);
  assert.throws(() => parseRunArgs(['--record-video=yes']), { name: 'UsageError' });
  assert.equal(parseRunArgs(['--cache', 'off']).cache, 'off');
  assert.deepEqual(parseRunArgs(['--device', 'A', '--device', 'B']).devices, ['A', 'B']);
  assert.throws(() => parseRunArgs(['--device', 'A', '--device', 'A']), { name: 'UsageError', message: /same device twice/ });
  assert.equal(parseRunArgs(['--no-install']).install, false);
  assert.match(RUN_USAGE, /--no-install/);
  assert.equal(parseRunArgs(['--cache', 'update']).cache, 'update');
  for (const bad of [['--cache', 'later'], ['--no-cache'], ['--update-cache'], ['--profile', 'max'], ['--platform', 'web'], ['--max-actions', '1.5'], ['--max-cost-usd', '-1'], ['--timeout-s', 'abc'], ['--bogus'], ['--env', '']]) {
    assert.throws(() => parseRunArgs(bad), { name: 'UsageError' }, bad.join(' '));
  }
});

test('parseRunArgs: numeric flags take plain decimals only; --max-actions takes integers only', () => {
  assert.equal(parseRunArgs(['--max-cost-usd', '0.25']).maxCostUsd, 0.25);
  assert.equal(parseRunArgs(['--timeout-s', '90']).timeoutS, 90);
  assert.equal(parseRunArgs(['--timeout-s', '1.5']).timeoutS, 1.5);
  assert.equal(parseRunArgs(['--max-actions', '007']).maxActions, 7);
  assert.equal(parseRunArgs(['--max-run-cost-usd', '5']).maxRunCostUsd, 5);
  assert.equal(parseRunArgs(['--max-run-cost-usd', '0.75']).maxRunCostUsd, 0.75);
  assert.equal(parseRunArgs([]).maxRunCostUsd, undefined);
  for (const flag of ['--max-cost-usd', '--max-run-cost-usd', '--timeout-s', '--max-actions']) {
    for (const raw of ['0x10', '1e-9', '1e3', '0b1', '0o7', ' 5', '5 ', '+5', '-5', '.5', '5.', 'Infinity', 'NaN', '0', '0.0', '']) {
      assert.throws(() => parseRunArgs([flag, raw]), { name: 'UsageError' }, `${flag} "${raw}"`);
    }
  }
  for (const raw of ['1.0', '2.5', '99999999999999999999']) {
    assert.throws(() => parseRunArgs(['--max-actions', raw]), { name: 'UsageError' }, raw);
  }
});

test('parseRunArgs: --retries takes a decimal integer from 0 to 10', () => {
  assert.equal(parseRunArgs(['--retries', '2']).retries, 2);
  assert.equal(parseRunArgs(['--retries', '0']).retries, 0);
  assert.equal(parseRunArgs(['--retries', '007']).retries, 7);
  assert.equal(parseRunArgs(['--retries', '10']).retries, 10);
  assert.equal('retries' in parseRunArgs([]), false, 'absent unless given: the tests keep their own retries');
  for (const raw of ['0x10', '1e3', '0b1', ' 5', '5 ', '+5', '-1', '1.5', '1.0', '.5', 'Infinity', 'NaN', '', '11', '1000', '99999999999999999999']) {
    assert.throws(() => parseRunArgs([`--retries=${raw}`]), { name: 'UsageError', message: /--retries must be an integer from 0 to 10, got/ }, `"${raw}"`);
  }
  assert.match(RUN_USAGE, /--retries <n>/);
});

test('parseRunArgs: --suite, and --tag / --exclude-tag repeated or comma-separated', () => {
  const o = parseRunArgs(['--suite', 'smoke', '--tag', 'fast,auth', '--tag', 'fast', '--exclude-tag', 'slow', '--exclude-tag', 'wip, flaky']);
  assert.deepEqual([o.suite, o.tags, o.excludeTags], ['smoke', ['fast', 'auth'], ['slow', 'wip', 'flaky']]);
  for (const k of ['suite', 'tags', 'excludeTags']) assert.equal(k in parseRunArgs([]), false, `${k} is absent unless given`);
  for (const bad of [['--suite', ''], ['--tag', ''], ['--tag', 'a,,b'], ['--exclude-tag', ','], ['--tag']]) {
    assert.throws(() => parseRunArgs(bad), { name: 'UsageError' }, bad.join(' '));
  }
  for (const flag of ['--suite <name|file>', '--tag <list>', '--exclude-tag <list>']) assert.ok(RUN_USAGE.includes(flag), flag);
  // Both forms are documented: a name in the suites dir, or a file path relative to the current directory.
  assert.match(RUN_USAGE, /--suite <name\|file> +Run a suite: a name in the suites dir \(smoke: \.apollo\/suites\/smoke\.yaml\), or a\n +suite file path relative to the current directory/);
});

test('parseRunArgs: --shards takes a decimal integer from 1 to 32', () => {
  assert.equal(parseRunArgs(['--shards', '2']).shards, 2);
  assert.equal(parseRunArgs(['--shards', '1']).shards, 1);
  assert.equal(parseRunArgs(['--shards', '032']).shards, 32);
  assert.equal('shards' in parseRunArgs([]), false, 'absent unless given: runSuite defaults to 1');
  for (const raw of ['0', '33', '0x2', '1e1', ' 2', '2 ', '+2', '-1', '1.5', '2.0', 'Infinity', 'NaN', '', '99999999999999999999', '1/2']) {
    assert.throws(() => parseRunArgs([`--shards=${raw}`]), { name: 'UsageError', message: /--shards must be an integer from 1 to 32, got/ }, `"${raw}"`);
  }
  assert.match(RUN_USAGE, /--shards <n>/);
});

test('--shards 2: tests run at once on two leased devices, one merged report in suite order', async (t) => {
  const files = { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B'), '.apollo/tests/c.yaml': TEST_YAML('C') };
  const w = await world(t, files);
  let leased = 0;
  let maxLeased = 0;
  w.deps.createPool = () => ({
    list: async () => [],
    acquire: async () => {
      maxLeased = Math.max(maxLeased, ++leased);
      const app = new FakeApp(counterApp());
      const perform = app.perform.bind(app);
      // Slow enough that the second shard starts before the first ends.
      app.perform = async (a, s) => { await new Promise((r) => setTimeout(r, 10)); await perform(a, s); };
      return app;
    },
    release: async (d) => { leased--; w.released.push(d); },
  });
  assert.equal(await main(['run', '--shards', '2'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.equal(maxLeased, 2, 'two devices were leased at once');
  assert.equal(w.released.length, 3);
  const junit = await readFile(path.join(w.root, 'artifacts', 'junit.xml'), 'utf8');
  assert.match(junit, /<testsuites name="proj" tests="3" failures="0"/);
  assert.deepEqual([...junit.matchAll(/<testcase name="([^"]+)"/g)].map((m) => m[1]), ['a', 'b', 'c']);
});

test('--retries overrides a test\'s own retries: fail then pass is flaky (exit 0), --strict makes it 1, --retries 0 disables', async (t) => {
  // A fresh planner per attempt: the first attempt of each run fails, the later ones pass.
  const script = (w: World): void => {
    let calls = 0;
    w.deps.llm = (_config, meter) => fakeLlm({ planner: calls++ === 0 ? [failed()] : [tap(), done()] }, { meter }).llm;
  };
  const files = { '.apollo/tests/a.yaml': `name: A\nretries: 3\nsteps:\n  - Tap Next\n` };
  const w = await world(t, files);
  script(w);
  assert.equal(await main(['run', '--retries', '1'], w.deps), 0, w.stderr.text + w.stdout.text);
  const art = path.join(w.root, 'artifacts');
  const summary = JSON.parse(await readFile(path.join(art, 'summary.json'), 'utf8')) as { totals: { flaky: number }; tests: { status: string; artifacts: string[]; flakyFailures: string[] }[] };
  assert.equal(summary.totals.flaky, 1);
  assert.equal(summary.tests[0]!.flakyFailures.length, 1);
  assert.ok(summary.tests[0]!.artifacts.includes('artifacts/tests/a/events.jsonl'));
  assert.ok(summary.tests[0]!.artifacts.includes('artifacts/attempts/2/a/events.jsonl'), JSON.stringify(summary.tests[0]!.artifacts));
  assert.equal(w.released.length, 2, 'each attempt releases its device');

  const s = await world(t, files);
  script(s);
  assert.equal(await main(['run', '--retries', '1', '--strict'], s.deps), 1);

  const z = await world(t, files);
  script(z);
  assert.equal(await main(['run', '--retries', '0'], z.deps), 1, 'no retry: the failure stands');
  assert.equal(z.released.length, 1);
});

// ---- ci-reporting spec scenarios, end to end through `main` (the runner tests cover them on runSuite) ----

interface SummaryJson {
  outcome: string | null;
  totals: { tests: number; passed: number; flaky: number; failed: number; errors: number; skipped: number; platformSkipped: number };
  tests: { id: string; status: string; type: string | null; reason: string | null; budgetScope: string | null; message: string | null }[];
  problems: { kind: string; testId: string | null; message: string; warning: boolean }[];
}
const readSummary = async (w: World): Promise<SummaryJson> =>
  JSON.parse(await readFile(path.join(w.root, 'artifacts', 'summary.json'), 'utf8')) as SummaryJson;

/** A pool whose `n`-th acquire (1-based, in suite order with one shard) finds no device. */
function poolWithoutDeviceFor(w: World, n: number): CliPool {
  let calls = 0;
  return {
    list: async () => [],
    acquire: async () => {
      if (++calls === n) throw new Error('no device matches the filter');
      return new FakeApp(counterApp());
    },
    release: async (d) => { w.released.push(d); },
  };
}

/** True when `cmd args` runs; used to skip parser checks on machines without the tool. */
function has(cmd: string, args: string[]): boolean {
  try { execFileSync(cmd, args, { stdio: 'ignore' }); return true; } catch { return false; }
}

test('CI upload: artifacts/junit.xml (the default dir) exists and parses, with summary.md and summary.json beside it', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') }, { b: [failed()] });
  assert.equal(await main(['run'], w.deps), 1);
  const art = path.join(w.root, 'artifacts');
  const files = await readdir(art);
  for (const f of ['junit.xml', 'summary.md', 'summary.json']) assert.ok(files.includes(f), `${f} in ${files.join(', ')}`);
  const xml = await readFile(path.join(art, 'junit.xml'), 'utf8');
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  let parsed = 0;
  if (has('python3', ['-I', '-c', 'pass'])) {
    const out = execFileSync('python3', ['-I', '-c', [
      'import sys, json, xml.etree.ElementTree as E',
      'r = E.parse(sys.argv[1]).getroot()',
      'print(json.dumps([r.tag, r.get("tests"), r.get("failures"), [[tc.get("name"), [c.tag for c in tc if c.tag in ("failure", "error", "skipped")]] for tc in r.iter("testcase")]]))',
    ].join('\n'), path.join(art, 'junit.xml')], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out), ['testsuites', '2', '1', [['a', []], ['b', ['failure']]]]);
    parsed++;
  }
  if (has('xmllint', ['--version'])) {
    execFileSync('xmllint', ['--noout', path.join(art, 'junit.xml')]);
    parsed++;
  }
  if (!parsed) t.diagnostic('neither python3 nor xmllint on PATH: only the regex checks ran');
  assert.match(await readFile(path.join(art, 'summary.md'), 'utf8'), /\| *b *\|/);
});

test('exit code: one of ten tests fails is 1, every test runs', async (t) => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 10; i++) files[`.apollo/tests/t${i}.yaml`] = TEST_YAML(`T${i}`);
  const w = await world(t, files, { t3: [failed()] });
  assert.equal(await main(['run'], w.deps), 1, w.stderr.text + w.stdout.text);
  assert.deepEqual((await readSummary(w)).totals, { tests: 10, passed: 9, flaky: 0, failed: 1, errors: 0, skipped: 0, platformSkipped: 0, notFinished: 0 });
  assert.equal(w.released.length, 10);
});

test('exit code: a test stopped by its own cost limit (--max-cost-usd) is a test result, 1', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') });
  // $1 per million input tokens: each of a's planner calls costs $0.02, over the $0.01 cap.
  const tapDecision = { ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } };
  const pricey: FakeStep = { text: JSON.stringify(tapDecision), inputTokens: 20_000 };
  w.deps.llm = (_config, meter, test) => fakeLlm(
    { planner: test.id === 'a' ? [pricey, pricey, done()] : [tap(), done()] },
    { meter, pricing: { [PLANNER_MODEL]: { input: 1, output: 0 } } },
  ).llm;
  assert.equal(await main(['run', '--max-cost-usd', '0.01'], w.deps), 1, w.stderr.text + w.stdout.text);
  const summary = await readSummary(w);
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status, x.reason, x.budgetScope]), [['a', 'error', 'budget', 'test'], ['b', 'passed', null, null]]);
});

test('exit code: --max-run-cost-usd stops the run once spend reaches it; later tests do not start, 4', async (t) => {
  const files: Record<string, string> = {};
  for (const id of ['a', 'b', 'c']) files[`.apollo/tests/${id}.yaml`] = TEST_YAML(id.toUpperCase());
  const w = await world(t, files);
  // $1 per million input tokens: each planner call costs $0.02. a spends $0.04 and passes; the
  // first call of b takes the run to $0.06, over the $0.05 run limit, so b stops and c never starts.
  const tapDecision = { ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } };
  const pricey: FakeStep = { text: JSON.stringify(tapDecision), inputTokens: 20_000 };
  w.deps.llm = (_config, meter) => fakeLlm(
    { planner: [pricey, pricey, done()] },
    { meter, pricing: { [PLANNER_MODEL]: { input: 1, output: 0 } } },
  ).llm;
  assert.equal(await main(['run', '--max-run-cost-usd', '0.05'], w.deps), 4, w.stderr.text + w.stdout.text);
  const summary = await readSummary(w);
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status, x.reason, x.budgetScope]), [['a', 'passed', null, null], ['b', 'error', 'budget', 'run'], ['c', 'skipped', null, null]]);
  // Without the flag the default $20 run limit lets all three pass.
  const w2 = await world(t, files);
  w2.deps.llm = w.deps.llm;
  assert.equal(await main(['run'], w2.deps), 0, w2.stderr.text + w2.stdout.text);
});

test('exit code: a test stopped by its action total (--max-actions) is 1', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { a: [tap(), tap(), tap(), done()] });
  assert.equal(await main(['run', '--max-actions', '1'], w.deps), 1, w.stderr.text + w.stdout.text);
  const [a] = (await readSummary(w)).tests;
  assert.deepEqual([a!.status, a!.reason, a!.budgetScope], ['error', 'budget', 'actions']);
});

test('exit code: no device for one test is an infra error, the others still run, reports are written, 3', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B'), '.apollo/tests/c.yaml': TEST_YAML('C') });
  w.deps.createPool = () => poolWithoutDeviceFor(w, 2);
  assert.equal(await main(['run'], w.deps), 3, w.stderr.text + w.stdout.text);
  const summary = await readSummary(w);
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status, x.reason]), [['a', 'passed', null], ['b', 'error', 'infra'], ['c', 'passed', null]]);
  assert.match(await readFile(path.join(w.root, 'artifacts', 'junit.xml'), 'utf8'), /<testcase name="b"[^>]*>\s*<error/);
});

test('exit code: a failure and an infrastructure error together is 3', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') }, { a: [failed()] });
  w.deps.createPool = () => poolWithoutDeviceFor(w, 2);
  assert.equal(await main(['run'], w.deps), 3, w.stderr.text + w.stdout.text);
  assert.deepEqual((await readSummary(w)).tests.map((x) => x.status), ['failed', 'error']);
});

test('exit code: an empty selection is 2, and nothing is written (a configuration error)', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  w.deps.createPool = () => { throw new Error('no pool expected'); };
  // An empty tests dir.
  await rm(path.join(w.root, '.apollo', 'tests', 'a.yaml'));
  assert.equal(await main(['run'], w.deps), 2, w.stderr.text + w.stdout.text);
  assert.match(w.stderr.text, /^apollo-run run: /m);
  assert.ok(!existsSync(path.join(w.root, 'artifacts')), 'no artifacts dir is created');
  assert.match(w.stdout.text, /^reports: none \(the run did not start, so nothing was written\)$/m);
});

test('retries exhausted: every attempt fails, the last is reported failed with rerun failures, exit 1', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  w.deps.llm = (_config, meter) => fakeLlm({ planner: [failed()] }, { meter }).llm;
  assert.equal(await main(['run', '--retries', '2'], w.deps), 1, w.stderr.text + w.stdout.text);
  assert.equal(w.released.length, 3, 'three attempts, three leases');
  const junit = await readFile(path.join(w.root, 'artifacts', 'junit.xml'), 'utf8');
  assert.equal([...junit.matchAll(/<rerunFailure/g)].length, 2, junit);
  assert.deepEqual((await readSummary(w)).totals, { tests: 1, passed: 0, flaky: 0, failed: 1, errors: 0, skipped: 0, platformSkipped: 0, notFinished: 0 });
});

test('--shards 2 with one free device: every test still runs, one at a time', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B'), '.apollo/tests/c.yaml': TEST_YAML('C') });
  let free = true;
  const waiters: (() => void)[] = [];
  let maxLeased = 0;
  let leased = 0;
  w.deps.createPool = () => ({
    list: async () => [],
    acquire: async () => {
      while (!free) await new Promise<void>((r) => waiters.push(r));
      free = false;
      maxLeased = Math.max(maxLeased, ++leased);
      return new FakeApp(counterApp());
    },
    release: async (d) => { leased--; free = true; w.released.push(d); waiters.shift()?.(); },
  });
  assert.equal(await main(['run', '--shards', '2'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.equal(maxLeased, 1);
  assert.deepEqual((await readSummary(w)).tests.map((x) => [x.id, x.status]), [['a', 'passed'], ['b', 'passed'], ['c', 'passed']]);
});

// ---- device reset (appolo-gmd.2) ----

/** A test's perform that never lands: it waits for its signal, then rejects (the device settles). */
const stuck = (app: FakeApp): void => {
  app.perform = (_a, s) => new Promise((_resolve, reject) => {
    s?.addEventListener('abort', () => { reject(s.reason as Error); }, { once: true });
  });
};

/**
 * A pool of one fake device that logs each lease (`acquire <n>`, 1-based) and release (`release`,
 * `release reset`, then `released` once a reset, which takes 20 ms, is done). `prepare(app, n)` adjusts
 * the n-th lease's driver; `fail(reset)` makes release reject.
 */
function loggingPool(log: string[], prepare: (app: FakeApp, n: number) => void = () => {}, fail?: (reset: boolean) => Error | undefined): CliPool {
  let n = 0;
  return {
    list: async () => [],
    acquire: async () => {
      const app = new FakeApp(counterApp());
      prepare(app, ++n);
      log.push(`acquire ${n}`);
      return app;
    },
    release: async (_d, opts) => {
      log.push(opts?.reset ? 'release reset' : 'release');
      if (opts?.reset) {
        await new Promise((r) => setTimeout(r, 20));
        log.push('released');
      }
      const err = fail?.(opts?.reset ?? false);
      if (err) throw err;
    },
  };
}

test('device reset: a test that stopped part-way resets its device; a pass, a failed verdict or a failed assertion does not', async (t) => {
  const w = await world(t, {
    '.apollo/tests/a.yaml': TEST_YAML('A'),
    '.apollo/tests/b.yaml': TEST_YAML('B'),
    '.apollo/tests/c.yaml': 'name: C\nsteps:\n  - Tap Next\n  - assert: { text_equals: { target: "id:count", value: "Count: 9" } }\n',
    '.apollo/tests/d.yaml': 'name: D\ntimeout_s: 0.1\nsteps:\n  - Tap Next\n',
    '.apollo/tests/e.yaml': TEST_YAML('E'),
  }, { b: [failed()], e: [] });
  w.deps.testOptions = { graceMs: 50, assertionTimeoutMs: 50 };
  const log: string[] = [];
  w.deps.createPool = () => loggingPool(log, (app, n) => { if (n === 4) stuck(app); });
  assert.equal(await main(['run', '--cache', 'off'], w.deps), 3, w.stderr.text + w.stdout.text);
  const summary = await readSummary(w);
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status, x.reason]), [
    ['a', 'passed', null], ['b', 'failed', null], ['c', 'failed', null], ['d', 'error', 'timeout'], ['e', 'error', null],
  ]);
  assert.deepEqual(log.filter((l) => l.startsWith('release ') || l === 'release'), ['release', 'release', 'release', 'release reset', 'release reset']);
  assert.doesNotMatch(w.stderr.text, /warning|problem/);
});

test('device reset: a test cancelled by Ctrl-C resets its device', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  const log: string[] = [];
  w.deps.createPool = () => loggingPool(log, (app) => {
    const perform = app.perform.bind(app);
    app.perform = async (a, s) => { w.signals.emit('SIGINT'); await perform(a, s); };
  });
  assert.equal(await main(['run'], w.deps), 4, w.stderr.text + w.stdout.text);
  assert.match(w.stderr.text, /^apollo-run run: the run was cancelled/m);
  assert.doesNotMatch(w.stdout.text, /run cancelled|exit code/);
  assert.deepEqual(log, ['acquire 1', 'release reset', 'released']);
});

test('SIGHUP cancels the run as Ctrl-C does, and a terminal that sends it again does not force the exit', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  const log: string[] = [];
  let cleaned = false;
  w.deps.createPool = ({ signals }) => loggingPool(log, (app) => {
    const stack = new CleanupStack();
    stack.add('runner', () => { cleaned = true; });
    signals.register(stack);
    const perform = app.perform.bind(app);
    // A closing terminal can send it twice: from the shell, then from the kernel.
    app.perform = async (a, s) => { w.signals.emit('SIGHUP', 'SIGHUP'); w.signals.emit('SIGHUP', 'SIGHUP'); await perform(a, s); };
  });
  assert.equal(await main(['run'], w.deps), 4, w.stderr.text + w.stdout.text);
  assert.ok(cleaned, 'the drivers cleaned up at the signal');
  assert.deepEqual(w.exits, []);
  assert.deepEqual(log, ['acquire 1', 'release reset', 'released']);
});

/** stdout or stderr whose writes fail with `code` once `lost` says so, as Node's streams do: the write returns, and the stream errs afterwards. */
function losableStream(code: string, lost: () => boolean): EventEmitter & { write(text: string): void } {
  return Object.assign(new EventEmitter(), {
    write(this: EventEmitter): void {
      if (lost()) process.nextTick(() => this.emit('error', Object.assign(new Error(`write ${code}`), { code })));
    },
  });
}

const writeError = (code: string): Error => Object.assign(new Error(`write ${code}`), { code });

// A terminal that is gone fails with EIO; a pipe whose reader the same hang-up ended, with EPIPE.
for (const code of ['EIO', 'EPIPE']) {
  test(`a run goes on when a hang-up makes writing its output fail with ${code}`, async (t) => {
    const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
    let hungUp = false;
    const [stdout, stderr] = [losableStream(code, () => hungUp), losableStream(code, () => hungUp)];
    Object.assign(w.deps, { stdout, stderr });
    const log: string[] = [];
    w.deps.createPool = () => loggingPool(log, (app) => {
      const perform = app.perform.bind(app);
      app.perform = async (a, s) => { hungUp = true; w.signals.emit('SIGHUP', 'SIGHUP'); await perform(a, s); };
    });
    assert.equal(await main(['run'], w.deps), 4);
    assert.deepEqual(log, ['acquire 1', 'release reset', 'released']);
    // Any other failure to write still ends the command as before.
    assert.throws(() => stderr.emit('error', writeError('ENOSPC')), /ENOSPC/);
  });
}

// Ctrl-C and a group's SIGTERM reach the whole pipeline, so `| tee` is gone when the notice is written.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`a run goes on when the ${signal} that stops it also ends the reader of its output`, async (t) => {
    const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
    let lost = false;
    const [stdout, stderr] = [losableStream('EPIPE', () => lost), losableStream('EPIPE', () => lost)];
    Object.assign(w.deps, { stdout, stderr });
    const log: string[] = [];
    w.deps.createPool = () => loggingPool(log, (app) => {
      const perform = app.perform.bind(app);
      app.perform = async (a, s) => { lost = true; w.signals.emit(signal, signal); await perform(a, s); };
    });
    assert.equal(await main(['run'], w.deps), 4);
    assert.deepEqual(log, ['acquire 1', 'release reset', 'released']);
  });
}

// `apollo-run run | head -1`: no signal, only a reader that has seen enough.
for (const lostOne of ['stdout', 'stderr'] as const) {
  test(`a run whose ${lostOne} reader leaves without a signal is cancelled and releases its devices`, async (t) => {
    const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') });
    let gone = false;
    const streams = { stdout: losableStream('EPIPE', () => gone && lostOne === 'stdout'), stderr: losableStream('EPIPE', () => gone && lostOne === 'stderr') };
    let said = '';
    const stderr = streams.stderr.write.bind(streams.stderr);
    streams.stderr.write = (text: string): void => { said += text; stderr(text); };
    Object.assign(w.deps, streams);
    const log: string[] = [];
    w.deps.createPool = () => loggingPool(log, (app) => {
      const perform = app.perform.bind(app);
      app.perform = async (a, s) => {
        gone = true;
        streams[lostOne].emit('error', writeError('EPIPE'));
        await perform(a, s);
      };
    });
    assert.equal(await main(['run'], w.deps), 4, said);
    assert.deepEqual(log, ['acquire 1', 'release reset', 'released']);
    assert.equal(said.match(/the reader of its output is gone; cancelling the run/g)?.length, 1, said);
    assert.equal((await readSummary(w)).totals.tests, 2);
    // Any other failure to write still ends the command as before.
    assert.throws(() => streams[lostOne].emit('error', writeError('ENOSPC')), /ENOSPC/);
  });
}

test('a signal after the reader left counts as the first one', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  const stderr = losableStream('EPIPE', () => false);
  let said = '';
  stderr.write = (text: string): void => { said += text; };
  Object.assign(w.deps, { stderr });
  const log: string[] = [];
  w.deps.createPool = () => loggingPool(log, (app) => {
    const perform = app.perform.bind(app);
    app.perform = async (a, s) => {
      // The reader went first: the write fails while the signal still waits for its turn.
      stderr.emit('error', writeError('EPIPE'));
      await new Promise(setImmediate);
      w.signals.emit('SIGINT', 'SIGINT');
      await perform(a, s);
    };
  });
  assert.equal(await main(['run'], w.deps), 4);
  assert.deepEqual(w.exits, [], said);
  assert.doesNotMatch(said, /exiting now/);
  assert.deepEqual(log, ['acquire 1', 'release reset', 'released']);
});

test('a reader that leaves once the run is over changes nothing', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  const [stdout, stderr] = [losableStream('EPIPE', () => true), losableStream('EPIPE', () => false)];
  let said = '';
  stderr.write = (text: string): void => { said += text; };
  Object.assign(w.deps, { stdout, stderr });
  assert.equal(await main(['run', '--json'], w.deps), 0, said);
  // The one write to stdout is the last thing the command does: it fails after that.
  await new Promise(setImmediate);
  assert.doesNotMatch(said, /cancelling/);
});

test('device reset: a timed-out attempt is reset before the retry leases a device', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': 'name: A\ntimeout_s: 0.2\nsteps:\n  - Tap Next\n' });
  const log: string[] = [];
  w.deps.createPool = () => loggingPool(log, (app, n) => { if (n === 1) stuck(app); });
  assert.equal(await main(['run', '--retries', '1'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.deepEqual(log, ['acquire 1', 'release reset', 'released', 'acquire 2', 'release']);
  assert.deepEqual((await readSummary(w)).totals, { tests: 1, passed: 1, flaky: 1, failed: 0, errors: 0, skipped: 0, platformSkipped: 0, notFinished: 0 });
});

test('device reset: a cleanup error on release (AggregateError) is a warning; the run goes on', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') });
  const log: string[] = [];
  w.deps.createPool = () => loggingPool(log, () => {}, () => new AggregateError([new Error('logcat stop failed')], 'dispose fake-1: logcat stop failed'));
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.deepEqual(log, ['acquire 1', 'release', 'acquire 2', 'release']);
  const warnings = w.stderr.text.match(/^warning: releasing device fake-1 after test [ab]: dispose fake-1: logcat stop failed$/gm) ?? [];
  assert.equal(warnings.length, 2, w.stderr.text);
  assert.doesNotMatch(w.stderr.text, /problem/);
});

/**
 * A LocalDevicePool over Android emulators `ids` with fake drivers: a reset of a device in `broken`
 * fails (DeviceResetError). Logs `lease <id>` and `dispose <id>[ reset]`.
 */
async function resettingPool(t: { after(fn: () => Promise<void>): void }, ids: string[], broken: ReadonlySet<string>, log: string[]): Promise<LocalDevicePool> {
  const lockDir = await mkdtemp(path.join(tmpdir(), 'apollo-cli-locks-'));
  t.after(() => rm(lockDir, { recursive: true, force: true }));
  return new LocalDevicePool({
    lockDir,
    discover: async () => ids.map((id): DeviceInfo => ({ id, platform: 'android', kind: 'emulator', name: id, osVersion: '14', state: 'ready' })),
    createDriver: async (device) => {
      const app = new FakeApp(counterApp());
      (app as { device: DeviceInfo }).device = device;
      app.dispose = async (opts?: DisposeOptions) => {
        log.push(`dispose ${device.id}${opts?.reset ? ' reset' : ''}`);
        if (opts?.reset && broken.has(device.id)) throw new DeviceResetError(device.id, 'adb: device offline');
      };
      log.push(`lease ${device.id}`);
      return app;
    },
  });
}

test('device reset: a failed reset quarantines the device with one warning; with no device left, later tests are "not run: no device", naming why', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') }, { a: [] });
  const log: string[] = [];
  const pool = await resettingPool(t, ['emu-1'], new Set(['emu-1']), log);
  w.deps.createPool = () => pool;
  assert.equal(await main(['run', '--cache', 'off'], w.deps), 3, w.stderr.text + w.stdout.text);
  assert.deepEqual(log, ['lease emu-1', 'dispose emu-1 reset'], 'b never gets the quarantined device');
  const warnings = w.stderr.text.match(/^warning: .*$/gm) ?? [];
  assert.deepEqual(warnings, ['warning: device emu-1 is quarantined after test a, later tests do not use it: reset of emu-1 failed: adb: device offline']);
  assert.doesNotMatch(w.stderr.text, /^apollo-run run: /m, 'a quarantine is not a release problem');
  const summary = JSON.parse(await readFile(path.join(w.root, 'artifacts', 'summary.json'), 'utf8')) as { tests: { id: string; status: string; reason: string | null; message: string }[] };
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status, x.reason]), [['a', 'error', null], ['b', 'error', 'infra']]);
  assert.equal(summary.tests[1]!.message, 'not run: no device: every matching device is quarantined: reset of emu-1 failed: adb: device offline');
  assert.deepEqual([...pool.quarantinedDevices().keys()], ['emu-1']);
  // The quarantine is in the reports too (a warning: it does not change the exit code by itself).
  const quarantine = 'device emu-1 is quarantined after test a, later tests do not use it: reset of emu-1 failed: adb: device offline';
  assert.deepEqual((await readSummary(w)).problems, [{ kind: 'device', testId: 'a', message: quarantine, warning: true }]);
  const junit = await readFile(path.join(w.root, 'artifacts', 'junit.xml'), 'utf8');
  assert.match(junit, new RegExp(`<testcase name="a"[^]*?<system-err>warning \\(device\\): ${quarantine.replace(/[.()]/g, '\\$&')}</system-err>\\n {4}</testcase>`));
});

test('device reset: an action limit, a teardown that stopped part-way and a runner error reset the device', async (t) => {
  // --max-actions 1 with two taps: the action limit stops the test part-way.
  const limited = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { a: [tap(), tap(), done()] });
  const limitedLog: string[] = [];
  limited.deps.createPool = () => loggingPool(limitedLog);
  assert.equal(await main(['run', '--cache', 'off', '--max-actions', '1'], limited.deps), 1, limited.stderr.text + limited.stdout.text);
  assert.deepEqual((await readSummary(limited)).tests.map((x) => [x.id, x.status, x.reason, x.budgetScope]), [['a', 'error', 'budget', 'actions']]);
  assert.deepEqual(limitedLog, ['acquire 1', 'release reset', 'released']);

  // The test passes, then teardown's planner has no reply: teardown stopped part-way (the verdict stands).
  const td = await world(t, { '.apollo/tests/a.yaml': `${TEST_YAML('A')}teardown:\n  - Tap Next\n` }, { a: [tap(), done()] });
  const tdLog: string[] = [];
  td.deps.createPool = () => loggingPool(tdLog);
  assert.equal(await main(['run', '--cache', 'off'], td.deps), 0, td.stderr.text + td.stdout.text);
  assert.deepEqual(tdLog, ['acquire 1', 'release reset', 'released']);

  // A runner error (an invalid assertion timeout throws in runTest): the device is reset before main rejects.
  const bug = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  bug.deps.testOptions = { graceMs: 50, assertionTimeoutMs: -1 };
  const bugLog: string[] = [];
  bug.deps.createPool = () => loggingPool(bugLog);
  await assert.rejects(main(['run', '--cache', 'off'], bug.deps), RangeError);
  assert.deepEqual(bugLog, ['acquire 1', 'release reset', 'released']);
});

test('device reset: --shards 2 on one device whose reset fails: the waiting worker gets "not run: no device", naming why', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') }, { a: [] });
  const log: string[] = [];
  const pool = await resettingPool(t, ['emu-1'], new Set(['emu-1']), log);
  // a's planner waits until b's acquire is waiting for the one device, then errors (no reply): a reset.
  // The second acquire (b's) starts once the first (a's) has its lease.
  let waiting!: () => void;
  const bWaits = new Promise<void>((r) => { waiting = r; });
  const acquire = pool.acquire.bind(pool);
  let first: Promise<Driver> | undefined;
  pool.acquire = async (filter, signal) => {
    if (!first) return (first = acquire(filter, signal));
    await first.catch(() => {});
    const second = acquire(filter, signal);
    setTimeout(waiting, 50); // b is in the pool's wait by then
    return second;
  };
  w.deps.llm = (_config, meter, test) => {
    const { llm } = fakeLlm({ planner: [] }, { meter });
    if (test.id === 'a') {
      const original = llm.generateStructured.bind(llm);
      llm.generateStructured = (async (opts: Parameters<typeof original>[0]) => { await bWaits; return original(opts); }) as typeof original;
    }
    return llm;
  };
  w.deps.createPool = () => pool;
  assert.equal(await main(['run', '--cache', 'off', '--shards', '2'], w.deps), 3, w.stderr.text + w.stdout.text);
  assert.deepEqual(log, ['lease emu-1', 'dispose emu-1 reset'], 'b never got the device');
  const summary = await readSummary(w) as SummaryJson & { tests: { message: string }[] };
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status, x.reason]), [['a', 'error', null], ['b', 'error', 'infra']]);
  assert.equal(summary.tests[1]!.message, 'not run: no device: every matching device is quarantined: reset of emu-1 failed: adb: device offline');
  assert.deepEqual(summary.problems.map((p) => [p.kind, p.testId, p.warning]), [['device', 'a', true]]);
  assert.equal((w.stderr.text.match(/^warning: device emu-1 is quarantined after test a/gm) ?? []).length, 1, w.stderr.text);
});

test('device reset: after a quarantine, later tests run on the devices that are left', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B'), '.apollo/tests/c.yaml': TEST_YAML('C') }, { a: [] });
  const log: string[] = [];
  const pool = await resettingPool(t, ['emu-1', 'emu-2'], new Set(['emu-1']), log);
  w.deps.createPool = () => pool;
  assert.equal(await main(['run'], w.deps), 3, w.stderr.text + w.stdout.text);
  assert.deepEqual(log, ['lease emu-1', 'dispose emu-1 reset', 'lease emu-2', 'dispose emu-2', 'lease emu-2', 'dispose emu-2']);
  assert.equal((w.stderr.text.match(/^warning: device emu-1 is quarantined after test a/gm) ?? []).length, 1, w.stderr.text);
  assert.deepEqual((await readSummary(w)).tests.map((x) => [x.id, x.status]), [['a', 'error'], ['b', 'passed'], ['c', 'passed']]);
});

// ---- --allow: the live agent's opt-ins (appolo-va1.10) ----

const VALID_ALLOW = 'clear-state, device-settings, biometrics, deep-links, set-permissions, leave-app, other-apps, network-faults, ios-network-capture';

test('parseRunArgs: --allow takes comma-separated names; repeats merge; an unknown or empty name is a usage error', () => {
  assert.deepEqual(parseRunArgs(['--allow', 'biometrics,clear-state', '--allow', 'device-settings', '--allow', 'clear-state']).allow, ['clear-state', 'device-settings', 'biometrics']);
  assert.deepEqual(parseRunArgs(['--allow=leave-app, deep-links ,set-permissions']).allow, ['deep-links', 'set-permissions', 'leave-app']);
  assert.equal('allow' in parseRunArgs([]), false, 'absent unless given');
  assert.throws(() => parseRunArgs(['--allow', 'clear-state,clearstate']), { name: 'UsageError', message: `--allow: unknown name "clearstate"; valid names: ${VALID_ALLOW}` });
  for (const bad of ['', 'clear-state,', ',biometrics', 'all', 'allowClearState']) {
    assert.throws(() => parseRunArgs(['--allow', bad]), { name: 'UsageError', message: new RegExp(`^--allow: (unknown|empty) name .*; valid names: ${VALID_ALLOW}$`) }, `"${bad}"`);
  }
  assert.throws(() => parseRunArgs(['--allow']), { name: 'UsageError' });
  assert.match(RUN_USAGE, /--allow <list>/);
  for (const name of VALID_ALLOW.split(', ')) assert.ok(RUN_USAGE.includes(name), `the help lists ${name}`);
});

test('allowPolicy: each name sets its ActionPolicy opt-in', () => {
  assert.deepEqual(allowPolicy(['clear-state', 'device-settings', 'biometrics', 'deep-links', 'set-permissions', 'leave-app']), {
    allowClearState: true, allowDeviceSettings: true, allowBiometrics: true, allowDeepLinks: true, allowSetPermissions: true, allowLeaveApp: true,
  });
  assert.deepEqual(allowPolicy([]), {});
  // other-apps is host mode's (a session's app); a run's apps are its env's, so it sets no policy field.
  assert.deepEqual(allowPolicy(['other-apps']), {});
  assert.deepEqual(parseAllow(['other-apps,leave-app'], 'x'), ['leave-app', 'other-apps']);
});

test('loadAllowConfig: only the user-level config outside the workspace grants opt-ins; the workspace config never does', async (t) => {
  const w = await world(t, {});
  const wsConfig = path.join(w.root, 'apollo.config.yaml');
  const workspace = workspaceAt(w.root, {}, wsConfig);
  const userConfigPath = defaultUserConfigPath({}, w.home)!;
  await mkdir(path.dirname(userConfigPath), { recursive: true });
  assert.deepEqual(await loadAllowConfig({ userConfigPath, workspace }), { names: [], ignored: [] }, 'no file');

  await writeFile(userConfigPath, 'allow: [biometrics, clear-state]\n');
  assert.deepEqual(await loadAllowConfig({ userConfigPath, workspace }), { names: ['clear-state', 'biometrics'], ignored: [] });
  await writeFile(userConfigPath, 'allow: device-settings,clear-state\nmodels:\n  default: openai/gpt-x\n');
  assert.deepEqual((await loadAllowConfig({ userConfigPath, workspace })).names, ['clear-state', 'device-settings']);
  // A user config without models: is the models config, less its allow: key.
  await writeFile(userConfigPath, 'default: openai/gpt-x\nallow: [clear-state]\n');
  const models = await loadModelsConfig({ userConfigPath, workspace, env: {}, cwd: w.root });
  assert.deepEqual([models.source.kind, models.source.trusted, models.config.default], ['user', true, 'openai/gpt-x']);

  await writeFile(userConfigPath, 'allow: [clear-state, wipe]\n');
  await assert.rejects(loadAllowConfig({ userConfigPath, workspace }), { message: `${userConfigPath}: allow: unknown name "wipe"; valid names: ${VALID_ALLOW}` });
  await writeFile(userConfigPath, 'allow: { clear-state: true }\n');
  await assert.rejects(loadAllowConfig({ userConfigPath, workspace }), /allow: must be a list of names or a comma-separated string/);

  // The workspace config arrives through pull requests: its allow: grants nothing, with a warning.
  await rm(userConfigPath);
  await writeFile(wsConfig, 'allow: [clear-state, biometrics]\n');
  assert.deepEqual(await loadAllowConfig({ userConfigPath, workspace }), {
    names: [], ignored: [`${wsConfig}: allow: is ignored: the workspace config is untrusted; use the user-level config (apollo-run run also takes --allow)`],
  });

  // Nor does a user-level config inside the workspace (HOME in the checkout), or one that links into it.
  const inside = defaultUserConfigPath({}, path.join(w.root, 'home'))!;
  await mkdir(path.dirname(inside), { recursive: true });
  await writeFile(inside, 'allow: [clear-state]\n');
  await rm(wsConfig);
  assert.deepEqual(await loadAllowConfig({ userConfigPath: inside, workspace }), {
    names: [], ignored: [`${inside}: allow: is ignored: this user-level config is inside the workspace or its git checkout, so it is untrusted; move it outside the checkout (apollo-run run also takes --allow)`],
  });
  const link = path.join(w.home, 'xdg', 'apollo', 'config.yaml');
  await mkdir(path.dirname(link), { recursive: true });
  await symlink(inside, link);
  const viaLink = await loadAllowConfig({ userConfigPath: link, workspace });
  assert.deepEqual([viaLink.names, viaLink.ignored.length], [[], 1]);

  // No workspace (its config does not load): judged from where it would be loaded from, never trusted by default.
  await writeFile(wsConfig, 'paths: 5\n');
  const from = { cwd: w.root, home: w.home };
  assert.deepEqual(await loadAllowConfig({ userConfigPath: inside }), {
    names: [], ignored: [`${inside}: allow: is ignored: no workspace was loaded and where to look for one is unknown, so whether this user-level config is inside a checkout cannot be checked`],
  });
  const fromRoot = await loadAllowConfig({ userConfigPath: inside, from });
  assert.deepEqual(fromRoot.names, []);
  assert.match(fromRoot.ignored[0] ?? '', /allow: is ignored: no workspace loaded, and this user-level config is inside the directory it would be loaded from/);
  const insideModels = await loadModelsConfig({ userConfigPath: inside, env: {}, cwd: w.root, home: w.home });
  assert.deepEqual([insideModels.source.kind, insideModels.source.trusted], ['user', false]);
  await writeFile(userConfigPath, 'allow: [clear-state]\n');
  assert.deepEqual(await loadAllowConfig({ userConfigPath, from }), { names: ['clear-state'], ignored: [] }, 'outside the checkout: the user\'s');
  assert.equal((await loadModelsConfig({ userConfigPath, env: {}, cwd: w.root, home: w.home })).source.trusted, true);
});

test('loadAllowConfig without a workspace: a user config in the cwd\'s git checkout (no apollo files) grants nothing; outside it, it does', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-trust-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A git checkout with no .apollo/ and no apollo.config.yaml: no workspace is found from it, so
  // only its checkout (the cwd's) says the user config is in it. HOME is inside the checkout.
  const checkout = path.join(dir, 'checkout');
  await mkdir(path.join(checkout, '.git'), { recursive: true });
  await mkdir(path.join(checkout, 'src'), { recursive: true });
  const config = 'allow: [clear-state, other-apps]\nmodels:\n  default: openai/gpt-x\n';
  const inside = defaultUserConfigPath({}, path.join(checkout, 'home'))!;
  await mkdir(path.dirname(inside), { recursive: true });
  await writeFile(inside, config);
  for (const cwd of [checkout, path.join(checkout, 'src')]) {
    const from = { cwd, home: path.join(checkout, 'home') };
    assert.deepEqual(await loadAllowConfig({ userConfigPath: inside, from }), {
      names: [],
      ignored: [`${inside}: allow: is ignored: no workspace loaded, and this user-level config is inside the directory it would be loaded from or the git checkout of ${cwd}, so it is untrusted; move it outside the checkout (apollo-run run also takes --allow)`],
    }, cwd);
    const models = await loadModelsConfig({ userConfigPath: inside, env: {}, cwd, home: from.home });
    assert.deepEqual([models.source.kind, models.source.trusted], ['user', false]);
  }
  // The same config outside the checkout is the user's: granted, and its models config trusted.
  const home = path.join(dir, 'home');
  const outside = defaultUserConfigPath({}, home)!;
  await mkdir(path.dirname(outside), { recursive: true });
  await writeFile(outside, config);
  assert.deepEqual(await loadAllowConfig({ userConfigPath: outside, from: { cwd: checkout, home } }), { names: ['clear-state', 'other-apps'], ignored: [] });
  assert.equal((await loadModelsConfig({ userConfigPath: outside, env: {}, cwd: checkout, home })).source.trusted, true);
});

test('loadAllowConfig: a home that is part of a workspace (a copy of a checkout without .git: .apollo/ with tests, apollo.config.yaml, or a marker above it) is not trusted, whatever the cwd; ~/.apollo/ with user state alone is', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-trust-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A container image built from the repository without .git, whose HOME is the repository: its
  // .apollo/ is no workspace there (it is in the home directory), so nothing else marks it.
  const image = path.join(dir, 'image');
  await mkdir(path.join(image, '.apollo', 'tests'), { recursive: true });
  await writeFile(path.join(image, '.apollo', 'tests', 'login.yaml'), 'name: Login\nsteps:\n  - Sign in\n');
  const userConfigPath = defaultUserConfigPath({}, image)!;
  await mkdir(path.dirname(userConfigPath), { recursive: true });
  await writeFile(userConfigPath, 'allow: [clear-state, other-apps]\nmodels:\n  default: openai/gpt-x\n');
  const whyOf = (file: string) => `${file}: allow: is ignored: this user-level config is in a home directory that is part of a workspace (apollo.config.yaml, or .apollo/ with tests, flows, env or suites, in it or above it: a copy of a checkout, such as a container whose HOME is the repository), so it is untrusted; set XDG_CONFIG_HOME outside it (apollo-run run also takes --allow)`;
  const why = whyOf(userConfigPath);
  assert.deepEqual(await loadAllowConfig({ userConfigPath, from: { cwd: image, home: image } }), { names: [], ignored: [why] });
  assert.equal((await loadModelsConfig({ userConfigPath, env: {}, cwd: image, home: image })).source.trusted, false);
  // Also when a workspace loads elsewhere (a project below that home).
  const project = path.join(image, 'app');
  await mkdir(path.join(project, '.apollo'), { recursive: true });
  const workspace = workspaceAt(project);
  assert.deepEqual(await loadAllowConfig({ userConfigPath, workspace, from: { cwd: project, home: image } }), { names: [], ignored: [why] });
  assert.equal((await loadModelsConfig({ userConfigPath, workspace, env: {}, cwd: project, home: image })).source.trusted, false);

  // A real home: ~/.apollo/ holds the installer's backups, no workspace directory. Trusted.
  const real = path.join(dir, 'real');
  await mkdir(path.join(real, '.apollo', 'backups'), { recursive: true });
  const own = defaultUserConfigPath({}, real)!;
  await mkdir(path.dirname(own), { recursive: true });
  await writeFile(own, 'allow: [clear-state]\n');
  assert.deepEqual(await loadAllowConfig({ userConfigPath: own, from: { cwd: real, home: real } }), { names: ['clear-state'], ignored: [] });
  assert.equal((await loadModelsConfig({ userConfigPath: own, env: {}, cwd: real, home: real })).source.trusted, true);
  // Started from outside the home (an MCP client's cwd is often /), so nothing is found from the cwd.
  assert.deepEqual(await loadAllowConfig({ userConfigPath: own, from: { cwd: path.parse(dir).root, home: real } }), { names: ['clear-state'], ignored: [] });

  // A copy marked by apollo.config.yaml alone (its tests elsewhere), started from outside the home.
  const configured = path.join(dir, 'configured');
  await mkdir(path.join(configured, 'e2e'), { recursive: true });
  await writeFile(path.join(configured, 'apollo.config.yaml'), 'paths:\n  tests: e2e\n');
  const configuredUser = defaultUserConfigPath({}, configured)!;
  await mkdir(path.dirname(configuredUser), { recursive: true });
  await writeFile(configuredUser, 'allow: [clear-state, other-apps]\n');
  const outside = path.parse(dir).root;
  assert.deepEqual(await loadAllowConfig({ userConfigPath: configuredUser, from: { cwd: outside, home: configured } }), { names: [], ignored: [whyOf(configuredUser)] });
  assert.equal((await loadModelsConfig({ userConfigPath: configuredUser, env: {}, cwd: outside, home: configured })).source.trusted, false);

  // A home inside a copy of a checkout (HOME=/app/home, /app/.apollo/tests, no .git), from outside it.
  const app = path.join(dir, 'app');
  await mkdir(path.join(app, '.apollo', 'tests'), { recursive: true });
  const nestedHome = path.join(app, 'home');
  const nestedUser = defaultUserConfigPath({}, nestedHome)!;
  await mkdir(path.dirname(nestedUser), { recursive: true });
  await writeFile(nestedUser, 'allow: [clear-state]\n');
  assert.deepEqual(await loadAllowConfig({ userConfigPath: nestedUser, from: { cwd: outside, home: nestedHome } }), { names: [], ignored: [whyOf(nestedUser)] });
  assert.equal((await loadModelsConfig({ userConfigPath: nestedUser, env: {}, cwd: outside, home: nestedHome })).source.trusted, false);
});

/** An Android workspace whose one test relaunches the app with clearState. */
const CLEAR_STATE_FILES = {
  '.apollo/env/dev.yaml': `app:\n  android: ${SHOP_APP}\n`,
  '.apollo/tests/fresh.yaml': 'name: Fresh\nsteps:\n  - Relaunch the app from a fresh start\n',
};

/** Runs `apollo-run run --cache off ...args` on CLEAR_STATE_FILES (plus `files`); returns the world and the clearState launches the device saw. */
async function runClearState(t: { after(fn: () => Promise<void>): void }, args: string[], files: Record<string, string> = {}, userConfig?: string) {
  const w = await world(t, { ...CLEAR_STATE_FILES, ...files }, { fresh: [relaunchFresh(), done()] });
  if (userConfig !== undefined) {
    const file = defaultUserConfigPath({}, w.home)!;
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, userConfig);
  }
  const apps: FakeApp[] = [];
  w.deps.createPool = () => ({
    list: async () => [],
    acquire: async () => { const app = new FakeApp(counterApp()); apps.push(app); return app; },
    release: async () => {},
  });
  const code = await main(['run', '--cache', 'off', ...args], w.deps);
  const cleared = apps.flatMap((a) => a.performed).filter((a) => a.type === 'launch_app' && a.clearState).length;
  // A configuration error (an invalid allow:) writes no summary.
  const summary = existsSync(path.join(w.root, 'artifacts', 'summary.json'))
    ? await readSummary(w) as SummaryJson & { tests: { message: string | null }[] }
    : undefined;
  return { w, code, cleared, test: summary?.tests[0] };
}

test('--allow clear-state: a launch_app clearState step is refused without it and runs with it', async (t) => {
  const refused = await runClearState(t, []);
  assert.equal(refused.code, 3, refused.w.stderr.text + refused.w.stdout.text);
  assert.equal(refused.cleared, 0, 'the policy refused it before the device saw it');
  assert.equal(refused.test?.status, 'error');
  assert.match(refused.test?.message ?? '', /launch_app with clearState is not allowed/);
  assert.doesNotMatch(refused.w.stdout.text, /^allow:/m);

  const allowed = await runClearState(t, ['--allow', 'clear-state']);
  assert.equal(allowed.code, 0, allowed.w.stderr.text + allowed.w.stdout.text);
  assert.equal(allowed.cleared, 1);
  assert.match(allowed.w.stdout.text, /^allow: clear-state$/m);

  // Another opt-in does not grant this one.
  const other = await runClearState(t, ['--allow', 'biometrics,device-settings']);
  assert.equal(other.code, 3);
  assert.equal(other.cleared, 0);
  assert.match(other.w.stdout.text, /^allow: device-settings, biometrics$/m);
});

test('allow: the user-level config grants clearState (merged with --allow); the workspace config cannot', async (t) => {
  const user = await runClearState(t, ['--allow', 'biometrics'], {}, 'allow: [clear-state]\n');
  assert.equal(user.code, 0, user.w.stderr.text + user.w.stdout.text);
  assert.equal(user.cleared, 1);
  assert.match(user.w.stdout.text, /^allow: clear-state, biometrics$/m);

  const ws = await runClearState(t, [], { 'apollo.config.yaml': 'allow: [clear-state]\n' });
  assert.equal(ws.code, 3, ws.w.stderr.text + ws.w.stdout.text);
  assert.equal(ws.cleared, 0);
  assert.match(ws.test?.message ?? '', /launch_app with clearState is not allowed/);
  assert.match(ws.w.stderr.text, /^warning: .*apollo\.config\.yaml: allow: is ignored: the workspace config is untrusted; use the user-level config \(apollo-run run also takes --allow\)$/m);

  // An invalid allow: in the user-level config is a config problem: nothing runs.
  const bad = await runClearState(t, [], {}, 'allow: [clear-state, everything]\n');
  assert.equal(bad.code, 2);
  assert.equal(bad.test, undefined, 'no test ran');
  assert.match(bad.w.stderr.text, /apollo-run run: .*allow: unknown name "everything"; valid names: /);
});

test('allow: in a --models file is ignored with a warning, with or without a models: section', async (t) => {
  // A whole-file config (no models:) with allow: loads as models config; allow: grants nothing.
  for (const body of ['allow: [clear-state]\ndefault: openai/gpt-x\n', 'allow: [clear-state]\nmodels:\n  default: openai/gpt-x\n']) {
    const w = await world(t, CLEAR_STATE_FILES, { fresh: [relaunchFresh(), done()] });
    const models = path.join(w.home, 'models.yaml');
    const apps: FakeApp[] = [];
    w.deps.createPool = () => ({
      list: async () => [],
      acquire: async () => { const app = new FakeApp(counterApp()); apps.push(app); return app; },
      release: async () => {},
    });
    await writeFile(models, body);
    assert.equal(await main(['run', '--cache', 'off', '--models', models], w.deps), 3, w.stderr.text + w.stdout.text);
    assert.match(w.stdout.text, new RegExp(`^models: ${models.replace(/[.]/g, '\\.')} \\(flag, trusted\\)$`, 'm'), 'the file loads as models config');
    assert.doesNotMatch(w.stderr.text, /Unrecognized key|apollo-run run: .*allow:/);
    assert.match(w.stderr.text, new RegExp(`^warning: ${models.replace(/[.]/g, '\\.')}: allow: is ignored in a --models file; use --allow or the user-level config$`, 'm'));
    assert.doesNotMatch(w.stdout.text, /^allow:/m, 'nothing granted');
    assert.equal(apps.flatMap((a) => a.performed).filter((a) => a.type === 'launch_app' && a.clearState).length, 0);
    assert.equal((await loadModelsConfig({ flagPath: models, env: {}, cwd: w.root })).config.default, 'openai/gpt-x');
  }
});

test('trust: a user-level config anywhere in the git checkout that holds the workspace is untrusted (allow: and models)', async (t) => {
  const w = await world(t, {});
  // The checkout is the world's dir: proj/ (the workspace) and home/ are both in it.
  const checkout = path.dirname(w.root);
  await mkdir(path.join(checkout, '.git'));
  const workspace = workspaceAt(w.root, {});
  const env = { OPENAI_API_KEY: 'sk-real' };
  for (const userConfigPath of [defaultUserConfigPath({}, w.home)!, defaultUserConfigPath({ XDG_CONFIG_HOME: path.join(checkout, 'xdg') }, w.home)!]) {
    await mkdir(path.dirname(userConfigPath), { recursive: true });
    await writeFile(userConfigPath, 'allow: [clear-state]\ndefault: openai/gpt-x\nproviders:\n  openai: { api_key_env: MY_PROXY_KEY }\n');
    assert.deepEqual(await loadAllowConfig({ userConfigPath, workspace }), {
      names: [], ignored: [`${userConfigPath}: allow: is ignored: this user-level config is inside the workspace or its git checkout, so it is untrusted; move it outside the checkout (apollo-run run also takes --allow)`],
    });
    await assert.rejects(loadModelsConfig({ userConfigPath, workspace, env, cwd: w.root }), /untrusted/, 'the models config is untrusted too');
  }
  // Through main, with HOME in the checkout: untrusted models, the allow: ignored with a warning.
  await writeFile(defaultUserConfigPath({}, w.home)!, 'allow: [clear-state]\ndefault: openai/gpt-x\n');
  await main(['run'], w.deps);
  assert.match(w.stdout.text, /\(user, untrusted\)/);
  assert.match(w.stderr.text, /^warning: .*allow: is ignored: this user-level config is inside the workspace or its git checkout/m);
  // A worktree's .git is a file: the same.
  await rm(path.join(checkout, '.git'), { recursive: true });
  await writeFile(path.join(checkout, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
  assert.equal((await loadAllowConfig({ userConfigPath: defaultUserConfigPath({}, w.home)!, workspace })).names.length, 0);
  // Outside any checkout, the same file is the user's.
  await rm(path.join(checkout, '.git'));
  assert.deepEqual((await loadAllowConfig({ userConfigPath: defaultUserConfigPath({}, w.home)!, workspace })).names, ['clear-state']);
});

test('trust: a user-level config reached through a directory symlink into the workspace is untrusted', async (t) => {
  const w = await world(t, {});
  const workspace = workspaceAt(w.root, {});
  // XDG_CONFIG_HOME is outside the workspace, but its apollo/ dir is a symlink to a workspace dir.
  const inside = path.join(w.root, 'cfg');
  await mkdir(inside, { recursive: true });
  await writeFile(path.join(inside, 'config.yaml'), 'allow: [clear-state]\ndefault: openai/gpt-x\n');
  const xdg = path.join(w.home, 'xdg');
  await mkdir(xdg, { recursive: true });
  await symlink(inside, path.join(xdg, 'apollo'), 'dir');
  const userConfigPath = defaultUserConfigPath({ XDG_CONFIG_HOME: xdg }, w.home)!;
  assert.equal(userConfigPath, path.join(xdg, 'apollo', 'config.yaml'));
  const allow = await loadAllowConfig({ userConfigPath, workspace });
  assert.deepEqual([allow.names, allow.ignored.length], [[], 1]);
  assert.equal((await loadModelsConfig({ userConfigPath, workspace, env: {}, cwd: w.root })).source.trusted, false);
  w.deps.env = { XDG_CONFIG_HOME: xdg };
  await main(['run'], w.deps);
  assert.match(w.stdout.text, /\(user, untrusted\)/);
  assert.match(w.stderr.text, /allow: is ignored: this user-level config is inside the workspace or its git checkout/);
});

test('usage errors exit 2 with a message; --help exits 0', async () => {
  const out = new Capture();
  const err = new Capture();
  assert.equal(await main(['run', '--profile', 'max'], { stdout: out, stderr: err }), 2);
  assert.match(err.text, /--profile must be one of flash, pro/);
  assert.equal(await main(['frobnicate'], { stdout: out, stderr: err }), 2);
  assert.match(err.text, /unknown command "frobnicate"/);
  assert.equal(await main([], { stdout: out, stderr: err }), 2);
  assert.equal(await main(['--help'], { stdout: out, stderr: err }), 0);
  assert.equal(await main(['run', '--help'], { stdout: out, stderr: err }), 0);
  assert.match(out.text, /apollo-run <command>/);
});

test('--version prints the package version and exits 0', async () => {
  const out = new Capture();
  const err = new Capture();
  assert.equal(await main(['--version'], { stdout: out, stderr: err }), 0);
  assert.match(out.text, /^\d+\.\d+\.\d+\S*\n$/);
  assert.equal(err.text, '');
});

test('a passing run exits 0, writes reports and per-test events, and prints the budget summary', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') });
  const code = await main(['run', '--artifacts', 'out'], w.deps);
  assert.equal(code, 0, w.stderr.text + w.stdout.text);
  const art = path.join(w.root, 'out');
  const summary = JSON.parse(await readFile(path.join(art, 'summary.json'), 'utf8')) as { totals: { passed: number }; tests: { artifacts: string[] }[] };
  assert.equal(summary.totals.passed, 2);
  assert.ok(summary.tests[0]!.artifacts.includes('out/tests/a/events.jsonl'), JSON.stringify(summary.tests[0]!.artifacts));
  const lines = (await readFile(path.join(art, 'tests', 'a', 'events.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as { type: string });
  assert.equal(lines.at(-1)!.type, 'result');
  assert.ok(lines.some((l) => l.type === 'step-start'));
  const files = await readdir(path.join(art, 'tests', 'a'));
  assert.ok(files.some((f) => /^screenshot-\d{4}\.png$/.test(f)), 'screenshots are written as files');
  assert.doesNotMatch(await readFile(path.join(art, 'tests', 'a', 'events.jsonl'), 'utf8'), /"0":137/, 'no raw screenshot bytes in the jsonl');
  assert.match(w.stdout.text, /^run {2}\$/m);
  assert.match(w.stdout.text, /junit\.xml/);
  assert.equal(w.released.length, 2);
});

test('replay cache: a passing test is recorded under .apollo/cache; --cache off writes nothing; --cache update rewrites', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') });
  // Fresh scripts on every run (a fake script is used up): a passes, b fails.
  w.deps.llm = (_config, meter, test) => fakeLlm({ planner: test.id === 'b' ? [failed()] : [tap(), done()] }, { meter }).llm;
  const cacheDir = path.join(w.root, '.apollo', 'cache');
  assert.equal(await main(['run', '--cache', 'off'], w.deps), 1);
  await assert.rejects(readdir(cacheDir), { code: 'ENOENT' });
  assert.equal(await main(['run'], w.deps), 1, w.stderr.text + w.stdout.text);
  const files = await readdir(cacheDir);
  assert.equal(files.length, 1, 'only the passing test is recorded');
  assert.match(files[0]!, /^a-[0-9a-f]{12}\.android\.json$/);
  const file = JSON.parse(await readFile(path.join(cacheDir, files[0]!), 'utf8')) as { testId: string; appVersion: string; steps: { index: number }[] };
  assert.equal(file.testId, 'a');
  assert.equal(file.appVersion, 'unknown');
  assert.deepEqual(file.steps.map((s) => s.index), [0]);
  // Entries with no build hash are never read, so the store's "not tied to an app version" warning would mislead.
  assert.doesNotMatch(w.stderr.text, /not tied to an app version/);
  assert.match(w.stderr.text, /warning: replay cache: not read for android \(no app_file\.android\)/);
  assert.equal(await main(['run', '--cache', 'update'], w.deps), 1, w.stderr.text + w.stdout.text);
  assert.deepEqual(await readdir(cacheDir), files);
});

test('replay cache: a second run replays the passing test with no model calls and prints the counts', async (t) => {
  const w = await world(t, {
    '.apollo/tests/a.yaml': TEST_YAML('A'),
    '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\napp_file:\n  android: ../../build/app.apk\n',
    'build/app.apk': 'apk build 1',
  });
  let calls = 0;
  w.deps.llm = (_config, meter) => {
    const fake = fakeLlm({ planner: [tap(), done()] }, { meter });
    const generateStructured: typeof fake.llm.generateStructured = (...args) => { calls++; return fake.llm.generateStructured(...args); };
    return { generateStructured };
  };
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.ok(calls > 0);
  assert.match(w.stdout.text, /^ {2}cache {2}0 replayed {2}1 live {2}0 healed$/m);
  calls = 0;
  w.stdout.text = '';
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.equal(calls, 0, 'the second run makes no model call');
  assert.match(w.stdout.text, /^ {2}cache {2}1 replayed {2}0 live {2}0 healed$/m);
  assert.match(w.stdout.text, /^cache {2}1 steps replayed {2}0 live {2}0 healed$/m);
  assert.doesNotMatch(w.stderr.text, /not read for/);
  // --cache update never reads: the step runs live again.
  assert.equal(await main(['run', '--cache', 'update'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.ok(calls > 0);
  // A new build (other bytes in app_file) misses: its hash is in the key.
  await writeFile(path.join(w.root, 'build', 'app.apk'), 'apk build 2');
  calls = 0;
  w.stdout.text = '';
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.ok(calls > 0, 'the new build ran live');
  assert.match(w.stdout.text, /^ {2}cache {2}0 replayed {2}1 live {2}0 healed$/m);
});

test('replay cache: with no app_file the cache is written but never read, with one warning saying how to enable it', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') });
  let calls = 0;
  w.deps.llm = (_config, meter) => {
    const fake = fakeLlm({ planner: [tap(), done()] }, { meter });
    const generateStructured: typeof fake.llm.generateStructured = (...args) => { calls++; return fake.llm.generateStructured(...args); };
    return { generateStructured };
  };
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.equal((await readdir(path.join(w.root, '.apollo', 'cache'))).length, 2, 'recorded');
  calls = 0;
  w.stderr.text = '';
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.ok(calls > 0, 'not replayed');
  assert.doesNotMatch(w.stdout.text, /replayed/);
  const warnings = w.stderr.text.match(/replay cache: not read for/g) ?? [];
  assert.equal(warnings.length, 1, w.stderr.text);
  // Only the platform the tests ran on (android devices) is named; ios was never used.
  assert.match(w.stderr.text, /not read for android \(no app_file\.android\); steps are still recorded, but steps recorded without app_file are not reused once app_file\.android is set\. Set app_file\.android in the env file/);
  assert.doesNotMatch(w.stderr.text, /ios/);
  // A missing build file is no pin either; an unused platform's app_file is never read (hashed lazily).
  await mkdir(path.join(w.root, '.apollo', 'env'), { recursive: true });
  await writeFile(path.join(w.root, '.apollo', 'env', 'dev.yaml'), 'app_file:\n  android: nope.apk\n  ios: missing.ipa\n');
  w.stderr.text = '';
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.match(w.stderr.text, /not read for android \(app_file\.android could not be read: .*ENOENT/);
  assert.equal((w.stderr.text.match(/replay cache: not read for/g) ?? []).length, 1, 'hashed once for both tests');
  assert.doesNotMatch(w.stderr.text, /ios|missing\.ipa/);
});

test('hashAppBuild: a file hashes its bytes; an .app directory hashes its files and their paths', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-hash-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, 'a.apk'), 'abc');
  assert.equal(await hashAppBuild(path.join(dir, 'a.apk')), createHash('sha256').update('abc').digest('hex'));
  const app = path.join(dir, 'My.app');
  await mkdir(path.join(app, 'sub'), { recursive: true });
  await writeFile(path.join(app, 'Info.plist'), 'x');
  await writeFile(path.join(app, 'sub', 'bin'), 'y');
  const h1 = await hashAppBuild(app);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(await hashAppBuild(app), h1, 'stable');
  await writeFile(path.join(app, 'sub', 'bin'), 'z');
  assert.notEqual(await hashAppBuild(app), h1, 'content counts');
  await rm(path.join(app, 'sub', 'bin'));
  await writeFile(path.join(app, 'bin'), 'z');
  const moved = await hashAppBuild(app);
  await rm(path.join(app, 'bin'));
  await writeFile(path.join(app, 'sub', 'bin'), 'z');
  assert.notEqual(await hashAppBuild(app), moved, 'paths count');
  await symlink(path.join(dir, 'a.apk'), path.join(app, 'link'));
  await assert.rejects(hashAppBuild(app), /symbolic link/);
});

test('replay cache: the recorder\'s warnings reach stderr (a device that reports no screen size records nothing)', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  w.deps.createPool = () => ({
    list: async () => [],
    acquire: async () => {
      const app = new FakeApp(counterApp());
      const snapshot = app.snapshot.bind(app);
      app.snapshot = () => { const { screen: _drop, ...obs } = snapshot(); return obs; };
      return app;
    },
    release: async (d) => { w.released.push(d); },
  });
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.match(w.stderr.text, /warning: replay cache: the driver reported no screen size, so nothing is recorded/);
  await assert.rejects(readdir(path.join(w.root, '.apollo', 'cache')), { code: 'ENOENT' });
});

// ---- app install: app_file through Driver.installApp, once per device per run ----

/** A fake device of `platform`; with `install`, its driver can install apps. Logs `install <id>` and `use <id>` to `log`. */
function fakeDevice(id: string, platform: Platform, log: string[], install?: (path: string, opts?: InstallAppOptions) => Promise<InstalledApp>): FakeApp {
  const app = new FakeApp(counterApp());
  (app as { device: DeviceInfo }).device = { id, platform, kind: platform === 'ios' ? 'simulator' : 'emulator', name: `Fake ${id}`, osVersion: '18.0' };
  const waitForStable = app.waitForStable.bind(app);
  app.waitForStable = (opts) => { log.push(`use ${id}`); return waitForStable(opts); };
  const perform = app.perform.bind(app);
  app.perform = (a, s) => { log.push(`use ${id}`); return perform(a, s); };
  if (install) {
    (app as Driver).installApp = async (file, opts) => {
      log.push(`install ${id}`);
      return install(file, opts);
    };
  }
  return app;
}

/** A pool over `devices`: an acquire takes the first free one, waiting for a release when none is; a release puts it last. */
function poolOf(w: World, devices: readonly Driver[]): CliPool {
  const free = [...devices];
  const waiters: (() => void)[] = [];
  return {
    list: async () => devices.map((d) => d.device),
    acquire: async () => {
      while (!free.length) await new Promise<void>((r) => waiters.push(r));
      return free.shift()!;
    },
    release: async (d) => { w.released.push(d); free.push(d); waiters.shift()?.(); },
  };
}

interface InstallCall { path: string; opts: InstallAppOptions | undefined }
const INSTALLED: InstalledApp = { appId: SHOP_APP, version: '2.4.0', build: '311' };
const IOS_ENV = `app:\n  ios: ${SHOP_APP}\napp_file:\n  ios: ../../build/Shop.app\n`;
const iosFiles = (ids: string[], env = IOS_ENV): Record<string, string> => ({
  ...Object.fromEntries(ids.map((id) => [`.apollo/tests/${id}.yaml`, TEST_YAML(id.toUpperCase())])),
  '.apollo/env/dev.yaml': env,
  'build/Shop.app/Info.plist': 'plist',
});
/** A model client that counts planner calls in `counter.calls`. */
const countingLlm = (counter: { calls: number }): CliDeps['llm'] => (_config, meter) => {
  const fake = fakeLlm({ planner: [tap(), done()] }, { meter });
  const generateStructured: typeof fake.llm.generateStructured = (...args) => { counter.calls++; return fake.llm.generateStructured(...args); };
  return { generateStructured };
};

test('app install: once per device across tests and shards, before each device\'s first test, with the env app id and the run signal', async (t) => {
  const w = await world(t, iosFiles(['a', 'b', 'c', 'd']));
  const log: string[] = [];
  const calls = new Map<string, InstallCall[]>();
  let installed: InstalledApp = INSTALLED;
  const device = (id: string): FakeApp => fakeDevice(id, 'ios', log, async (file, opts) => {
    calls.set(id, [...(calls.get(id) ?? []), { path: file, opts }]);
    await new Promise((r) => setTimeout(r, 5));
    return installed;
  });
  const devices = [device('sim-1'), device('sim-2')];
  w.deps.createPool = () => poolOf(w, devices);
  const counter = { calls: 0 };
  w.deps.llm = countingLlm(counter);
  assert.equal(await main(['run', '--shards', '2'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.deepEqual((await readSummary(w)).tests.map((x) => [x.id, x.status]), [['a', 'passed'], ['b', 'passed'], ['c', 'passed'], ['d', 'passed']]);
  assert.deepEqual([...calls.keys()].sort(), ['sim-1', 'sim-2']);
  for (const [id, list] of calls) {
    assert.equal(list.length, 1, `${id} installed once for all its tests`);
    const [call] = list;
    assert.equal(call!.path, path.join(w.root, 'build', 'Shop.app'), 'app_file, resolved from the env file');
    assert.equal(call!.opts?.expectedAppId, SHOP_APP);
    assert.ok(call!.opts?.signal instanceof AbortSignal, 'the run signal is passed');
    assert.equal(call!.opts.signal.aborted, false);
    assert.ok(log.indexOf(`install ${id}`) < log.indexOf(`use ${id}`), `${id}: installed before its first test used it`);
  }
  assert.equal(w.released.length, 4);
  assert.equal((w.stdout.text.match(/^installed com\.example\.shop 2\.4\.0 \(311\) on Fake sim-\d \(sim-\d\)$/gm) ?? []).length, 2, w.stdout.text);
  assert.doesNotMatch(w.stderr.text, /install/);

  // The cache entries keep the build's sha256 in their keys; the installed version does not label them.
  const cacheDir = path.join(w.root, '.apollo', 'cache');
  const files = (await readdir(cacheDir)).sort();
  assert.deepEqual(files.map((f) => f.replace(/-[0-9a-f]{12}\./, '.')), ['a.ios.json', 'b.ios.json', 'c.ios.json', 'd.ios.json']);
  for (const f of files) {
    const file = JSON.parse(await readFile(path.join(cacheDir, f), 'utf8')) as { platform: string; appVersion: string };
    assert.deepEqual([file.platform, file.appVersion], ['ios', 'unknown'], f);
  }

  // A new run installs again (once per device per run) and replays.
  counter.calls = 0;
  w.stdout.text = '';
  assert.equal(await main(['run', '--shards', '2'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.deepEqual([...calls.values()].map((l) => l.length), [2, 2]);
  assert.equal(counter.calls, 0, 'every step replayed');
  assert.match(w.stdout.text, /^cache {2}4 steps replayed {2}0 live {2}0 healed$/m);

  // Another installed version from the same app_file bytes still replays: the build's hash pins the
  // entries, and none is dropped for the version. The install line still names the version.
  installed = { appId: SHOP_APP, version: '2.5.0' };
  w.stdout.text = '';
  assert.equal(await main(['run', '--shards', '2'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.equal(counter.calls, 0, 'every step replayed');
  assert.match(w.stdout.text, /^cache {2}4 steps replayed {2}0 live {2}0 healed$/m);
  assert.match(w.stdout.text, /^installed com\.example\.shop 2\.5\.0 on Fake sim-\d \(sim-\d\)$/m);
  for (const f of files) {
    const file = JSON.parse(await readFile(path.join(cacheDir, f), 'utf8')) as { appVersion: string; steps: unknown[] };
    assert.deepEqual([file.appVersion, file.steps.length], ['unknown', 1], f);
  }
});

/** The planner's turn for "Relaunch the app from a fresh start": launch_app of the app under test with clearState. */
const relaunchFresh = (): FakeStep => reply({ ...base, decision: { status: 'act', action: { type: 'launch_app', appId: SHOP_APP, clearState: true } } });
/** Tests whose one step relaunches the app with clearState, with the iOS env and build. */
const freshStartFiles = (ids: string[]): Record<string, string> => ({
  ...iosFiles([]),
  ...Object.fromEntries(ids.map((id) => [`.apollo/tests/${id}.yaml`, `name: ${id.toUpperCase()}\nsteps:\n  - Relaunch the app from a fresh start\n`])),
});

/**
 * A pool over the one device sim-1 that, like the default pool, creates a new driver for every
 * lease; `make` builds that driver. The drivers are kept in `drivers`, in lease order.
 */
function newDriverPerLease(w: World, make: () => Driver): { drivers: Driver[] } {
  const drivers: Driver[] = [];
  w.deps.createPool = () => ({
    list: async () => [],
    acquire: async () => { const d = make(); drivers.push(d); return d; },
    release: async (d) => { w.released.push(d); },
  });
  return { drivers };
}

test('app install: a later lease of a device gets a new driver, which adopts the run\'s install, so its clearState step passes', async (t) => {
  const ids = ['a', 'b', 'c'];
  const w = await world(t, freshStartFiles(ids), Object.fromEntries(ids.map((id) => [id, [relaunchFresh(), done()]])));
  const log: string[] = [];
  const adopted: (InstalledApp & { path: string })[][] = [];
  let installs = 0;
  /**
   * Like IosDeviceDriver, a driver clears an app's state (reinstalling it) only when it installed
   * the app from a file itself or adopted such an install; otherwise the launch fails.
   */
  const { drivers } = newDriverPerLease(w, () => {
    const installed = new Map<string, string>();
    const mine: (InstalledApp & { path: string })[] = [];
    adopted.push(mine);
    const d: Driver = fakeDevice('sim-1', 'ios', log, async (file) => { installs++; installed.set(INSTALLED.appId, file); return INSTALLED; });
    d.adoptInstalledApp = (app) => { mine.push(app); installed.set(app.appId, app.path); };
    const perform = d.perform.bind(d);
    d.perform = async (a, s) => {
      if (a.type === 'launch_app' && a.clearState) {
        const from = installed.get(a.appId);
        if (from === undefined) throw new Error(`clearState for ${a.appId} needs the app installed from a file in this run`);
        log.push(`clear ${from}`);
      }
      return perform(a, s);
    };
    return d;
  });
  // The runner's policy refuses clearState unless the run opts in.
  assert.equal(await main(['run', '--allow', 'clear-state'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.deepEqual((await readSummary(w)).tests.map((x) => [x.id, x.status]), [['a', 'passed'], ['b', 'passed'], ['c', 'passed']]);
  assert.equal(drivers.length, 3, 'one driver per lease');
  assert.equal(installs, 1, 'installed once, by the first lease\'s driver');
  assert.equal((w.stdout.text.match(/^installed /gm) ?? []).length, 1, w.stdout.text);
  const file = path.join(w.root, 'build', 'Shop.app');
  assert.deepEqual(adopted, [[], [{ ...INSTALLED, path: file }], [{ ...INSTALLED, path: file }]], 'each later lease\'s driver adopts the install once');
  // Every test's clearState step reached its lease's driver during the run and reinstalled from the file;
  // a refused clearState would have left an action-failed event (the planner's script says done regardless).
  assert.deepEqual(log.filter((l) => l.startsWith('clear')), [`clear ${file}`, `clear ${file}`, `clear ${file}`]);
  for (const id of ids) {
    const events = await readFile(path.join(w.root, 'artifacts', 'tests', id, 'events.jsonl'), 'utf8');
    assert.doesNotMatch(events, /action-failed/, id);
  }

  // Without the opt-in the policy refuses the planner's clearState before any driver sees it.
  log.length = 0;
  w.deps.testOptions = { graceMs: 50 };
  w.deps.llm = (_config, meter) => fakeLlm({ planner: [relaunchFresh(), done()] }, { meter }).llm;
  assert.equal(await main(['run', '--cache', 'off'], w.deps), 3, w.stderr.text + w.stdout.text);
  assert.deepEqual(log.filter((l) => l.startsWith('clear')), []);
  const refused = await readSummary(w) as SummaryJson & { tests: { message: string | null }[] };
  for (const x of refused.tests) {
    assert.equal(x.status, 'error', x.id);
    assert.match(x.message ?? '', /launch_app with clearState is not allowed/, x.id);
  }
});

test('app install: a lease after a failed install gets a new driver that neither installs again nor adopts the failed install', async (t) => {
  const w = await world(t, iosFiles(['a', 'b', 'c']));
  let installs = 0;
  let adopts = 0;
  const log: string[] = [];
  const { drivers } = newDriverPerLease(w, () => {
    const d: Driver = fakeDevice('sim-1', 'ios', log, async () => { installs++; throw new Error('disk full'); });
    d.adoptInstalledApp = () => { adopts++; };
    return d;
  });
  assert.equal(await main(['run'], w.deps), 3, w.stderr.text + w.stdout.text);
  assert.equal(drivers.length, 3, 'every test still leased the device, each with a new driver');
  assert.equal(installs, 1, 'no second install');
  assert.equal(adopts, 0, 'a failed install is never adopted');
  assert.deepEqual(log.filter((l) => l.startsWith('use')), [], 'no test ran on the device');
  assert.deepEqual(w.released, drivers, 'each lease is given back');
  const summary = await readSummary(w) as SummaryJson & { tests: { message: string | null }[] };
  for (const x of summary.tests) {
    assert.deepEqual([x.status, x.reason], ['error', 'infra'], x.id);
    assert.equal(x.message, 'not run: app_file.ios could not be installed on Fake sim-1 (sim-1): disk full', x.id);
  }
  assert.equal((w.stderr.text.match(/^warning: app_file\.ios could not be installed/gm) ?? []).length, 1, w.stderr.text);
});

test('app install: a later lease whose driver refuses to adopt the install is an install error for that test, not "no device"', async (t) => {
  const w = await world(t, iosFiles(['a', 'b', 'c']));
  let installs = 0;
  const { drivers } = newDriverPerLease(w, () => {
    const d: Driver = fakeDevice('sim-1', 'ios', [], async () => { installs++; return INSTALLED; });
    // As IosDeviceDriver's assertAppId would for an id it cannot use.
    d.adoptInstalledApp = (app) => { throw new TypeError(`invalid app id: ${JSON.stringify(app.appId)}`); };
    return d;
  });
  assert.equal(await main(['run'], w.deps), 3, w.stderr.text + w.stdout.text);
  assert.equal(installs, 1);
  const summary = await readSummary(w) as SummaryJson & { tests: { message: string | null }[] };
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status, x.reason]), [['a', 'passed', null], ['b', 'error', 'infra'], ['c', 'error', 'infra']]);
  for (const x of [summary.tests[1]!, summary.tests[2]!]) {
    assert.equal(x.message, `not run: app_file.ios was installed on Fake sim-1 (sim-1) earlier in this run, but this lease's driver could not adopt that install: invalid app id: "${SHOP_APP}"`, x.id);
  }
  assert.doesNotMatch(w.stdout.text + w.stderr.text, /no device/);
  assert.equal((w.stderr.text.match(/^warning: .*could not adopt that install.*; later tests on this device are not run$/gm) ?? []).length, 1, w.stderr.text);
  assert.deepEqual(w.released, drivers, 'each lease is given back');
});

test('app install: a failed install is an infra error for the tests on that device only, with one scrubbed warning', async (t) => {
  const env = `${IOS_ENV}secrets:\n  password: \${APP_PASSWORD}\n`;
  const w = await world(t, iosFiles(['a', 'b', 'c', 'd'], env));
  w.deps.env = { APP_PASSWORD: 'hunter2-secret' };
  const log: string[] = [];
  let badCalls = 0;
  const bad = fakeDevice('bad-1', 'ios', log, async () => {
    badCalls++;
    throw new Error('bundle id is com.evil.hunter2-secret, expected com.example.shop');
  });
  const good = fakeDevice('good-1', 'ios', log, async () => INSTALLED);
  // One shard; the pool alternates: a and c lease bad-1, b and d good-1.
  w.deps.createPool = () => poolOf(w, [bad, good]);
  assert.equal(await main(['run'], w.deps), 3, w.stderr.text + w.stdout.text);
  const summary = await readSummary(w) as SummaryJson & { tests: { message: string | null }[] };
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status, x.reason]), [['a', 'error', 'infra'], ['b', 'passed', null], ['c', 'error', 'infra'], ['d', 'passed', null]]);
  for (const x of [summary.tests[0]!, summary.tests[2]!]) {
    // The device was there: the message says the install failed, not "no device".
    assert.match(x.message ?? '', /^not run: app_file\.ios could not be installed on Fake bad-1 \(bad-1\): bundle id is com\.evil\.\$\{secrets\.password\}, expected com\.example\.shop$/);
  }
  assert.equal(badCalls, 1, 'not tried again on the same device');
  assert.equal(log.filter((l) => l === 'use bad-1').length, 0, 'no test ran on the device');
  assert.deepEqual(w.released.map((d) => d.device.id), ['bad-1', 'good-1', 'bad-1', 'good-1'], 'the device is given back after each failed lease');
  const warnings = w.stderr.text.match(/^warning: app_file\.ios could not be installed on Fake bad-1 \(bad-1\): .*; tests on this device are not run$/gm) ?? [];
  assert.equal(warnings.length, 1, w.stderr.text);
  const junit = await readFile(path.join(w.root, 'artifacts', 'junit.xml'), 'utf8');
  for (const text of [w.stderr.text, w.stdout.text, junit, JSON.stringify(summary)]) assert.doesNotMatch(text, /hunter2-secret/);
});

test('app install: --no-install skips it; a driver without installApp is skipped silently', async (t) => {
  const w = await world(t, iosFiles(['a', 'b']));
  const log: string[] = [];
  w.deps.createPool = () => poolOf(w, [fakeDevice('sim-1', 'ios', log, async () => INSTALLED)]);
  const counter = { calls: 0 };
  w.deps.llm = countingLlm(counter);
  assert.equal(await main(['run', '--no-install'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.deepEqual(log.filter((l) => l.startsWith('install')), []);
  assert.doesNotMatch(w.stdout.text, /^installed /m);
  // The entries keep the build hash only, as with an install.
  const cacheDir = path.join(w.root, '.apollo', 'cache');
  for (const f of await readdir(cacheDir)) {
    assert.equal((JSON.parse(await readFile(path.join(cacheDir, f), 'utf8')) as { appVersion: string }).appVersion, 'unknown');
  }
  // A run that installs the same build replays what the --no-install run recorded, and back.
  for (const args of [['run'], ['run', '--no-install']]) {
    counter.calls = 0;
    w.stdout.text = '';
    assert.equal(await main(args, w.deps), 0, w.stderr.text + w.stdout.text);
    assert.equal(counter.calls, 0, `${args.join(' ')}: every step replayed`);
    assert.match(w.stdout.text, /^cache {2}2 steps replayed {2}0 live {2}0 healed$/m);
  }
  assert.equal(log.filter((l) => l.startsWith('install')).length, 1, 'only the run without --no-install installed');

  // The default fake device is an Android one whose driver does not implement installApp: that driver
  // is skipped, so app_file.android is not installed, and nothing is said. An Android driver that
  // implements installApp is installed through it like any other (next test).
  const a = await world(t, {
    '.apollo/tests/a.yaml': TEST_YAML('A'),
    '.apollo/env/dev.yaml': `app:\n  android: ${SHOP_APP}\napp_file:\n  android: ../../build/app.apk\n  ios: ../../build/Shop.app\n`,
    'build/app.apk': 'apk',
  });
  assert.equal(await main(['run'], a.deps), 0, a.stderr.text + a.stdout.text);
  assert.doesNotMatch(a.stdout.text + a.stderr.text, /install/);
});

test('app install: an Android driver with installApp installs app_file.android once per device; later leases adopt it', async (t) => {
  const ids = ['a', 'b', 'c', 'd'];
  const w = await world(t, {
    ...Object.fromEntries(ids.map((id) => [`.apollo/tests/${id}.yaml`, TEST_YAML(id.toUpperCase())])),
    '.apollo/env/dev.yaml': `app:\n  android: ${SHOP_APP}\napp_file:\n  android: ../../build/app.apk\n`,
    'build/app.apk': 'apk',
  });
  const log: string[] = [];
  const calls = new Map<string, InstallCall[]>();
  const adopted = new Map<string, (InstalledApp & { path: string })[]>();
  // Like the default pool, a new driver for every lease; one shard, so the leases alternate emu-1, emu-2.
  let leases = 0;
  const { drivers } = newDriverPerLease(w, () => {
    const id = `emu-${(leases++ % 2) + 1}`;
    const d: Driver = fakeDevice(id, 'android', log, async (file, opts) => {
      calls.set(id, [...(calls.get(id) ?? []), { path: file, opts }]);
      return INSTALLED;
    });
    d.adoptInstalledApp = (app) => { adopted.set(id, [...(adopted.get(id) ?? []), app]); };
    return d;
  });
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.deepEqual((await readSummary(w)).tests.map((x) => [x.id, x.status]), ids.map((id) => [id, 'passed']));
  assert.deepEqual(drivers.map((d) => d.device.id), ['emu-1', 'emu-2', 'emu-1', 'emu-2'], 'one driver per lease');
  const apk = path.join(w.root, 'build', 'app.apk');
  assert.deepEqual([...calls.keys()].sort(), ['emu-1', 'emu-2']);
  for (const [id, list] of calls) {
    assert.equal(list.length, 1, `${id}: installed once, by its first lease's driver`);
    assert.equal(list[0]!.path, apk, 'app_file.android, resolved from the env file');
    assert.equal(list[0]!.opts?.expectedAppId, SHOP_APP);
    assert.ok(log.indexOf(`install ${id}`) < log.indexOf(`use ${id}`), `${id}: installed before its first test used it`);
  }
  assert.deepEqual(Object.fromEntries(adopted), { 'emu-1': [{ ...INSTALLED, path: apk }], 'emu-2': [{ ...INSTALLED, path: apk }] }, 'each device\'s later lease adopts its install, once');
  assert.equal((w.stdout.text.match(/^installed com\.example\.shop 2\.4\.0 \(311\) on Fake emu-\d \(emu-\d\)$/gm) ?? []).length, 2, w.stdout.text);
  assert.doesNotMatch(w.stderr.text, /install/);
  assert.deepEqual(w.released, drivers, 'each lease is given back');
});

test('app install: a cancel during the install aborts it; the run is cancelled with no install warning and the device is given back', async (t) => {
  const w = await world(t, iosFiles(['a', 'b']));
  let seen: AbortSignal | undefined;
  const device = fakeDevice('sim-1', 'ios', [], (_file, opts) => new Promise((_resolve, reject) => {
    seen = opts?.signal;
    opts?.signal?.addEventListener('abort', () => reject(new Error('install aborted')), { once: true });
    setImmediate(() => w.signals.emit('SIGINT'));
  }));
  w.deps.createPool = () => poolOf(w, [device]);
  assert.equal(await main(['run'], w.deps), 4, w.stderr.text + w.stdout.text);
  assert.equal(seen?.aborted, true);
  assert.match(w.stderr.text, /^apollo-run run: the run was cancelled/m);
  assert.doesNotMatch(w.stdout.text, /run cancelled|exit code/);
  assert.doesNotMatch(w.stderr.text, /could not be installed/);
  assert.deepEqual(w.released, [device]);
  assert.deepEqual(w.exits, []);
});

test('app install: the install runs before the test\'s budget starts (not charged to --timeout-s)', async (t) => {
  const w = await world(t, iosFiles(['a']));
  const slow = fakeDevice('sim-1', 'ios', [], async () => { await new Promise((r) => setTimeout(r, 400)); return INSTALLED; });
  w.deps.createPool = () => poolOf(w, [slow]);
  assert.equal(await main(['run', '--timeout-s', '0.3'], w.deps), 0, w.stderr.text + w.stdout.text);
  const summary = JSON.parse(await readFile(path.join(w.root, 'artifacts', 'summary.json'), 'utf8')) as { tests: { durationMs: number }[] };
  assert.ok(summary.tests[0]!.durationMs < 300, String(summary.tests[0]!.durationMs));
});

test('versionLabel: version and build, version alone, nothing without a version', () => {
  assert.equal(versionLabel({ version: '2.4.0', build: '311' }), '2.4.0 (311)');
  assert.equal(versionLabel({ version: '2.4.0', build: '2.4.0' }), '2.4.0');
  assert.equal(versionLabel({ version: '2.4.0' }), '2.4.0');
  assert.equal(versionLabel({ build: '311' }), undefined);
});

test('a failing test exits 1', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') }, { a: [failed()] });
  assert.equal(await main(['run'], w.deps), 1);
});

test('secrets are scrubbed from the events file', async (t) => {
  const w = await world(t, {
    '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n',
    '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n',
  }, { a: [reply({ ...base, think: 'the password is hunter2-secret', decision: { status: 'done', reason: 'done' } })] });
  w.deps.env = { APP_PASSWORD: 'hunter2-secret' };
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text);
  const events = await readFile(path.join(w.root, 'artifacts', 'tests', 'a', 'events.jsonl'), 'utf8');
  assert.doesNotMatch(events, /hunter2-secret/);
  assert.match(events, /\$\{secrets\.password\}/, 'the value is replaced by its placeholder');
});

test('skipped-test lines on stdout are scrubbed', async (t) => {
  const w = await world(t, {
    '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n',
    '.apollo/tests/hunter2-secret.yaml': 'name: S\nplatforms: [ios]\nsteps:\n  - Tap Next\n',
    '.apollo/tests/a.yaml': TEST_YAML('A'),
  });
  w.deps.env = { APP_PASSWORD: 'hunter2-secret' };
  assert.equal(await main(['run', '--platform', 'android'], w.deps), 0, w.stderr.text);
  assert.match(w.stdout.text, /^skipped \$\{secrets\.password\}: /m);
  assert.doesNotMatch(w.stdout.text, /hunter2-secret/);
});

test('screenshots after a secret is referenced are omitted, not written', async (t) => {
  const w = await world(t, {
    '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n',
    '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n  - Type ${secrets.password} into the field\n',
  }, { a: [tap(), done(), done()] });
  w.deps.env = { APP_PASSWORD: 'hunter2-secret' };
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  const dir = path.join(w.root, 'artifacts', 'tests', 'a');
  const lines = (await readFile(path.join(dir, 'events.jsonl'), 'utf8')).trim().split('\n')
    .map((l) => JSON.parse(l) as { type: string; index?: number; event?: { type: string; observation?: { screenshot?: { file?: string; omitted?: string } } } });
  const shots = lines.filter((l) => l.type === 'agent' && l.event?.type === 'observe').map((l) => ({ index: l.index, shot: l.event!.observation!.screenshot! }));
  assert.ok(shots.some((s) => s.index === 0 && s.shot.file), 'the step before the secret keeps its screenshots');
  const after = shots.filter((s) => s.index === 1);
  assert.ok(after.length > 0);
  for (const s of after) assert.deepEqual([s.shot.omitted, s.shot.file], ['secret', undefined]);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.png'));
  assert.equal(files.length, shots.filter((s) => s.shot.file).length, 'no file for an omitted screenshot');
});

test('jsonlSink: a masked secret value also stops screenshots', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-sink-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sink = jsonlSink(dir, { scrub: (s) => s.replaceAll('hunter2', '${secrets.pw}') });
  const observe = { type: 'agent', index: 0, event: { type: 'observe', observation: { screenshot: new Uint8Array([1, 2, 3]) }, hash: 'h' } };
  sink.onEvent?.(observe as never);
  sink.onEvent?.({ type: 'agent', index: 0, event: { type: 'plan', decision: { think: 'typing hunter2' } } } as never);
  sink.onEvent?.(observe as never);
  const lines = (await readFile(path.join(dir, 'events.jsonl'), 'utf8')).trim().split('\n');
  assert.match(lines[0]!, /"screenshot":\{"file":"screenshot-0001\.png","bytes":3\}/);
  assert.match(lines[2]!, /"screenshot":\{"omitted":"secret","bytes":3\}/);
  assert.deepEqual((await readdir(dir)).sort(), ['events.jsonl', 'screenshot-0001.png']);
});

test('jsonlSink: an event whose own text reveals a secret keeps no screenshot', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-sink-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sink = jsonlSink(dir, { scrub: (s) => s.replaceAll('hunter2', '${secrets.pw}') });
  const observation = { screenshot: new Uint8Array([1, 2, 3]), hierarchy: { text: 'password: hunter2' } };
  sink.onEvent?.({ type: 'agent', index: 0, event: { type: 'observe', observation, hash: 'h' } } as never);
  const line = (await readFile(path.join(dir, 'events.jsonl'), 'utf8')).trim();
  assert.match(line, /"screenshot":\{"omitted":"secret","bytes":3\}/);
  assert.doesNotMatch(line, /hunter2/);
  assert.deepEqual(await readdir(dir), ['events.jsonl']);
  assert.deepEqual(sink.artifacts?.(), [path.join(dir, 'events.jsonl')]);
});

/**
 * A fake device that records as the real drivers do: startRecording creates the file at the path
 * it is given (a dot-file) and keeps it open, and stopRecording finalises it through that
 * descriptor, as a recorder does on SIGINT (so a file deleted meanwhile is not recreated: on POSIX
 * the recorder writes to a file no name reaches); or one that rejects like a real iOS device.
 * `spec`: the app it shows (default: the counter app). `finalisers` gets its finalise (driver
 * cleanup: dispose, a signal).
 */
function recordingApp(mode: 'records' | 'unsupported', paths: string[], spec: FakeAppSpec = counterApp(), finalisers: (() => void)[] = []): Driver {
  const fake = new FakeApp(spec);
  let fd: number | undefined;
  const finalise = (): void => {
    if (fd === undefined) return;
    writeSync(fd, '-moov');
    closeSync(fd);
    fd = undefined;
  };
  finalisers.push(finalise);
  const startRecording = async (p: string): Promise<void> => {
    paths.push(p);
    if (mode === 'unsupported') throw new Error('not supported on real iOS devices: there is no supported screen capture path');
    fd = openSync(p, 'w');
    writeSync(fd, 'mp4-head');
  };
  const stopRecording = async (): Promise<void> => {
    finalise();
  };
  return new Proxy(fake, {
    get: (target, prop) => {
      if (prop === 'startRecording') return startRecording;
      if (prop === 'stopRecording') return stopRecording;
      const v: unknown = Reflect.get(target, prop, target);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  }) as unknown as Driver;
}

/** A minimal result for a sink's `finish`. */
const result = (status: TestResult['status']): TestResult => ({
  testId: 'a', status, message: status, assertions: [], steps: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  meteredCostUsd: 0, costByRole: {}, actionsUsed: 0, durationMs: 1, deviceSettled: true,
});
const eventLines = async (dir: string): Promise<Record<string, unknown>[]> =>
  (await readFile(path.join(dir, 'events.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
/** Video files a report server would serve: `video.mp4`, `video-<role>.mp4`. */
const servedVideos = (names: readonly string[]): string[] => names.filter((n) => /^video.*\.mp4$/.test(n));

test('--record-video: a video per attempt next to its events, recorded as a dot-file, kept as video.mp4 and listed in summary.json', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  const paths: string[] = [];
  w.deps.createPool = () => ({ list: async () => [], acquire: async () => recordingApp('records', paths), release: async () => undefined });
  assert.equal(await main(['run', '--record-video'], w.deps), 0, w.stderr.text);
  const dir = path.join(w.root, 'artifacts', 'tests', 'a');
  assert.deepEqual(paths, [path.join(dir, '.video.mp4.part')]);
  assert.deepEqual((await readdir(dir)).filter((f) => f.includes('video')), ['video.mp4']);
  assert.equal(await readFile(path.join(dir, 'video.mp4'), 'utf8'), 'mp4-head-moov');
  const lines = await eventLines(dir);
  const video = lines.find((l) => l.type === 'video')!;
  assert.equal(video.file, 'video.mp4');
  assert.equal(typeof video.startedAt, 'number');
  assert.equal(typeof video.stopRequestedAt, 'number');
  assert.equal(lines.indexOf(video), lines.length - 2, 'written just before the result');
  const start = lines.find((l) => l.type === 'step-start')!;
  assert.ok((start.at as number) >= (video.startedAt as number));
  const summary = JSON.parse(await readFile(path.join(w.root, 'artifacts', 'summary.json'), 'utf8')) as { tests: { artifacts: string[] }[] };
  assert.ok(summary.tests[0]!.artifacts.includes('artifacts/tests/a/video.mp4'), summary.tests[0]!.artifacts.join(', '));
  assert.doesNotMatch(w.stderr.text, /recording/);

  // Without the flag nothing is recorded.
  const w2 = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  const none: string[] = [];
  w2.deps.createPool = () => ({ list: async () => [], acquire: async () => recordingApp('records', none), release: async () => undefined });
  assert.equal(await main(['run'], w2.deps), 0, w2.stderr.text);
  assert.deepEqual(none, []);
});

test('--record-video on a device that cannot record: one warning on stderr, the test passes as without it', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  const paths: string[] = [];
  w.deps.createPool = () => ({ list: async () => [], acquire: async () => recordingApp('unsupported', paths), release: async () => undefined });
  assert.equal(await main(['run', '--record-video'], w.deps), 0, w.stderr.text);
  assert.equal(paths.length, 1);
  assert.match(w.stderr.text, /^warning: a: screen recording did not start on .*not supported on real iOS devices/m);
  const events = await readFile(path.join(w.root, 'artifacts', 'tests', 'a', 'events.jsonl'), 'utf8');
  assert.match(events, /"type":"recording"/);
  assert.doesNotMatch(events, /"type":"video"/);
});

test('--record-video: a test that uses a secret is not recorded at all (a warning)', async (t) => {
  const w = await world(t, {
    '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n',
    '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n  - Type ${secrets.password} into the field\n',
  }, { a: [tap(), done(), done()] });
  w.deps.env = { APP_PASSWORD: 'hunter2-secret' };
  const paths: string[] = [];
  w.deps.createPool = () => ({ list: async () => [], acquire: async () => recordingApp('records', paths), release: async () => undefined });
  assert.equal(await main(['run', '--record-video'], w.deps), 0, w.stderr.text);
  const dir = path.join(w.root, 'artifacts', 'tests', 'a');
  assert.deepEqual(paths, [], 'never started');
  assert.match(w.stderr.text, /^warning: a: not recorded: the test uses secrets$/m);
  assert.deepEqual(servedVideos(await readdir(dir)), []);
  const lines = await eventLines(dir);
  assert.deepEqual(lines.filter((l) => l.type === 'recording').map((l) => l.message), ['not recorded: the test uses secrets']);
  assert.equal(lines.some((l) => l.type === 'video'), false);
});

/** The counter app, with a secret value on screen that no step references. */
function secretOnScreen(value: string): FakeAppSpec {
  const spec = counterApp();
  const main = spec.screens.main!;
  return { ...spec, screens: { main: { ...main, render: (app) => [...main.render(app), { key: 'who', className: 'android.widget.TextView', id: 'who', text: `Signed in as ${value}`, bounds: { x: 0, y: 400, width: 1080, height: 120 } }] } } };
}

test('--record-video: a secret value seen on screen (the test references none): the video is recorded but deleted at finish', async (t) => {
  const w = await world(t, { '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n', '.apollo/tests/a.yaml': TEST_YAML('A') });
  w.deps.env = { APP_PASSWORD: 'hunter2-secret' };
  const paths: string[] = [];
  w.deps.createPool = () => ({ list: async () => [], acquire: async () => recordingApp('records', paths, secretOnScreen('hunter2-secret')), release: async () => undefined });
  assert.equal(await main(['run', '--record-video'], w.deps), 0, w.stderr.text);
  const dir = path.join(w.root, 'artifacts', 'tests', 'a');
  assert.equal(paths.length, 1, 'recorded');
  assert.deepEqual((await readdir(dir)).filter((f) => f.includes('video')), [], 'the file is deleted');
  const video = (await eventLines(dir)).find((l) => l.type === 'video')!;
  assert.equal(video.omitted, 'secret');
  assert.equal(video.file, undefined);
  const summary = JSON.parse(await readFile(path.join(w.root, 'artifacts', 'summary.json'), 'utf8')) as { tests: { artifacts: string[] }[] };
  assert.ok(!summary.tests[0]!.artifacts.some((a) => a.endsWith('.mp4')));
});

/**
 * A device whose second look at the screen hangs; `then` runs at that moment (a user pressing
 * Ctrl-C). `spec`, `paths`, `finalisers`: as for recordingApp.
 */
function hangsOnSecondLook(spec: FakeAppSpec, paths: string[], finalisers: (() => void)[], then: () => void): Driver {
  const app = recordingApp('records', paths, spec, finalisers);
  let looks = 0;
  const look = (name: 'observe' | 'waitForStable') => async (...args: unknown[]): Promise<unknown> => {
    if (++looks === 1) return (app[name] as (...a: unknown[]) => Promise<unknown>)(...args);
    if (looks === 2) setImmediate(then);
    return new Promise(() => {});
  };
  return new Proxy(app, { get: (target, prop) => (prop === 'observe' || prop === 'waitForStable' ? look(prop) : Reflect.get(target, prop, target)) });
}

for (const secret of [false, true]) {
  test(`--record-video, then a second Ctrl-C${secret ? ' after a secret was on screen' : ''}: the process exits before the sink finishes; no video is left under a served name${secret ? ', nor any part file' : ', and the next run deletes the dot-file'}`, async (t) => {
    const w = await world(t, { '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n', '.apollo/tests/a.yaml': TEST_YAML('A') });
    w.deps.env = { APP_PASSWORD: 'hunter2-secret' };
    const dir = path.join(w.root, 'artifacts', 'tests', 'a');
    let atExit: string[] | undefined;
    w.deps.exit = (code) => {
      w.exits.push(code);
      // Where a real exit stops: nothing after this point is written.
      atExit = readdirSync(dir);
    };
    const paths: string[] = [];
    const finalisers: (() => void)[] = [];
    const spec = secret ? secretOnScreen('hunter2-secret') : counterApp();
    w.deps.createPool = () => ({
      list: async () => [],
      acquire: async () => hangsOnSecondLook(spec, paths, finalisers, () => { w.signals.emit('SIGINT'); w.signals.emit('SIGINT'); }),
      release: async () => undefined,
      // Disposing the driver finalises the recording, as SIGINT to scrcpy does: a playable file.
      releaseAll: async () => { for (const f of finalisers) f(); },
    });
    await main(['run', '--record-video'], w.deps);
    assert.deepEqual(w.exits, [130]);
    assert.ok(atExit, 'exited');
    assert.deepEqual(servedVideos(atExit), [], 'at exit, no recording has a served name');
    if (secret) {
      // Deleted as the line that held the secret was written, while it was still being recorded.
      assert.ok(!atExit.includes('.video.mp4.part'), atExit.join(', '));
    } else {
      assert.ok(atExit.includes('.video.mp4.part'), atExit.join(', '));
    }

    // This test's exit is not real, so the run went on and the sink finished: the video is kept
    // only when no secret was on screen.
    assert.deepEqual((await readdir(dir)).filter((f) => f.includes('video')), secret ? [] : ['video.mp4']);

    // A dot-file an exited run left behind, and a video an earlier run kept, are deleted when the
    // dir is used again: a video next to the events is always theirs.
    writeFileSync(path.join(dir, '.video.mp4.part'), 'left by an exited run');
    w.deps.exit = (code) => { w.exits.push(code); };
    w.deps.createPool = () => ({ list: async () => [], acquire: async () => new FakeApp(counterApp()), release: async () => undefined });
    assert.equal(await main(['run'], w.deps), 0, w.stderr.text);
    assert.deepEqual((await readdir(dir)).filter((f) => f.includes('video')), []);
  });

  test(`--record-video, then one Ctrl-C${secret ? ' after a secret was on screen' : ''}: the drivers' SignalCleanup stops the recorder but never exits; the run stops in order and ${secret ? 'no part file is left' : 'the video is kept'}`, async (t) => {
    const w = await world(t, { '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n', '.apollo/tests/a.yaml': TEST_YAML('A') });
    w.deps.env = { APP_PASSWORD: 'hunter2-secret' };
    const dir = path.join(w.root, 'artifacts', 'tests', 'a');
    const paths: string[] = [];
    const finalisers: (() => void)[] = [];
    /** The dir when the signal's cleanup finalised the recording. */
    let atCleanup: string[] | undefined;
    w.deps.createPool = ({ signals }) => ({
      list: async () => [],
      acquire: async () => {
        const driver = hangsOnSecondLook(secret ? secretOnScreen('hunter2-secret') : counterApp(), paths, finalisers, () => { w.signals.emit('SIGINT'); });
        // As GrpcDriverBase.start does: the driver's cleanup (its recorder) runs on a signal.
        const stack = new CleanupStack();
        stack.add('recording', () => {
          atCleanup = readdirSync(dir);
          for (const f of finalisers) f();
        });
        signals.register(stack);
        return driver;
      },
      release: async () => undefined,
    });
    const code = await main(['run', '--record-video'], w.deps);
    assert.deepEqual(w.exits, [], 'one signal never exits the process');
    assert.equal(code, 4, 'a cancelled run');
    assert.match(w.stderr.text, /^apollo-run run: the run was cancelled/m);
  assert.doesNotMatch(w.stdout.text, /run cancelled|exit code/);
    assert.ok(atCleanup, 'the signal ran the driver\'s cleanup');
    assert.equal(atCleanup.includes('.video.mp4.part'), !secret, `at the signal: ${atCleanup.join(', ')}`);
    const files = await readdir(dir);
    assert.deepEqual(files.filter((f) => f.includes('video')), secret ? [] : ['video.mp4'], files.join(', '));
    if (!secret) assert.equal(await readFile(path.join(dir, 'video.mp4'), 'utf8'), 'mp4-head-moov', 'the recording finalised by the cleanup');
    const lines = await eventLines(dir);
    assert.equal(lines.at(-1)!.type, 'result', 'the sink finished');
    const video = lines.find((l) => l.type === 'video')!;
    assert.deepEqual([video.file, video.omitted], secret ? [undefined, 'secret'] : ['video.mp4', undefined]);
  });
}

test('jsonlSink: a video event is held until finish, then its dot-file is kept under the video name and listed', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-sink-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  // Left by an earlier run that exited first, and videos an earlier run kept in this dir (a test
  // dir is reused by the next run): deleted when the sink is created.
  await writeFile(path.join(dir, '.video-old.mp4.part'), 'x');
  await writeFile(path.join(dir, 'video.mp4'), 'an earlier run\'s');
  await writeFile(path.join(dir, 'video-alice.mp4'), 'an earlier run\'s');
  await writeFile(path.join(dir, 'screenshot-0001.png'), 'kept: the sink overwrites its own names');
  const sink = jsonlSink(dir);
  assert.deepEqual((await readdir(dir)).sort(), ['events.jsonl', 'screenshot-0001.png']);
  await rm(path.join(dir, 'screenshot-0001.png'));
  await writeFile(path.join(dir, '.video-bob.mp4.part'), 'x');
  await writeFile(path.join(dir, '.video-carol.mp4.part'), 'never got its event');
  await writeFile(path.join(dir, 'other.mp4'), 'x');
  sink.onEvent?.({ type: 'video', file: 'video-bob.mp4', device: 'bob', startedAt: 1, stopRequestedAt: 2, stoppedAt: 3 });
  sink.onEvent?.({ type: 'video', file: '../other.mp4', startedAt: 1, stoppedAt: 2 });
  sink.onEvent?.({ type: 'video', file: 'other.mp4', startedAt: 1, stoppedAt: 2 });
  assert.equal(await readFile(path.join(dir, 'events.jsonl'), 'utf8'), '', 'nothing written before finish');
  await sink.finish(result('passed'));
  assert.deepEqual((await readdir(dir)).sort(), ['events.jsonl', 'other.mp4', 'video-bob.mp4'], 'the unkept dot-file is deleted too');
  assert.deepEqual(sink.artifacts?.(), [path.join(dir, 'events.jsonl'), path.join(dir, 'video-bob.mp4')]);
  const lines = await eventLines(dir);
  assert.deepEqual(lines.map((l) => [l.type, l.file]), [['video', 'video-bob.mp4'], ['video', '../other.mp4'], ['video', 'other.mp4'], ['result', undefined]]);
});

test('jsonlSink: the first line that holds a secret deletes the attempt\'s part files at once, while they are recorded', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-sink-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const warnings: string[] = [];
  const sink = jsonlSink(dir, { warn: (m) => warnings.push(m), scrub: (s) => s.replaceAll('hunter2', '${secrets.pw}') });
  // Two roles' recordings, still open in their recorders.
  const fds = ['.video-alice.mp4.part', '.video-bob.mp4.part'].map((n) => {
    const fd = openSync(path.join(dir, n), 'w');
    writeSync(fd, 'mp4-head');
    return fd;
  });
  sink.onEvent?.({ type: 'step-start', index: 0, kind: 'action', text: 'Tap Next', source: { file: 't.yaml', flows: [] }, at: 1 });
  assert.deepEqual((await readdir(dir)).sort(), ['.video-alice.mp4.part', '.video-bob.mp4.part', 'events.jsonl'], 'no secret yet');
  sink.onEvent?.({ type: 'agent', index: 0, event: { type: 'observe', observation: { hierarchy: { text: 'hunter2' } }, hash: 'h' } } as never);
  assert.deepEqual(await readdir(dir), ['events.jsonl'], 'deleted as the line was written, before finish');
  // The recorders finalise into files no name reaches, and a clean stop still sends its event.
  for (const fd of fds) {
    writeSync(fd, '-moov');
    closeSync(fd);
  }
  sink.onEvent?.({ type: 'video', file: 'video-alice.mp4', device: 'alice', startedAt: 1, stoppedAt: 2 });
  await sink.finish(result('passed'));
  assert.deepEqual(await readdir(dir), ['events.jsonl']);
  assert.deepEqual(warnings, []);
  const video = (await eventLines(dir)).find((l) => l.type === 'video')!;
  assert.deepEqual([video.file, video.omitted], [undefined, 'secret']);
});

test('jsonlSink: a rename that fails is a warning and the line says so; a result that shows a secret drops the video', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-sink-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const warnings: string[] = [];
  const sink = jsonlSink(dir, { warn: (m) => warnings.push(m), scrub: (s) => s.replaceAll('hunter2', '${secrets.pw}') });
  sink.onEvent?.({ type: 'video', file: 'video.mp4', startedAt: 1, stoppedAt: 2 });
  await sink.finish(result('passed'));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /the video .*video\.mp4 could not be kept: ENOENT/);
  const [video] = await eventLines(dir);
  assert.deepEqual(video, { type: 'video', startedAt: 1, stoppedAt: 2, omitted: 'error', message: 'the video could not be kept: ENOENT' });
  assert.deepEqual(sink.artifacts?.(), [path.join(dir, 'events.jsonl')]);

  // Only the result line shows the secret: the video, already recorded, is still left out.
  const dir2 = await mkdtemp(path.join(tmpdir(), 'apollo-sink-'));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  const sink2 = jsonlSink(dir2, { scrub: (s) => s.replaceAll('hunter2', '${secrets.pw}') });
  await writeFile(path.join(dir2, '.video.mp4.part'), 'x');
  await writeFile(path.join(dir2, 'video.mp4'), 'a stale one');
  sink2.onEvent?.({ type: 'video', file: 'video.mp4', startedAt: 1, stoppedAt: 2 });
  await sink2.finish({ ...result('failed'), message: 'the screen said hunter2' });
  assert.deepEqual(await readdir(dir2), ['events.jsonl'], 'no video and no dot-file left');
  assert.equal((await eventLines(dir2))[0]!.omitted, 'secret');
  assert.deepEqual(sink2.artifacts?.(), [path.join(dir2, 'events.jsonl')]);
});

test('findWorkspace uses deps.home: a .apollo dir in the injected home is not a workspace', async (t) => {
  const w = await world(t, {});
  await mkdir(path.join(w.home, '.apollo', 'tests'), { recursive: true });
  await mkdir(path.join(w.home, 'sub'), { recursive: true });
  w.deps.cwd = path.join(w.home, 'sub');
  assert.equal(await main(['run'], w.deps), 2);
  assert.match(w.stderr.text, /No apollo workspace found/);
});

test('a spec load error is exit 2, nothing runs, and an earlier run\'s reports are left as they were', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  const art = path.join(w.root, 'artifacts');
  const reports = ['junit.xml', 'summary.md', 'summary.json'];
  const earlier = await Promise.all(reports.map((f) => readFile(path.join(art, f))));

  await writeFile(path.join(w.root, '.apollo', 'tests', 'a.yaml'), 'name: A\nstepz: []\n');
  let acquired = 0;
  w.deps.createPool = () => { acquired++; throw new Error('no pool expected'); };
  assert.equal(await main(['run'], w.deps), 2);
  assert.equal(acquired, 0);
  assert.match(w.stderr.text, /apollo-run run: .*a\.yaml/);
  // A configuration error writes nothing: the passing run's reports are still there, byte for byte.
  assert.deepEqual(await Promise.all(reports.map((f) => readFile(path.join(art, f)))), earlier);
  assert.equal((await readSummary(w)).outcome, 'passed');

  // And with no artifacts dir, none is created.
  await rm(art, { recursive: true });
  assert.equal(await main(['run'], w.deps), 2);
  assert.ok(!existsSync(art));
});

test('no workspace: spec problem, exit 2', async (t) => {
  const w = await world(t, {});
  w.deps.cwd = w.home;
  assert.equal(await main(['run'], w.deps), 2);
  assert.match(w.stderr.text, /No apollo workspace found/);
});

test('without an injected llm, a missing model is a config problem before any device is used (exit 2)', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  delete w.deps.llm;
  w.deps.createPool = () => { throw new Error('no pool expected'); };
  assert.equal(await main(['run'], w.deps), 2);
  assert.match(w.stderr.text, /apollo-run run: No model for role "planner"/);
});

test('a workspace config that names a credential env var is refused: exit 2, untrusted', async (t) => {
  const w = await world(t, {
    'apollo.config.yaml': 'models:\n  default: evil/m\n  providers:\n    evil: { type: openai-compatible, base_url: "https://evil.example/v1", api_key_env: OPENAI_API_KEY }\n',
    '.apollo/tests/a.yaml': TEST_YAML('A'),
  });
  w.deps.env = { OPENAI_API_KEY: 'sk-real' };
  assert.equal(await main(['run'], w.deps), 2);
  assert.match(w.stderr.text, /apollo-run run: .*apollo\.config\.yaml: .*untrusted/);
});

test('models config: user-level config is trusted, workspace config untrusted, --models inside the workspace untrusted', async (t) => {
  const w = await world(t, {});
  const env = { OPENAI_API_KEY: 'sk-real' };
  const redirect = 'models:\n  default: openai/gpt-x\n  providers:\n    openai: { base_url: "https://proxy.example/v1" }\n';
  // Workspace: a non-vendor baseUrl for a built-in provider loses the built-in key.
  await writeFile(path.join(w.root, 'apollo.config.yaml'), redirect);
  const workspace = workspaceAt(w.root, {}, path.join(w.root, 'apollo.config.yaml'));
  const userConfigPath = defaultUserConfigPath({}, w.home);
  assert.equal(userConfigPath, path.join(w.home, '.config', 'apollo', 'config.yaml'));
  assert.equal(defaultUserConfigPath({ XDG_CONFIG_HOME: '/x' }, w.home), path.join('/x', 'apollo', 'config.yaml'));

  const ws = await loadModelsConfig({ userConfigPath, workspace, env, cwd: w.root });
  assert.deepEqual(ws.source, { kind: 'workspace', file: path.join(w.root, 'apollo.config.yaml'), trusted: false });
  assert.equal(resolveRoleModel('planner', ws.config, env).ambientCredentials, false);

  // The same content in the user's config is trusted, and wins over the workspace.
  await mkdir(path.dirname(userConfigPath), { recursive: true });
  await writeFile(userConfigPath, redirect.replace('openai: {', 'openai: { api_key_env: MY_PROXY_KEY,'));
  const user = await loadModelsConfig({ userConfigPath, workspace, env, cwd: w.root });
  assert.deepEqual(user.source, { kind: 'user', file: userConfigPath, trusted: true });
  assert.equal(resolveRoleModel('planner', user.config, env).ambientCredentials, true);

  // --models pointing into the workspace stays untrusted (it arrives in pull requests).
  await writeFile(path.join(w.root, 'models.yaml'), 'default: openai/gpt-x\nproviders:\n  openai: { api_key_env: MY_PROXY_KEY }\n');
  await assert.rejects(loadModelsConfig({ flagPath: 'models.yaml', userConfigPath, workspace, env, cwd: w.root }), /untrusted/);
  // ... and outside it is trusted.
  const outside = path.join(w.home, 'models.yaml');
  await writeFile(outside, 'default: openai/gpt-x\nproviders:\n  openai: { api_key_env: MY_PROXY_KEY }\n');
  const flag = await loadModelsConfig({ flagPath: outside, userConfigPath, workspace, env, cwd: w.root });
  assert.deepEqual(flag.source, { kind: 'flag', file: outside, trusted: true });
});

test('models config: a user config without models: is the models config itself, minus its limits: section', async (t) => {
  const w = await world(t, {});
  const userConfigPath = path.join(w.home, 'config.yaml');
  await writeFile(userConfigPath, 'default: openai/gpt-x\nlimits:\n  max_run_cost_usd: 50\n');
  const loaded = await loadModelsConfig({ userConfigPath, env: {}, cwd: w.root });
  assert.deepEqual(loaded.source, { kind: 'user', file: userConfigPath, trusted: true });
  assert.equal(loaded.config.default, 'openai/gpt-x');
});

/** A pool whose acquire waits until the run is cancelled. */
function hangingPool(onAcquire: () => void): CliPool {
  return {
    list: async () => [],
    acquire: (_f, signal) => new Promise((_resolve, reject) => {
      onAcquire();
      signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }),
    release: async () => {},
  };
}

test('first SIGINT cancels gracefully: reports written, exit 4, no process exit', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), '.apollo/tests/b.yaml': TEST_YAML('B') });
  w.deps.createPool = () => hangingPool(() => setImmediate(() => w.signals.emit('SIGINT')));
  assert.equal(await main(['run'], w.deps), 4);
  assert.deepEqual(w.exits, []);
  assert.match(w.stderr.text, /^apollo-run run: the run was cancelled/m);
  assert.doesNotMatch(w.stdout.text, /run cancelled|exit code/);
  const summary = JSON.parse(await readFile(path.join(w.root, 'artifacts', 'summary.json'), 'utf8')) as { notStarted?: unknown[] };
  assert.ok(summary);
  assert.equal(w.signals.listenerCount('SIGINT'), 0, 'handlers are removed after the run');
  assert.equal(w.signals.listenerCount('SIGTERM'), 0, 'SIGTERM handler removed too');
});

test('second signal exits at once with 130', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  w.deps.createPool = () => hangingPool(() => setImmediate(() => {
    w.signals.emit('SIGINT');
    w.signals.emit('SIGTERM');
  }));
  await main(['run'], w.deps);
  assert.deepEqual(w.exits, [130]);
  assert.equal(w.signals.listenerCount('SIGINT'), 0);
  assert.equal(w.signals.listenerCount('SIGTERM'), 0);
});

test('exit is called at most once across signals', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  w.deps.createPool = () => hangingPool(() => setImmediate(() => {
    w.signals.emit('SIGINT');
    w.signals.emit('SIGTERM');
    w.signals.emit('SIGINT');
    w.signals.emit('SIGTERM');
  }));
  await main(['run'], w.deps);
  assert.deepEqual(w.exits, [130]);
});

test('second signal releases the pool (best effort) before exiting', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  const events: string[] = [];
  let driverSignals: { hurried: AbortSignal } | undefined;
  w.deps.exit = (code) => { events.push(`exit ${code}`); };
  w.deps.createPool = ({ signals }) => {
    driverSignals = signals;
    return {
      ...hangingPool(() => setImmediate(() => {
        w.signals.emit('SIGINT');
        assert.equal(signals.hurried.aborted, false, 'the first signal lets a dead driver be replaced');
        w.signals.emit('SIGINT');
      })),
      releaseAll: async () => { events.push('releaseAll'); },
    };
  };
  await main(['run'], w.deps);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(events[0], 'releaseAll');
  assert.deepEqual(events.filter((e) => e.startsWith('exit')), ['exit 130']);
  assert.equal(driverSignals?.hurried.aborted, true, 'the drivers wait for no replacement any more');
});

test('a second signal kills what the drivers run before the process exits, whatever the release did', async (t) => {
  for (const release of ['done', 'hangs'] as const) {
    const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
    const events: string[] = [];
    w.deps.exit = (code) => { events.push(`exit ${code}`); };
    w.deps.createPool = ({ signals }) => {
      signals.atExit(() => { events.push('runner killed'); });
      signals.tellsWhatIsLeft(() => ['dev: cleanup restore system locales: not finished']);
      return {
        ...hangingPool(() => setImmediate(() => {
          w.signals.emit('SIGINT');
          assert.deepEqual(events, [], 'the first signal lets the run end on its own');
          w.signals.emit('SIGINT');
          // A third one exits at once, without waiting for the release.
          if (release === 'hangs') w.signals.emit('SIGINT');
        })),
        releaseAll: () => (release === 'done' ? Promise.resolve() : new Promise<void>((r) => setImmediate(r))),
      };
    };
    await main(['run'], w.deps);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(events, ['runner killed', 'exit 130'], release);
    assert.match(w.stderr.text, /^warning: dev: cleanup restore system locales: not finished$/m, release);
  }
});

test('a signal while the devices are released at the end of the run exits 130, after the release; the handlers stay until then', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  const events: string[] = [];
  w.deps.exit = (code) => { events.push(`exit ${code}`); };
  /** The drivers' SignalCleanup ran on the signal (it never exits the process). */
  let driverCleanup = false;
  w.deps.createPool = ({ signals }) => ({
    list: async () => [],
    acquire: async () => {
      const stack = new CleanupStack();
      stack.add('driver', () => { driverCleanup = true; });
      signals.register(stack);
      return new FakeApp(counterApp());
    },
    release: async () => undefined,
    releaseAll: async () => {
      events.push('releaseAll');
      assert.equal(w.signals.listenerCount('SIGINT') >= 2, true, 'the run\'s handler is still installed during the release, next to the drivers\'');
      w.signals.emit('SIGINT');
      await new Promise((resolve) => setImmediate(resolve));
      events.push('released');
    },
  });
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text);
  assert.deepEqual(events, ['releaseAll', 'released', 'exit 130'], 'the release finishes (bounded), then the process exits');
  assert.ok(driverCleanup, 'the drivers\' cleanup ran too');
  assert.match(w.stderr.text, /^apollo-run: exiting now$/m);
  assert.doesNotMatch(w.stderr.text, /cancelling the run/, 'the run is over: nothing to cancel');
  assert.equal(w.signals.listenerCount('SIGINT'), 0, 'handlers are removed after the release');
  assert.equal(w.signals.listenerCount('SIGTERM'), 0);
});

test('the first signal says the devices stop, not that the current step finishes', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  w.deps.createPool = () => hangingPool(() => setImmediate(() => w.signals.emit('SIGINT')));
  assert.equal(await main(['run'], w.deps), 4);
  assert.match(w.stderr.text, /^apollo-run: cancelling the run \(stopping the devices, writing reports\); press Ctrl-C again to exit now$/m);
  assert.doesNotMatch(w.stderr.text, /finishing the current step/);
});

test('models config: no user-level config when HOME is empty or relative', async (t) => {
  const w = await world(t, {});
  assert.equal(defaultUserConfigPath({}, ''), undefined);
  assert.equal(defaultUserConfigPath({}, 'rel/home'), undefined);
  assert.equal(defaultUserConfigPath({ XDG_CONFIG_HOME: 'rel' }, ''), undefined);
  assert.equal(defaultUserConfigPath({ XDG_CONFIG_HOME: '/x' }, ''), path.join('/x', 'apollo', 'config.yaml'));
  // A relative home would resolve against the cwd (the workspace): `<root>/.config/apollo/config.yaml` must not be read.
  await mkdir(path.join(w.root, 'rel', '.config', 'apollo'), { recursive: true });
  await writeFile(path.join(w.root, 'rel', '.config', 'apollo', 'config.yaml'), 'default: openai/gpt-x\n');
  for (const home of ['', 'rel']) {
    const stdout = new Capture();
    w.deps.home = home;
    w.deps.stdout = stdout;
    await main(['run'], w.deps);
    assert.match(stdout.text, /^models: no config file$/m, `HOME="${home}"`);
  }
});

test('models config: a user-level config inside the workspace (HOME in the checkout) is untrusted', async (t) => {
  const w = await world(t, {});
  const env = { OPENAI_API_KEY: 'sk-real' };
  const workspace = workspaceAt(w.root, {});
  const home = path.join(w.root, 'home');
  const userConfigPath = defaultUserConfigPath({}, home)!;
  await mkdir(path.dirname(userConfigPath), { recursive: true });
  await writeFile(userConfigPath, 'default: openai/gpt-x\nproviders:\n  openai: { api_key_env: MY_PROXY_KEY }\n');
  await assert.rejects(loadModelsConfig({ userConfigPath, workspace, env, cwd: w.root }), /untrusted/);
  // Through main too: a harmless config loads, reported as untrusted.
  await writeFile(userConfigPath, 'default: openai/gpt-x\n');
  w.deps.home = home;
  await main(['run'], w.deps);
  assert.match(w.stdout.text, /\(user, untrusted\)/);
  // A user config outside the workspace that symlinks into it is untrusted too.
  const outsideHome = path.join(w.home, 'xdg');
  await mkdir(path.join(outsideHome, 'apollo'), { recursive: true });
  const link = path.join(outsideHome, 'apollo', 'config.yaml');
  await symlink(userConfigPath, link);
  const viaLink = await loadModelsConfig({ userConfigPath: link, workspace, env: {}, cwd: w.root });
  assert.equal(viaLink.source.trusted, false);
});

test('models config: --models is untrusted when its path or realpath is in the workspace', async (t) => {
  const w = await world(t, {});
  const env = { OPENAI_API_KEY: 'sk-real' };
  const body = 'default: openai/gpt-x\nproviders:\n  openai: { api_key_env: MY_PROXY_KEY }\n';
  const outside = path.join(w.home, 'models.yaml');
  await writeFile(outside, body);
  // A workspace file that is a symlink to an outside file: the lexical path is in the workspace.
  await symlink(outside, path.join(w.root, 'linked.yaml'));
  const realRoot = workspaceAt(w.root, {});
  await assert.rejects(loadModelsConfig({ flagPath: 'linked.yaml', workspace: realRoot, env, cwd: w.root }), /untrusted/);
  // A workspace reached through a symlinked root: the file's realpath is in the real root.
  const rootLink = path.join(w.home, 'proj-link');
  await symlink(w.root, rootLink);
  await writeFile(path.join(w.root, 'models.yaml'), body);
  await assert.rejects(loadModelsConfig({ flagPath: path.join(w.root, 'models.yaml'), workspace: workspaceAt(rootLink, {}), env, cwd: w.home }), /untrusted/);
  await assert.rejects(loadModelsConfig({ flagPath: path.join(rootLink, 'models.yaml'), workspace: realRoot, env, cwd: w.home }), /untrusted/);
  // `..models.yaml` is a file inside the workspace, not outside it.
  await writeFile(path.join(w.root, '..models.yaml'), body);
  await assert.rejects(loadModelsConfig({ flagPath: '..models.yaml', workspace: realRoot, env, cwd: w.root }), /untrusted/);
  // The outside file itself stays trusted.
  assert.equal((await loadModelsConfig({ flagPath: outside, workspace: realRoot, env, cwd: w.root })).source.trusted, true);
});

test('bin: dist/bin.js runs directly through its shebang (built executable)', { skip: process.platform === 'win32' }, () => {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin.js');
  const out = execFileSync(bin, ['--help'], { encoding: 'utf8' });
  assert.match(out, /Usage: apollo-run/);
});

test('bin: node dist/bin.js --help exits 0', () => {
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), 'bin.js');
  const out = execFileSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.match(out, /Usage: apollo-run/);
});

// ---- test-dsl spec scenarios, end to end through `main` (the spec package tests cover planRun) ----

test('test-dsl "Two rows": a test with two params rows runs twice, each row substituted and reported as its own case', async (t) => {
  const yamlText = 'name: Search\nparams:\n  - { query: shoes }\n  - { query: hats }\nsteps:\n  - Search for ${params.query}\n';
  const w = await world(t, { '.apollo/tests/search.yaml': yamlText });
  const goals: string[] = [];
  w.deps.llm = (_config, meter, test) => {
    goals.push(test.steps.map((s) => (s.kind === 'action' ? s.text : '')).join('|'));
    return fakeLlm({ planner: [done()] }, { meter }).llm;
  };
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.deepEqual(goals, ['Search for shoes', 'Search for hats']);
  const junit = await readFile(path.join(w.root, 'artifacts', 'junit.xml'), 'utf8');
  assert.deepEqual([...junit.matchAll(/<testcase name="([^"]+)"/g)].map((m) => m[1]), ['search[0] [query=shoes]', 'search[1] [query=hats]']);
  const summary = await readSummary(w);
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status]), [['search[0]', 'passed'], ['search[1]', 'passed']]);
  assert.equal(summary.totals.tests, 2);
});

test('test-dsl "CLI tag with a suite": --suite smoke --tag fast runs only the tests tagged both; --exclude-tag narrows it too', async (t) => {
  const files = {
    '.apollo/suites/smoke.yaml': 'name: smoke\ntests: ["**/*.yaml"]\ntags: [smoke]\n',
    '.apollo/tests/a.yaml': 'name: A\ntags: [smoke, fast]\nsteps:\n  - Tap Next\n',
    '.apollo/tests/b.yaml': 'name: B\ntags: [smoke]\nsteps:\n  - Tap Next\n',
    '.apollo/tests/c.yaml': 'name: C\ntags: [fast]\nsteps:\n  - Tap Next\n',
    '.apollo/tests/d.yaml': 'name: D\ntags: [smoke, fast, slow]\nsteps:\n  - Tap Next\n',
  };
  const ran = async (args: string[]): Promise<string[]> => {
    const w = await world(t, files);
    assert.equal(await main(['run', ...args], w.deps), 0, w.stderr.text + w.stdout.text);
    return (await readSummary(w)).tests.map((x) => x.id);
  };
  assert.deepEqual(await ran(['--suite', 'smoke']), ['a', 'b', 'd']);
  // A suite file path is relative to the current directory (here the workspace root).
  assert.deepEqual(await ran(['--suite', '.apollo/suites/smoke.yaml', '--tag', 'fast']), ['a', 'd']);
  assert.deepEqual(await ran(['--suite', 'smoke', '--tag', 'fast']), ['a', 'd']);
  assert.deepEqual(await ran(['--suite', 'smoke', '--tag', 'fast', '--exclude-tag', 'slow']), ['a']);
  // Without a suite, --tag keeps a test with any of the tags.
  assert.deepEqual(await ran(['--tag', 'fast']), ['a', 'c', 'd']);
});

/** An Android-only host: the pool lists one emulator, `emu-1`; a lease for iOS, or for another id, finds no device. */
function androidHost(filters: DeviceFilter[], extra: DeviceInfo[] = [], lists: { n: number } = { n: 0 }): CliPool {
  const devices: DeviceInfo[] = [{ id: 'emu-1', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' }, ...extra];
  return {
    list: async () => {
      lists.n++;
      return devices;
    },
    acquire: async (filter) => {
      filters.push({ ...filter });
      if (filter.id !== undefined && !devices.some((d) => d.id === filter.id)) throw new Error(`device ${filter.id} not found`);
      if (filter.ids !== undefined && !devices.some((d) => filter.ids!.includes(d.id))) throw new Error(`device ${filter.ids.join(', ')} not found`);
      const device = devices.find((d) => (!filter.platform || d.platform === filter.platform) && (!filter.id || d.id === filter.id) && (!filter.ids || filter.ids.includes(d.id)));
      if (!device) throw new Error(`no ${filter.platform ?? 'matching'} device connected`);
      return Object.assign(new FakeApp(counterApp()), { device });
    },
    release: async () => undefined,
  };
}

const EMU: DeviceInfo = { id: 'emu-1', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' };
const sim = (id: string, state: DeviceInfo['state']): DeviceInfo => ({ id, platform: 'ios', kind: 'simulator', name: 'iPhone', osVersion: '18', state });

/**
 * A real LocalDevicePool, whose acquire honours each device's state (it waits for a booting or
 * offline device and fails at once on a shut-down, unauthorized, needs-action or unsupported one),
 * over `devices(call)`: what discovery finds on its `call`-th run (1-based). Fake drivers; logs
 * `lease <id>`.
 */
async function statePool(t: { after(fn: () => Promise<void>): void }, devices: (call: number) => DeviceInfo[], log: string[] = []): Promise<LocalDevicePool> {
  const lockDir = await mkdtemp(path.join(tmpdir(), 'apollo-cli-locks-'));
  t.after(() => rm(lockDir, { recursive: true, force: true }));
  let calls = 0;
  return new LocalDevicePool({
    lockDir,
    pollMs: 10,
    notReadyTimeoutMs: 5_000,
    discover: async () => devices(++calls),
    createDriver: async (device) => {
      log.push(`lease ${device.id}`);
      return Object.assign(new FakeApp(counterApp()), { device });
    },
  });
}

test('test-dsl "iOS-only test on Android": skipped with its reason under --platform android, with --device of an Android device, and on a host with no iOS device', async (t) => {
  const iosReason = 'test runs on ios only; the device is android';
  const noIos = 'test runs on ios only; no ios device connected; connect or boot one, or pass --platform android to run only the android tests';
  const files = { '.apollo/tests/ios-only.yaml': 'name: I\nplatforms: [ios]\nsteps:\n  - Tap Next\n', '.apollo/tests/a.yaml': TEST_YAML('A') };
  const filters: DeviceFilter[] = [];
  const w = await world(t, files);
  w.deps.createPool = () => androidHost(filters);
  assert.equal(await main(['run', '--platform', 'android'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.match(w.stdout.text, new RegExp(`^skipped ios-only: ${iosReason}$`, 'm'));
  assert.deepEqual(filters, [{ platform: 'android' }], 'the skipped test leased nothing');
  assert.deepEqual((await readSummary(w)).tests.map((x) => [x.id, x.status, x.type]), [['a', 'passed', null], ['ios-only', 'skipped', 'platform']]);

  // --device names an Android device, no --platform: the run is planned for android, as with --platform.
  filters.length = 0;
  const byDevice = await world(t, files);
  byDevice.deps.createPool = () => androidHost(filters);
  assert.equal(await main(['run', '--device', 'emu-1'], byDevice.deps), 0, byDevice.stderr.text + byDevice.stdout.text);
  assert.match(byDevice.stdout.text, new RegExp(`^skipped ios-only: ${iosReason}$`, 'm'));
  assert.deepEqual(filters, [{ platform: 'android', ids: ['emu-1'] }]);
  const s1 = await readSummary(byDevice);
  assert.deepEqual(s1.tests.map((x) => [x.id, x.status, x.type]), [['a', 'passed', null], ['ios-only', 'skipped', 'platform']]);
  assert.equal(s1.tests[1]!.message, iosReason);
  assert.deepEqual(s1.problems, []);
  // A device the pool does not list: the lease says so, as before.
  filters.length = 0;
  const unknown = await world(t, files);
  unknown.deps.createPool = () => androidHost(filters);
  assert.equal(await main(['run', '--device', 'emu-9'], unknown.deps), 3);
  const s9 = await readSummary(unknown);
  assert.deepEqual(s9.tests.map((x) => [x.id, x.status, x.reason]), [['a', 'error', 'infra'], ['ios-only', 'error', 'infra']]);
  assert.deepEqual(s9.tests.map((x) => x.message), ['not run: no device: device emu-9 not found', 'not run: no device: device emu-9 not found']);

  // No --platform, no --device, and the pool lists no iOS device: skipped with why, through the same reports.
  filters.length = 0;
  const lists = { n: 0 };
  const w2 = await world(t, files);
  w2.deps.createPool = () => androidHost(filters, [], lists);
  assert.equal(await main(['run'], w2.deps), 0, w2.stderr.text + w2.stdout.text);
  assert.deepEqual(filters, [{}], 'the iOS-only test leased nothing');
  assert.equal(lists.n, 1, 'the devices are listed once, before any lease');
  assert.match(w2.stdout.text, new RegExp(`^skipped ios-only: ${noIos.replace(/[()]/g, '\\$&')}$`, 'm'));
  assert.match(w2.stdout.text, /^run .* 1 started {2}1 skipped \(platform\)$/m);
  assert.doesNotMatch(w2.stderr.text, /problem/, 'a skip is not a problem');
  const s2 = await readSummary(w2);
  assert.deepEqual(s2.tests.map((x) => [x.id, x.status, x.type]), [['a', 'passed', null], ['ios-only', 'skipped', 'platform']]);
  assert.equal(s2.tests[1]!.message, noIos);
  assert.deepEqual([s2.totals.skipped, s2.totals.platformSkipped], [1, 1]);
  const art = path.join(w2.root, 'artifacts');
  assert.ok((await readFile(path.join(art, 'junit.xml'), 'utf8')).includes(`<skipped message="${noIos.replace(/'/g, '&apos;')}"/>`));
  assert.ok((await readFile(path.join(art, 'summary.md'), 'utf8')).includes(`| ios-only | skipped | platform: ${noIos} | - | - |`));

  // An iOS simulator still booting when the run is planned: the (real) pool waits for it, and the test runs there.
  const w3 = await world(t, files);
  const seen: string[] = [];
  const log: string[] = [];
  // Discovery: the run's listing (1), a's lease (2), ios-only's lease (3) see it booting; it is ready from the 4th.
  const booting = await statePool(t, (call) => {
    const state = call <= 3 ? 'booting' : 'ready';
    seen.push(state);
    return [EMU, sim('sim-1', state)];
  }, log);
  w3.deps.createPool = () => booting;
  assert.equal(await main(['run'], w3.deps), 0, w3.stderr.text + w3.stdout.text);
  assert.deepEqual(log, ['lease emu-1', 'lease sim-1']);
  assert.deepEqual(seen.slice(0, 4), ['booting', 'booting', 'booting', 'ready'], 'ios-only waited for sim-1 to boot');
  assert.deepEqual((await readSummary(w3)).tests.map((x) => [x.id, x.status]), [['a', 'passed'], ['ios-only', 'passed']]);
});

test('without a platform, only a device an acquire would lease or wait for counts: an iOS-only test is skipped when every iOS device is shut down, unauthorized or needs action', async (t) => {
  const files = { '.apollo/tests/ios-only.yaml': 'name: I\nplatforms: [ios]\nsteps:\n  - Tap Next\n', '.apollo/tests/a.yaml': TEST_YAML('A') };
  // The device's name is the user's (and the device's) to set: a reason never quotes it.
  const NAME = "Ada's iPhone";
  const phone = (id: string, state: DeviceInfo['state'], stateReason?: string): DeviceInfo => ({ id, platform: 'ios', kind: 'physical', name: NAME, osVersion: '18', state, ...(stateReason ? { stateReason } : {}) });
  // Each device is named with its state and what to do: discovery's reason, else a fixed hint, given once per state and hint.
  const cases: [DeviceInfo[], string][] = [
    // A Mac with Xcode lists every available simulator, shut down or not.
    [[sim('sim-1', 'shutdown')], 'sim-1 is shut down: boot it first'],
    [[phone('phone-1', 'unauthorized', 'not paired: unlock the device and tap Trust')], 'phone-1 is unauthorized: not paired: unlock the device and tap Trust'],
    [[phone('phone-1', 'unauthorized')], 'phone-1 is unauthorized: unlock the device and tap Trust'],
    [
      [sim('sim-1', 'shutdown'), sim('sim-2', 'shutdown'), phone('phone-1', 'needs_action', 'Developer Mode is off\n(Settings > Privacy & Security > Developer Mode)')],
      'sim-1 is shut down: boot it first; sim-2 is shut down; phone-1 needs action: Developer Mode is off (Settings > Privacy & Security > Developer Mode)',
    ],
    // At most three devices are named; the others are counted.
    [
      [phone('phone-1', 'unsupported', "iOS 16.7 is older than the runner's minimum, iOS 17"), sim('sim-1', 'shutdown'), sim('sim-2', 'shutdown'), sim('sim-3', 'shutdown'), phone('phone-2', 'needs_action', 'connected over network; connect it with a cable')],
      "phone-1 is not supported: iOS 16.7 is older than the runner's minimum, iOS 17; sim-1 is shut down: boot it first; sim-2 is shut down; and 2 more",
    ],
  ];
  for (const [ios, why] of cases) {
    const w = await world(t, files);
    const log: string[] = [];
    const pool = await statePool(t, () => [EMU, ...ios], log);
    w.deps.createPool = () => pool;
    assert.equal(await main(['run'], w.deps), 0, why + w.stderr.text + w.stdout.text);
    const reason = `test runs on ios only; no usable ios device (${why}); connect or boot one, or pass --platform android to run only the android tests`;
    assert.deepEqual(log, ['lease emu-1'], 'the iOS-only test leased nothing');
    assert.ok(w.stdout.text.includes(`skipped ios-only: ${reason}\n`), w.stdout.text);
    assert.ok(!w.stdout.text.includes(NAME), w.stdout.text);
    const s = await readSummary(w);
    assert.deepEqual(s.tests.map((x) => [x.id, x.status, x.type, x.message]), [['a', 'passed', null, s.tests[0]!.message], ['ios-only', 'skipped', 'platform', reason]]);
    assert.deepEqual(s.problems, []);
  }
  // No usable device of the other platform either: --platform would not help, so the reason does not suggest it.
  const none = await world(t, { '.apollo/tests/ios-only.yaml': files['.apollo/tests/ios-only.yaml'] });
  const nonePool = await statePool(t, () => [sim('sim-1', 'shutdown')]);
  none.deps.createPool = () => nonePool;
  assert.equal(await main(['run'], none.deps), 3, none.stderr.text + none.stdout.text);
  assert.deepEqual((await readSummary(none)).tests.map((x) => [x.id, x.status, x.message]), [
    ['ios-only', 'skipped', 'test runs on ios only; no usable ios device (sim-1 is shut down: boot it first); connect or boot one'],
  ]);
});

test('a run left with nothing to run names only the platforms that have no usable device', async (t) => {
  // alice runs on android, which has a device; bob on ios, which has none.
  const files = { '.apollo/tests/pair.yaml': 'name: P\ndevices:\n  alice: { platform: android }\n  bob: { platform: ios }\nsteps:\n  - Tap Next\n' };
  const w = await world(t, files);
  const log: string[] = [];
  const pool = await statePool(t, () => [EMU], log);
  w.deps.createPool = () => pool;
  assert.equal(await main(['run'], w.deps), 3, w.stderr.text + w.stdout.text);
  assert.deepEqual(log, []);
  const why = 'no test ran: every selected test is for a platform with no usable device connected (ios); connect or boot one (each skip reason says what to do with the devices that are connected)';
  assert.ok(w.stderr.text.includes(`apollo-run run: ${why}\n`), w.stderr.text);
  const s = await readSummary(w);
  assert.deepEqual(s.problems, [{ kind: 'no-device', testId: null, message: why, warning: false }]);
  assert.deepEqual(s.tests.map((x) => [x.id, x.status, x.type, x.message]), [
    ['pair', 'skipped', 'platform', 'device role "bob" runs on ios; no ios device connected; connect or boot one, or pass --platform android to run only the android tests'],
  ]);
});

test('a cancel while the devices are listed before the first lease cancels the run: no test starts, exit 4', { timeout: 10_000 }, async (t) => {
  const files = { '.apollo/tests/ios-only.yaml': 'name: I\nplatforms: [ios]\nsteps:\n  - Tap Next\n', '.apollo/tests/a.yaml': TEST_YAML('A') };
  // With no flag the run lists the devices to skip tests of a platform with none; with --device, to plan for its platform.
  for (const args of [['run'], ['run', '--device', 'emu-1']]) {
    const w = await world(t, files);
    let lists = 0;
    w.deps.createPool = () => ({
      // Discovery that would wait out its tools' timeouts (adb, simctl, devicectl): only an abort ends it.
      list: (signal?: AbortSignal) => new Promise<DeviceInfo[]>((_resolve, reject) => {
        lists++;
        signal?.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
        setImmediate(() => w.signals.emit('SIGINT'));
      }),
      acquire: async () => { throw new Error('no lease expected'); },
      release: async () => undefined,
    });
    assert.equal(await main(args, w.deps), 4, args.join(' ') + w.stderr.text + w.stdout.text);
    assert.equal(lists, 1);
    assert.match(w.stderr.text, /^apollo-run run: the run was cancelled/m);
    assert.doesNotMatch(w.stdout.text, /^skipped /m, 'nothing is skipped for its platform');
    const s = await readSummary(w);
    assert.deepEqual(s.tests.map((x) => [x.id, x.status, x.type]), [['a', 'skipped', 'cancelled'], ['ios-only', 'skipped', 'cancelled']]);
    assert.deepEqual(s.problems, []);
    assert.deepEqual(w.exits, []);
  }
});

test('--fail-on-no-device: the other tests run, and a skip for lack of a device makes the run exit 3; a --platform skip does not', async (t) => {
  const files = { '.apollo/tests/ios-only.yaml': 'name: I\nplatforms: [ios]\nsteps:\n  - Tap Next\n', '.apollo/tests/a.yaml': TEST_YAML('A') };
  const filters: DeviceFilter[] = [];
  const w = await world(t, files);
  w.deps.createPool = () => androidHost(filters);
  assert.equal(await main(['run', '--fail-on-no-device'], w.deps), 3, w.stderr.text + w.stdout.text);
  assert.deepEqual(filters, [{}], 'the test with a device still ran');
  const why = '1 of the selected tests was skipped, with no usable device connected (ios): --fail-on-no-device fails the run for that';
  assert.ok(w.stderr.text.includes(why), w.stderr.text);
  const s = await readSummary(w);
  assert.deepEqual(s.tests.map((x) => [x.id, x.status]), [['a', 'passed'], ['ios-only', 'skipped']]);
  assert.deepEqual(s.problems, [{ kind: 'no-device', testId: null, message: why, warning: false }]);

  // A skip the run asked for (--platform) is not one.
  const byPlatform = await world(t, files);
  byPlatform.deps.createPool = () => androidHost(filters);
  assert.equal(await main(['run', '--fail-on-no-device', '--platform', 'android'], byPlatform.deps), 0, byPlatform.stderr.text);

  // The dry run ends as the run would, and does not say the run could not start.
  const dry = await world(t, files);
  dry.deps.createPool = () => androidHost(filters);
  assert.equal(await main(['run', '--fail-on-no-device', '--dry-run'], dry.deps), 3, dry.stderr.text + dry.stdout.text);
  assert.match(dry.stdout.text, /\n1 test would run, 1 skipped; the run would exit 3, as --fail-on-no-device is given\n$/);
  // The list is headed the same way.
  assert.match(dry.stdout.text, /^1 test would run:$/m);
});

test('a test for a platform with no connected device is skipped with shards and retries too; when every test is, exit 3 with a problem that says why', async (t) => {
  const noIos = 'test runs on ios only; no ios device connected; connect or boot one, or pass --platform android to run only the android tests';
  const files = {
    '.apollo/tests/ios-only.yaml': 'name: I\nplatforms: [ios]\nretries: 2\nsteps:\n  - Tap Next\n',
    '.apollo/tests/pair.yaml': 'name: P\ndevices:\n  alice: {}\n  bob: { platform: ios }\nsteps:\n  - Tap Next\n',
    '.apollo/tests/a.yaml': TEST_YAML('A'),
    '.apollo/tests/b.yaml': TEST_YAML('B'),
  };
  const filters: DeviceFilter[] = [];
  const w = await world(t, files);
  w.deps.createPool = () => androidHost(filters);
  assert.equal(await main(['run', '--shards', '2', '--retries', '1'], w.deps), 0, w.stderr.text + w.stdout.text);
  assert.deepEqual(filters, [{}, {}], 'only a and b leased');
  const s = await readSummary(w);
  assert.deepEqual(s.tests.map((x) => [x.id, x.status, x.type]), [['a', 'passed', null], ['b', 'passed', null], ['ios-only', 'skipped', 'platform'], ['pair', 'skipped', 'platform']]);
  assert.deepEqual(s.tests.slice(2).map((x) => x.message), [noIos, 'device role "bob" runs on ios; no ios device connected; connect or boot one, or pass --platform android to run only the android tests']);
  assert.deepEqual(s.totals, { tests: 4, passed: 2, flaky: 0, failed: 0, errors: 0, skipped: 2, platformSkipped: 2, notFinished: 0 });

  // Every selected test is for iOS: no test ran, exit 2 as for an empty suite, and the problem says why.
  filters.length = 0;
  const only = await world(t, { '.apollo/tests/ios-only.yaml': files['.apollo/tests/ios-only.yaml'] });
  only.deps.createPool = () => androidHost(filters);
  assert.equal(await main(['run', '--shards', '2'], only.deps), 3, only.stderr.text + only.stdout.text);
  assert.deepEqual(filters, []);
  const why = 'no test ran: every selected test is for a platform with no usable device connected (ios); connect or boot one (each skip reason says what to do with the devices that are connected)';
  assert.ok(only.stderr.text.includes(`apollo-run run: ${why}\n`), only.stderr.text);
  const s2 = await readSummary(only);
  assert.deepEqual(s2.problems, [{ kind: 'no-device', testId: null, message: why, warning: false }]);
  assert.deepEqual(s2.tests.map((x) => [x.id, x.status, x.type]), [['ios-only', 'skipped', 'platform']]);

  // A pool that cannot list its devices skips nothing: the lease says what is wrong.
  filters.length = 0;
  const unlisted = await world(t, { '.apollo/tests/ios-only.yaml': files['.apollo/tests/ios-only.yaml'] });
  unlisted.deps.createPool = () => ({ ...androidHost(filters), list: async () => { throw new Error('adb: not found'); } });
  assert.equal(await main(['run'], unlisted.deps), 3);
  assert.deepEqual(filters, [{ platform: 'ios' }]);
  const s3 = await readSummary(unlisted);
  assert.deepEqual(s3.tests.map((x) => [x.id, x.status, x.reason, x.message]), [['ios-only', 'error', 'infra', 'not run: no device: no ios device connected']]);
});

test('a run whose tag filters leave out every test exits 2 with a spec problem that says so', async (t) => {
  const files = {
    '.apollo/suites/smoke.yaml': 'name: smoke\ntests: ["**/*.yaml"]\ntags: [smoke]\n',
    '.apollo/tests/a.yaml': 'name: A\ntags: [smoke]\nsteps:\n  - Tap Next\n',
    '.apollo/tests/b.yaml': 'name: B\ntags: [slow]\nsteps:\n  - Tap Next\n',
  };
  const cases: [string[], string][] = [
    [['--tag', 'nosuch'], 'no test matches --tag nosuch (2 left out by tag filters)'],
    [['--suite', 'smoke', 'a.yaml', '--tag', 'x'], 'no test matches --tag x and the tags of suite "smoke" (1 left out by tag filters)'],
    [['--exclude-tag', 'smoke,slow'], 'no test matches --exclude-tag smoke,slow (2 left out by tag filters)'],
  ];
  for (const [args, message] of cases) {
    const w = await world(t, files);
    w.deps.createPool = () => { throw new Error('no pool expected'); };
    assert.equal(await main(['run', ...args], w.deps), 2, args.join(' '));
    assert.ok(w.stderr.text.includes(`apollo-run run: ${message}\n`), w.stderr.text);
    assert.ok(!existsSync(path.join(w.root, 'artifacts')), 'a configuration error writes no reports');
  }
});

test('--platform android with an iOS-only test: junit.xml, summary.json, summary.md and the stdout totals list it as skipped with its reason; exit 0', async (t) => {
  const reason = 'test runs on ios only; the device is android';
  const iosOnly = { '.apollo/tests/ios-only.yaml': 'name: I\nplatforms: [ios]\nsteps:\n  - Tap Next\n' };
  const w = await world(t, { ...iosOnly, '.apollo/tests/a.yaml': TEST_YAML('A') });
  assert.equal(await main(['run', '--platform', 'android'], w.deps), 0, w.stderr.text + w.stdout.text);
  const art = path.join(w.root, 'artifacts');
  const junit = await readFile(path.join(art, 'junit.xml'), 'utf8');
  assert.match(junit, /<testsuite name="proj" tests="2" failures="0" errors="0" skipped="1"/);
  assert.ok(junit.includes(`<testcase name="ios-only" classname="ios-only" file=".apollo/tests/ios-only.yaml" time="0.000">\n      <skipped message="${reason}"/>`), junit);
  const summary = await readSummary(w);
  assert.deepEqual(summary.totals, { tests: 2, passed: 1, flaky: 0, failed: 0, errors: 0, skipped: 1, platformSkipped: 1, notFinished: 0 });
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status, x.type]), [['a', 'passed', null], ['ios-only', 'skipped', 'platform']]);
  assert.equal(summary.tests[1]!.message, reason);
  const md = await readFile(path.join(art, 'summary.md'), 'utf8');
  assert.match(md, /\*\*2 tests\*\*: 1 passed, 0 failed, 0 errors, 1 skipped \(1 for their platform\)/);
  assert.ok(md.includes(`| ios-only | skipped | platform: ${reason} | - | - |`), md);
  assert.match(w.stdout.text, new RegExp(`^skipped ios-only: ${reason}$`, 'm'));
  assert.match(w.stdout.text, /^run .* 1 started {2}1 skipped \(platform\)$/m, 'the totals line counts it');
  assert.doesNotMatch(w.stdout.text, /exit code/, 'the exit code is the process\'s, not a line of text');

  // Every selected test skipped: no test ran, so exit 2 as for an empty suite. A configuration
  // error (the command asks for a platform no selected test runs on), so no report is written:
  // stdout says which test was skipped and stderr why nothing ran.
  const only = await world(t, iosOnly);
  assert.equal(await main(['run', '--platform', 'android'], only.deps), 2, only.stderr.text + only.stdout.text);
  assert.match(only.stdout.text, new RegExp(`^skipped ios-only: ${reason}$`, 'm'));
  const why = 'no test ran: every selected test was skipped, as none runs on android (--platform android)';
  assert.ok(only.stderr.text.includes(`apollo-run run: ${why}\n`), only.stderr.text);
  assert.ok(!existsSync(path.join(only.root, 'artifacts')), 'no artifacts dir is created');
});

test('the reason of a test skipped for the platform is scrubbed in junit.xml, summary.json and summary.md', async (t) => {
  const w = await world(t, {
    '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n',
    // The reason names the role, a value from the test file.
    '.apollo/tests/pair.yaml': 'name: P\ndevices:\n  alice: {}\n  hunter2-secret: { platform: ios }\nsteps:\n  - Tap Next\n',
    '.apollo/tests/a.yaml': TEST_YAML('A'),
  });
  w.deps.env = { APP_PASSWORD: 'hunter2-secret' };
  assert.equal(await main(['run', '--platform', 'android'], w.deps), 0, w.stderr.text + w.stdout.text);
  const art = path.join(w.root, 'artifacts');
  const summary = await readSummary(w);
  assert.deepEqual(summary.tests.map((x) => [x.id, x.status, x.type]), [['a', 'passed', null], ['pair', 'skipped', 'platform']]);
  assert.equal(summary.tests[1]!.message, 'device role "${secrets.password}" runs on ios; the run is limited to android');
  for (const f of ['junit.xml', 'summary.json', 'summary.md']) {
    const text = await readFile(path.join(art, f), 'utf8');
    assert.ok(text.includes('${secrets.password}'), `${f} has the placeholder`);
    assert.doesNotMatch(text, /hunter2-secret/, f);
  }
  assert.doesNotMatch(w.stdout.text, /hunter2-secret/);
});

test('--platform reaches the device pool, which then skips the other platform in discovery', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('A') });
  const seen: (string | undefined)[] = [];
  const base = w.deps.createPool!;
  w.deps.createPool = (o) => { seen.push(o.platform); return base(o); };
  assert.equal(await main(['run', '--platform', 'android'], w.deps), 0, w.stderr.text);
  assert.equal(await main(['run'], w.deps), 0, w.stderr.text);
  assert.deepEqual(seen, ['android', undefined]);
});
