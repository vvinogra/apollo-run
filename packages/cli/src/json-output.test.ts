// `apollo-run` for a program, through main() with fake devices and a scripted fake planner
// (openspec/specs/ci-reporting and cli-setup): `run --json` prints exactly one JSON document, the
// run's result; `run --dry-run` prints the plan and touches nothing; every error has a stable code,
// in the error document with `--json` and as `apollo-run <command>: <message>` and a hint without;
// and what the CLI prints validates against the published schema files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import type { DeviceInfo } from '@apollo-run/devices';
import { CLI_ERROR_SCHEMA_VERSION, ERROR_CODES, ERROR_CODE_NAMES, type DoctorReport, type ErrorCode } from '@apollo-run/runner';
import { publishedSchemaViolations } from '@apollo-run/runner/testing';
import { ENTRY_ERROR_CODES, ERROR_DOCUMENT_VERSION, errorDocumentText, errorText, wantsJson } from './args.js';
import { ERROR_CODES_HELP, HELP_TOPICS, RUN_USAGE } from './help.js';
import { UNEXPECTED_ERROR_HINT, jsonRequested, main, unexpectedError, type CliDeps, type CliPool } from './main.js';
import { parseRunArgs } from './run-command.js';

const RESULT = 'run-result.v1.schema.json';
const PLAN = 'run-plan.v1.schema.json';
const ERROR = 'cli-error.v1.schema.json';

function counterApp(): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'main',
    screens: { main: { render: () => [{ key: 'next', className: 'android.widget.Button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 } }] } },
  };
}
const NEXT = new FakeApp(counterApp()).find('next').index;
const base = { plan: 'THE-PLAN', think: 'THE-REASONING' };
const tap = (): FakeStep => reply({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } });
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });
const failed = (reason = 'error banner shown'): FakeStep => reply({ ...base, decision: { status: 'failed', reason } });

/** A stream that keeps every write. */
class Stream {
  chunks: string[] = [];
  write(s: string): void { this.chunks.push(s); }
  get text(): string { return this.chunks.join(''); }
  clear(): void { this.chunks = []; }
}

const EMU: DeviceInfo = { id: 'emu-1', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' };

interface World {
  dir: string;
  root: string;
  home: string;
  artifacts: string;
  stdout: Stream;
  stderr: Stream;
  signals: EventEmitter;
  /** The ids of the tests a planner was made for, in order: the tests that ran. */
  ran: string[];
  /** What the pool was asked: `list`, `acquire`, `release`. */
  poolCalls: string[];
  /** The devices the pool lists. */
  listed: DeviceInfo[];
  /** Per test id, one planner script per attempt (the last repeats). Default: tap, then done. */
  scripts: Record<string, FakeStep[][]>;
  deps: Partial<CliDeps>;
  /** `apollo-run <args>` with fresh streams. */
  cli(...args: string[]): Promise<number>;
  /** stdout, parsed as the one JSON document it must be. */
  json<T = Record<string, unknown>>(): T;
}

const TEST_YAML = (name: string, extra = ''): string => `name: ${name}\n${extra}steps:\n  - Tap Next\n`;
const THREE = { '.apollo/tests/a.yaml': TEST_YAML('a'), '.apollo/tests/b.yaml': TEST_YAML('b', 'retries: 1\n'), '.apollo/tests/c.yaml': TEST_YAML('c') };

/** A temp workspace with `files` (relative to the root), a home outside it and fake deps. */
async function world(t: { after(fn: () => Promise<void>): void }, files: Record<string, string>): Promise<World> {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-json-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(root, { recursive: true });
  await mkdir(home, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  const stdout = new Stream();
  const stderr = new Stream();
  const signals = new EventEmitter();
  const ran: string[] = [];
  const poolCalls: string[] = [];
  const scripts: Record<string, FakeStep[][]> = {};
  const attempts = new Map<string, number>();
  const w: World = {
    dir, root, home, artifacts: path.join(root, 'artifacts'), stdout, stderr, signals, ran, poolCalls, scripts,
    listed: [EMU],
    deps: {},
    cli: (...args) => {
      attempts.clear();
      stdout.clear();
      stderr.clear();
      return main(args, w.deps);
    },
    json: <T>() => {
      assert.equal(stdout.chunks.length, 1, `stdout is written once, with the document: ${JSON.stringify(stdout.chunks).slice(0, 300)}`);
      assert.ok(stdout.text.endsWith('}\n'), 'the document ends the output');
      return JSON.parse(stdout.text) as T;
    },
  };
  const pool: CliPool = {
    list: async () => { poolCalls.push('list'); return w.listed; },
    acquire: async () => { poolCalls.push('acquire'); return new FakeApp(counterApp()); },
    release: async () => { poolCalls.push('release'); },
  };
  w.deps = {
    cwd: root,
    env: {},
    home,
    stdout,
    stderr,
    signals,
    exit: () => {},
    createPool: () => pool,
    llm: (_config, meter, test) => {
      ran.push(test.id);
      const n = attempts.get(test.id) ?? 0;
      attempts.set(test.id, n + 1);
      const list = scripts[test.id] ?? [[tap(), done()]];
      return fakeLlm({ planner: [...list[Math.min(n, list.length - 1)]!] }, { meter }).llm;
    },
    testOptions: { graceMs: 50 },
    liveSummaryIntervalMs: 0,
    // A mitmdump that is not installed.
    networkCapture: { command: path.join(dir, 'no-such-mitmdump'), commandArgs: [], env: {}, tmpRoot: dir, exitTarget: new EventEmitter() as never },
  };
  return w;
}

/** Every file under `dir` with its size and modification time: what "nothing was written" compares. */
function files(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const name of readdirSync(at).sort()) {
      const p = path.join(at, name);
      const st = statSync(p);
      if (st.isDirectory()) { out[`${path.relative(dir, p)}/`] = 'dir'; walk(p); } else out[path.relative(dir, p)] = `${st.size} ${st.mtimeMs}`;
    }
  };
  walk(dir);
  return out;
}

const valid = (document: unknown, file: string, what: string): void => assert.deepEqual(publishedSchemaViolations(document, file), [], `${what}: against ${file}`);

interface ResultDoc {
  schemaVersion: number;
  message: string;
  outcome: string;
  exitCode: number;
  cancelled: boolean;
  totals: Record<string, number>;
  notPassed: { id: string; status: string; type: string | null; attempts: number | null; devices: { id: string }[]; artifactsDir: string | null; message: string }[];
  problems: { code: string; message: string; hint: string | null; retryable: boolean; testId: string | null; warning: boolean }[];
  reports: { junit: string; summary: string; json: string } | null;
  next: string[];
}
interface ErrorDoc { schemaVersion: number; exitCode: number; error: { code: string; message: string; hint: string | null; retryable: boolean } }

// ---- 1. run --json ----

test('run --json, a passing run: stdout is exactly one JSON document, the result; everything a person reads is on stderr', async (t) => {
  const w = await world(t, THREE);
  assert.equal(await w.cli('run', '--json'), 0, w.stderr.text);
  const doc = w.json<ResultDoc>();
  valid(doc, RESULT, 'a passing run');
  assert.deepEqual([doc.schemaVersion, doc.outcome, doc.exitCode, doc.cancelled], [1, 'passed', 0, false]);
  assert.deepEqual(doc.totals, { tests: 3, passed: 3, flaky: 0, failed: 0, errors: 0, skipped: 0, platformSkipped: 0 });
  assert.deepEqual([doc.notPassed, doc.problems, doc.next], [[], [], []]);
  assert.deepEqual(doc.reports, { junit: 'artifacts/junit.xml', summary: 'artifacts/summary.md', json: 'artifacts/summary.json' });
  // What stdout has without --json is on stderr: the informational lines, the totals, the report paths; and the progress lines.
  assert.match(w.stderr.text, /^models: /m);
  assert.match(w.stderr.text, /^running 3 tests$/m);
  assert.match(w.stderr.text, /^\[3\/3\] c: passed /m);
  assert.match(w.stderr.text, /^reports:\n {2}.*junit\.xml\n {2}.*summary\.md\n {2}.*summary\.json$/m);
  assert.doesNotMatch(w.stderr.text + w.stdout.text, /exit code/);
  // The document is the last thing written, and summary.json says the same.
  const summary = JSON.parse(readFileSync(path.join(w.artifacts, 'summary.json'), 'utf8')) as { outcome: string; exitCode: number };
  assert.deepEqual([summary.outcome, summary.exitCode], [doc.outcome, doc.exitCode]);
});

test('run --json, a failing run: the test that did not pass with its attempts, device and directory, and what to do next; exit 1', async (t) => {
  const w = await world(t, THREE);
  w.scripts.b = [[failed()], [failed('the total is wrong')]];
  assert.equal(await w.cli('run', '--json'), 1, w.stderr.text);
  const doc = w.json<ResultDoc>();
  valid(doc, RESULT, 'a failing run');
  assert.deepEqual([doc.outcome, doc.exitCode], ['failed', 1]);
  assert.deepEqual(doc.notPassed.map((x) => [x.id, x.status, x.type, x.attempts, x.devices.map((d) => d.id), x.artifactsDir]), [
    ['b', 'failed', 'step', 2, ['fake-1'], 'artifacts/attempts/2/b'],
  ]);
  assert.match(doc.notPassed[0]!.message, /the total is wrong/);
  assert.equal(doc.totals.passed, 2);
  const next = [
    'Results: artifacts/summary.md (for a program: artifacts/summary.json)',
    'Open the report: apollo-run report artifacts',
    'Rerun what did not pass: apollo-run run --last-failed (with your other flags)',
  ];
  assert.deepEqual(doc.next, next);
  // The same lines end stderr.
  assert.ok(w.stderr.text.endsWith(`${next.join('\n')}\n`), w.stderr.text);
});

test('run --json --quiet: no progress line, no informational line and no next step on stderr; stdout is still the one document', async (t) => {
  const w = await world(t, THREE);
  w.scripts.b = [[failed()]];
  assert.equal(await w.cli('run', '--json', '-q'), 1);
  valid(w.json(), RESULT, 'a quiet failing run');
  assert.doesNotMatch(w.stderr.text, /^\[\d\/\d\] |^running |^models: |^Results: |^Open the report|^Rerun /m);
  assert.match(w.stderr.text, /^reports:$/m, 'the report paths stay');
  assert.equal(w.json<ResultDoc>().next.length, 3, 'the document has the next steps whatever --quiet says');
});

test('run --json, a configuration error: a result with outcome config_error and the problem\'s code; nothing is written', async (t) => {
  const w = await world(t, THREE);
  const before = files(w.dir);
  assert.equal(await w.cli('run', 'nope.yaml', '--json'), 2);
  const doc = w.json<ResultDoc>();
  valid(doc, RESULT, 'a configuration error');
  assert.deepEqual([doc.outcome, doc.exitCode, doc.reports, doc.totals.tests], ['config_error', 2, null, 0]);
  assert.deepEqual(doc.problems.map((p) => [p.code, p.retryable, p.hint]), [['test_not_found', false, ERROR_CODES.test_not_found.hint]]);
  assert.match(doc.problems[0]!.message, /^test not found: nope\.yaml/);
  assert.deepEqual(files(w.dir), before, 'no artifacts dir, no report');
  assert.deepEqual(w.poolCalls, []);
  // The person-readable line is still on stderr: the error, then its hint.
  assert.match(w.stderr.text, /^apollo-run run: test not found: nope\.yaml\n(.*\n)*Run "apollo-run list" to see the tests; /m);
});

test('run --json, a cancelled run: outcome stopped, cancelled true, cancelled_by_signal (retryable); exit 4', async (t) => {
  const w = await world(t, THREE);
  // Ctrl-C while the first test starts: it is cut short, the others do not start.
  w.deps.llm = (_config, meter) => {
    setImmediate(() => w.signals.emit('SIGINT'));
    return fakeLlm({ planner: [tap(), done()] }, { meter }).llm;
  };
  assert.equal(await w.cli('run', '--json'), 4, w.stderr.text);
  const doc = w.json<ResultDoc>();
  valid(doc, RESULT, 'a cancelled run');
  assert.deepEqual([doc.outcome, doc.exitCode, doc.cancelled], ['stopped', 4, true]);
  const stop = doc.problems.filter((p) => p.code === 'cancelled_by_signal');
  assert.equal(stop.length, 1);
  assert.equal(stop[0]!.retryable, true);
  assert.ok(doc.notPassed.some((x) => x.status === 'skipped' && x.type === 'cancelled'), 'the tests that did not start are listed');
  assert.match(w.stderr.text, /^apollo-run: cancelling the run /m);
  assert.match(w.stderr.text, /^apollo-run run: the run was cancelled: \d tests? did not start\nRun the command again; with --last-failed /m);
});

test('run --json --last-failed with nothing to rerun: a result with outcome passed and zero totals; with no summary: the error document', async (t) => {
  const w = await world(t, THREE);
  assert.equal(await w.cli('run', '--last-failed', '--json'), 2);
  const none = w.json<ErrorDoc>();
  valid(none, ERROR, 'no previous run');
  assert.deepEqual([none.schemaVersion, none.exitCode, none.error.code, none.error.retryable], [1, 2, 'no_previous_run', false]);
  assert.equal(none.error.message, '--last-failed needs the previous run\'s summary, and there is no artifacts/summary.json');
  assert.equal(none.error.hint, ERROR_CODES.no_previous_run.hint);
  assert.equal(w.stderr.text, `apollo-run run: ${none.error.message}\n${none.error.hint}\n`);
  assert.ok(!existsSync(w.artifacts));

  assert.equal(await w.cli('run'), 0);
  const before = files(w.artifacts);
  assert.equal(await w.cli('run', '--last-failed', '--json'), 0);
  const doc = w.json<ResultDoc & { durationMs: number | null }>();
  valid(doc, RESULT, 'nothing to rerun');
  assert.deepEqual([doc.outcome, doc.exitCode, doc.totals.tests, doc.reports, doc.durationMs], ['passed', 0, 0, null, null]);
  assert.equal(doc.message, 'nothing to run: no test of the previous run failed (a flaky test counts as passed without --strict) (artifacts/summary.json)');
  assert.equal(w.stderr.text, `last-failed: ${doc.message}\n`);
  assert.deepEqual(files(w.artifacts), before, 'the previous reports stay as they are');
});

test('--json and --dry-run parse; --help wins over --json', async (t) => {
  assert.deepEqual([parseRunArgs(['--json']).json, parseRunArgs(['--dry-run']).dryRun, parseRunArgs([]).json, parseRunArgs([]).dryRun], [true, true, undefined, undefined]);
  const w = await world(t, THREE);
  assert.equal(await w.cli('run', '--json', '--help'), 0);
  assert.equal(w.stdout.text, RUN_USAGE);
  assert.ok(wantsJson(['a.yaml', '--json']) && !wantsJson(['a.yaml', '--', '--json']) && !wantsJson(['--jsonl']));
  assert.ok(jsonRequested(['run', '--json']) && jsonRequested(['--debug', 'doctor', '--json']) && jsonRequested(['list', '--json']) && jsonRequested(['devices', '--json']));
  assert.ok(!jsonRequested(['run']) && !jsonRequested(['report', '--json']) && !jsonRequested(['run', '--json', '-h']) && !jsonRequested([]));
});

// ---- 2. run --dry-run ----

test('run --dry-run: the plan on stdout, exit 0; no device is leased, no model is called and nothing is written', async (t) => {
  const w = await world(t, { ...THREE, '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\n', '.apollo/tests/ios.yaml': TEST_YAML('ios', 'platforms: [ios]\n') });
  const before = files(w.dir);
  assert.equal(await w.cli('run', '--dry-run', '--platform', 'android', '--max-run-cost-usd', '3'), 0, w.stderr.text);
  assert.deepEqual(files(w.dir), before, 'no artifacts dir, no cache, no report');
  assert.deepEqual(w.poolCalls, ['list'], 'the pool is listed, never leased');
  assert.deepEqual(w.ran, [], 'no model client is made');
  const out = w.stdout.text;
  assert.match(out, /^Dry run: no device is leased, nothing is installed, no model is called and nothing is written\.$/m);
  assert.match(out, new RegExp(`^workspace +${w.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(tests: \\.apollo/tests; config: none\\)$`, 'm'));
  assert.match(out, /^env +dev \(\.apollo\/env\/dev\.yaml\)$/m);
  assert.match(out, /^app +android com\.example\.shop$/m);
  assert.match(out, /^platform +android$/m);
  assert.match(out, /^limits +the run \$3\.00; each test its own or the defaults$/m);
  assert.match(out, /^3 tests would run:\nID +FILE +RETRIES +LIMITS +DEVICE\na +\.apollo\/tests\/a\.yaml +0 +600 s, \$1\.00, 200 actions +emu-1\nb +\.apollo\/tests\/b\.yaml +1 /m);
  assert.match(out, /^1 skipped:\n {2}ios: test runs on ios only; the device is android$/m);
  assert.match(out, /^Devices:\nID +PLATFORM +KIND +NAME +STATE +USABLE\nemu-1 +android +emulator +Pixel +ready +yes$/m);
  assert.ok(out.endsWith('\n3 tests would run, 1 skipped\n'), out);
  assert.equal(w.stderr.text, '', 'nothing to report');
});

test('run --dry-run --json: the plan is one JSON document that validates; a run that could not start says why, with the run\'s exit code', async (t) => {
  const w = await world(t, THREE);
  assert.equal(await w.cli('run', '--dry-run', '--json', '--tag', 'smoke'), 2);
  const none = w.json<{ dryRun: boolean; ready: boolean; exitCode: number; tests: unknown[]; problems: { code: string }[] }>();
  valid(none, PLAN, 'a plan that could not start');
  assert.deepEqual([none.dryRun, none.ready, none.exitCode, none.tests], [true, false, 2, []]);
  assert.deepEqual(none.problems.map((p) => p.code), ['no_test_matched']);
  assert.match(w.stderr.text, /^apollo-run run: no test matches --tag smoke/m);

  assert.equal(await w.cli('run', '--dry-run', '--json'), 0);
  const plan = w.json<{ schemaVersion: number; ready: boolean; tests: { id: string; device: { usable: boolean; ids: string[] } }[] }>();
  valid(plan, PLAN, 'a plan that is ready');
  assert.deepEqual([plan.schemaVersion, plan.ready], [1, true]);
  assert.deepEqual(plan.tests.map((x) => [x.id, x.device.usable, x.device.ids]), [['a', true, ['emu-1']], ['b', true, ['emu-1']], ['c', true, ['emu-1']]]);
  assert.equal(w.stderr.text, '');
  assert.ok(!existsSync(w.artifacts));
});

test('run --dry-run with no device connected: exit 3 with no_usable_device, and each test says so', async (t) => {
  const w = await world(t, THREE);
  w.listed = [];
  assert.equal(await w.cli('run', '--dry-run'), 3);
  assert.match(w.stdout.text, /^a +\.apollo\/tests\/a\.yaml .* none: no device connected; connect or boot one$/m);
  assert.match(w.stdout.text, /\na run could not start: 1 problem to fix\n$/);
  // Nothing would run, so the list is not headed as if it would.
  assert.match(w.stdout.text, /^3 tests selected:$/m);
  assert.doesNotMatch(w.stdout.text, /would run/);
  assert.equal(
    w.stderr.text,
    'apollo-run run: no test can run: no usable device is connected for any of the 3 selected tests (no device connected; connect or boot one)\n'
      + `${ERROR_CODES.no_usable_device.hint}\n`,
  );
  assert.equal(await w.cli('run', '--dry-run', '--json'), 3);
  valid(w.json(), PLAN, 'a plan with no device');
});

test('a dry run and a run print the same errors and end with the same exit code for the same broken inputs', async (t) => {
  const cases: [string, string[], Record<string, string>?][] = [
    ['a path that names no test', ['nope.yaml']],
    ['an env that does not exist', ['--env', 'nope']],
    ['a suite that does not exist', ['--suite', 'nope']],
    ['tag filters that leave no test', ['--tag', 'nope']],
    ['a models file that does not load', ['--models', 'no-models.yaml']],
    ['a test file that does not compile', [], { '.apollo/tests/bad.yaml': 'name: bad\n' }],
    ['--capture-network without mitmdump', ['--capture-network']],
    ['a platform no selected test runs on', ['--platform', 'ios'], { '.apollo/tests/a.yaml': TEST_YAML('a', 'platforms: [android]\n'), '.apollo/tests/b.yaml': TEST_YAML('b', 'platforms: [android]\n'), '.apollo/tests/c.yaml': TEST_YAML('c', 'platforms: [android]\n') }],
    ['every test is for a platform with no device', [], { '.apollo/tests/a.yaml': TEST_YAML('a', 'platforms: [ios]\n'), '.apollo/tests/b.yaml': TEST_YAML('b', 'platforms: [ios]\n'), '.apollo/tests/c.yaml': TEST_YAML('c', 'platforms: [ios]\n') }],
  ];
  for (const [what, args, extra] of cases) {
    // Each world has its own temp directory: its path is the one thing that differs. The next
    // steps are not errors: a run that ends 3 for lack of a device wrote its reports and says
    // where they are, and a dry run wrote none.
    const nextStep = /^(Results|Open the report|Rerun what did not pass): /;
    const errors = (w: World): string[] => w.stderr.text.replaceAll(w.dir, '<dir>').split('\n').filter((l) => !l.startsWith('warning: ') && l !== '' && !nextStep.test(l));
    const real = await world(t, { ...THREE, ...extra });
    const realCode = await real.cli('run', ...args);
    const dry = await world(t, { ...THREE, ...extra });
    const dryCode = await dry.cli('run', '--dry-run', ...args);
    assert.notEqual(realCode, 0, what);
    assert.equal(dryCode, realCode, `${what}: the same exit code`);
    assert.deepEqual(errors(dry), errors(real), `${what}: the same error lines`);
    assert.match(real.stderr.text, /^apollo-run run: /m, what);
    // And the same problems, with the same codes, as JSON.
    const realJson = await world(t, { ...THREE, ...extra });
    await realJson.cli('run', '--json', ...args);
    const dryJson = await world(t, { ...THREE, ...extra });
    await dryJson.cli('run', '--dry-run', '--json', ...args);
    const strip = (root: string, problems: unknown): string => JSON.stringify(problems).replaceAll(root, '<root>');
    assert.equal(strip(dryJson.dir, dryJson.json<{ problems: unknown }>().problems), strip(realJson.dir, realJson.json<{ problems: unknown }>().problems), `${what}: the same problems`);
    assert.ok(!existsSync(dry.artifacts) && !existsSync(dryJson.artifacts), `${what}: the dry run wrote nothing`);
  }
  // With no workspace at all.
  const outside = await world(t, {});
  const real = await outside.cli('run');
  const realErr = outside.stderr.text;
  assert.equal(await outside.cli('run', '--dry-run'), real);
  assert.equal(outside.stderr.text, realErr);
  assert.match(realErr, /^apollo-run run: No apollo workspace found from \S+\nRun "apollo-run init" in the project root /);
});

test('run --dry-run --last-failed: the tests that did not pass, the previous summary untouched; nothing to rerun is exit 0', async (t) => {
  const w = await world(t, THREE);
  w.scripts.a = [[failed()]];
  w.scripts.c = [[failed()]];
  assert.equal(await w.cli('run', '--retries', '0'), 1);
  const before = files(w.artifacts);
  assert.equal(await w.cli('run', '--dry-run', '--last-failed', '--json'), 0);
  const plan = w.json<{ tests: { id: string }[]; options: { lastFailed: boolean } }>();
  valid(plan, PLAN, 'a plan with --last-failed');
  assert.deepEqual([plan.tests.map((x) => x.id), plan.options.lastFailed], [['a', 'c'], true]);
  assert.deepEqual(files(w.artifacts), before);

  delete w.scripts.a;
  delete w.scripts.c;
  assert.equal(await w.cli('run'), 0);
  assert.equal(await w.cli('run', '--dry-run', '--last-failed'), 0);
  assert.match(w.stdout.text, /^last-failed: nothing to run: no test of the previous run failed /);
  assert.equal(await w.cli('run', '--dry-run', '--last-failed', '--json'), 0);
  const empty = w.json<{ ready: boolean; tests: unknown[]; workspace: unknown; message: string }>();
  valid(empty, PLAN, 'a plan with nothing to rerun');
  assert.deepEqual([empty.ready, empty.tests, empty.workspace], [true, [], null]);
  assert.match(empty.message, /^nothing to run: /);
});

// ---- 3. Errors: one style in text, one document with --json ----

test('a usage error with --json: the error document on stdout, the two usage lines on stderr, exit 2', async (t) => {
  const w = await world(t, THREE);
  const cases: [string[], string, string][] = [
    [['run', '--jsno', '--json'], 'run', 'unknown option "--jsno". Did you mean "--json"?'],
    [['run', '--json', '--retries', 'x'], 'run', '--retries must be an integer from 0 to 10, got "x"'],
    [['list', '--json', '--bogus'], 'list', 'unknown option "--bogus"'],
    [['list', '--json', '--platform', 'windows'], 'list', '--platform must be android or ios, got "windows"'],
    [['devices', '--json', 'extra'], 'devices', 'unexpected argument "extra"'],
    [['doctor', '--json', '--platform', 'windows'], 'doctor', '--platform must be android or ios, got "windows"'],
    [['--debug', 'doctor', '--json', '--jsno'], 'doctor', 'unknown option "--jsno". Did you mean "--json"?'],
  ];
  for (const [args, command, message] of cases) {
    assert.equal(await w.cli(...args), 2, args.join(' '));
    const doc = w.json<ErrorDoc>();
    valid(doc, ERROR, args.join(' '));
    const hint = `Run "apollo-run ${command} --help" for usage.`;
    assert.deepEqual(doc, { schemaVersion: 1, exitCode: 2, error: { code: 'usage_error', message, hint, retryable: false } }, args.join(' '));
    assert.ok(w.stderr.text.endsWith(`apollo-run ${command}: ${message}\n${hint}\n`), w.stderr.text);
  }
  // Without --json: the same two lines, and nothing on stdout.
  assert.equal(await w.cli('run', '--jsno'), 2);
  assert.equal(w.stdout.text, '');
  assert.equal(w.stderr.text, 'apollo-run run: unknown option "--jsno". Did you mean "--json"?\nRun "apollo-run run --help" for usage.\n');
  assert.deepEqual(w.poolCalls, []);
});

test('list --json and devices --json: schemaVersion is the first key; an error is the error document with its code', async (t) => {
  const w = await world(t, THREE);
  assert.equal(await w.cli('list', '--json'), 0);
  const listing = w.json<{ schemaVersion: number; tests: { id: string }[] }>();
  assert.equal(Object.keys(listing)[0], 'schemaVersion');
  assert.deepEqual([listing.schemaVersion, listing.tests.map((x) => x.id)], [1, ['a', 'b', 'c']]);

  assert.equal(await w.cli('devices', '--json'), 0);
  const devices = w.json<{ schemaVersion: number; devices: { id: string }[] }>();
  assert.deepEqual(Object.keys(devices), ['schemaVersion', 'devices']);
  assert.deepEqual([devices.schemaVersion, devices.devices.map((d) => d.id)], [1, ['emu-1']]);

  // A path that names no test: the code a run gives it.
  assert.equal(await w.cli('list', 'nope.yaml', '--json'), 2);
  const notFound = w.json<ErrorDoc>();
  valid(notFound, ERROR, 'list nope.yaml');
  assert.deepEqual([notFound.exitCode, notFound.error.code, notFound.error.hint], [2, 'test_not_found', ERROR_CODES.test_not_found.hint]);
  assert.match(w.stderr.text, /^apollo-run list: test not found: nope\.yaml\n(.*\n)*Run "apollo-run list" to see the tests; /);

  // A file that does not compile is not an error document: the listing, with its problems, exit 2.
  await writeFile(path.join(w.root, '.apollo/tests/bad.yaml'), 'name: bad\n');
  assert.equal(await w.cli('list', '--json'), 2);
  const withProblem = w.json<{ schemaVersion: number; problems: { file: string }[]; error?: unknown }>();
  assert.deepEqual([withProblem.schemaVersion, withProblem.problems.map((p) => p.file), withProblem.error], [1, ['.apollo/tests/bad.yaml'], undefined]);

  // No workspace.
  const outside = await world(t, {});
  assert.equal(await outside.cli('list', '--json'), 2);
  const none = outside.json<ErrorDoc>();
  valid(none, ERROR, 'no workspace');
  assert.deepEqual([none.error.code, none.error.retryable, none.error.hint], ['workspace_not_found', false, ERROR_CODES.workspace_not_found.hint]);
  assert.match(none.error.message, /^No apollo workspace found from \S+$/);
  assert.equal(outside.stderr.text, `apollo-run list: ${none.error.message}\n${none.error.hint}\n`);

  // The devices cannot be listed: exit 3.
  w.deps.createPool = () => ({ list: async () => { throw new Error('adb: command not found'); }, acquire: async () => { throw new Error('no'); }, release: async () => {} });
  assert.equal(await w.cli('devices', '--json'), 3);
  const failedListing = w.json<ErrorDoc>();
  valid(failedListing, ERROR, 'devices');
  assert.deepEqual(failedListing, { schemaVersion: 1, exitCode: 3, error: { code: 'device_listing_failed', message: 'adb: command not found', hint: ERROR_CODES.device_listing_failed.hint, retryable: false } });
  assert.equal(await w.cli('devices'), 3);
  assert.equal(w.stdout.text, '');
  assert.equal(w.stderr.text, `apollo-run devices: adb: command not found\n${ERROR_CODES.device_listing_failed.hint}\n`);
});

test('doctor --json: checks that cannot run are the error document (doctor_failed); a failing check is the report', async (t) => {
  const w = await world(t, THREE);
  w.deps.runDoctor = async () => { throw new Error('boom'); };
  assert.equal(await w.cli('doctor', '--json'), 2);
  const doc = w.json<ErrorDoc>();
  valid(doc, ERROR, 'doctor');
  assert.deepEqual(doc, { schemaVersion: 1, exitCode: 2, error: { code: 'doctor_failed', message: 'the checks could not run: boom', hint: ERROR_CODES.doctor_failed.hint, retryable: false } });
  assert.equal(w.stderr.text, `apollo-run doctor: the checks could not run: boom\n${ERROR_CODES.doctor_failed.hint}\n`);

  const report: DoctorReport = {
    schemaVersion: 1,
    checks: [{ id: 'adb', title: 'adb', platform: 'android', status: 'fail', summary: 'adb is not on PATH', fix: 'Install the platform-tools.' }],
    ok: false,
    counts: { ok: 0, warn: 0, fail: 1, skip: 0 },
  };
  w.deps.runDoctor = async () => report;
  assert.equal(await w.cli('doctor', '--json'), 1);
  assert.deepEqual(w.json(), report, 'the command\'s own document, not an error document');
});

test('an unexpected error with --json: the error document (internal_error) on stdout, stderr as without --json', () => {
  const stderr = new Stream();
  const stdout = new Stream();
  assert.equal(unexpectedError(new TypeError('x is not a function'), stderr, { json: stdout }), 2);
  const doc = JSON.parse(stdout.text) as ErrorDoc;
  valid(doc, ERROR, 'an unexpected error');
  assert.deepEqual(doc, { schemaVersion: 1, exitCode: 2, error: { code: 'internal_error', message: 'unexpected error: TypeError: x is not a function', hint: UNEXPECTED_ERROR_HINT, retryable: false } });
  const plain = new Stream();
  unexpectedError(new TypeError('x is not a function'), plain);
  assert.equal(stderr.text, plain.text);
  assert.equal(stderr.text, `apollo-run: unexpected error: TypeError: x is not a function\n${UNEXPECTED_ERROR_HINT}\n`);
  // With --debug the stack trace goes to stderr; the document stays one line of message.
  const debugOut = new Stream();
  unexpectedError(new Error('boom'), new Stream(), { debug: true, json: debugOut });
  assert.doesNotMatch((JSON.parse(debugOut.text) as ErrorDoc).error.message, /\n/);
});

test('a problem of a run in text: "apollo-run run: <message>", then its hint; no code, no "problem (kind)", no exit code line', async (t) => {
  const w = await world(t, THREE);
  assert.equal(await w.cli('run', 'nope.yaml'), 2);
  const lines = w.stderr.text.trimEnd().split('\n');
  assert.match(lines[0]!, /^apollo-run run: test not found: nope\.yaml/);
  assert.equal(lines.at(-1), ERROR_CODES.test_not_found.hint);
  assert.match(lines.at(-1)!, /apollo-run list/);
  const all = w.stderr.text + w.stdout.text;
  assert.doesNotMatch(all, /problem \(|exit code|test_not_found/);
  for (const code of ERROR_CODE_NAMES) assert.ok(!all.includes(code), `${code} is not shown in text`);
  assert.equal(w.stdout.text.trimEnd().split('\n').at(-1), 'reports: none (the run did not start, so nothing was written)');
  assert.doesNotMatch(w.stderr.text, /^Results: |^Rerun /m, 'no next step after a configuration error: its hint says what to do');

  // With --debug: a line that names the code, its exit code and whether it is retryable.
  assert.equal(await w.cli('run', 'nope.yaml', '--debug'), 2);
  assert.match(w.stderr.text, /^debug: \+\d+\.\d{3}s error code test_not_found: exit code 2, not retryable: test not found: nope\.yaml/m);
  assert.match(w.stderr.text, /^apollo-run run: test not found: nope\.yaml/m);
});

test('errors that share a hint share one hint line; a hint is not repeated under each', () => {
  assert.equal(
    errorText('run', [
      { message: 'a.yaml: steps: required', hint: 'Fix the files.' },
      { message: 'b.yaml: steps: required', hint: 'Fix the files.' },
      { message: 'no model', hint: 'Set APOLLO_MODEL.' },
      { message: 'no hint here', hint: null },
      { message: 'nor here' },
    ]),
    'apollo-run run: a.yaml: steps: required\napollo-run run: b.yaml: steps: required\nFix the files.\napollo-run run: no model\nSet APOLLO_MODEL.\napollo-run run: no hint here\napollo-run run: nor here\n',
  );
  assert.equal(errorText('', [{ message: 'm' }]), 'apollo-run: m\n');
  assert.equal(errorText('run', []), '');
  assert.deepEqual(JSON.parse(errorDocumentText({ code: 'usage_error', message: 'm', hint: null, retryable: false }, 2)), { schemaVersion: 1, exitCode: 2, error: { code: 'usage_error', message: 'm', hint: null, retryable: false } });
});

test('next steps: three lines after a run that did not pass; none with --quiet, after a pass or after a configuration error', async (t) => {
  const next = /^(Results: |Open the report: |Rerun what did not pass: )/;
  const w = await world(t, THREE);
  w.scripts.b = [[failed()]];
  assert.equal(await w.cli('run', '--artifacts', 'out/ci'), 1);
  assert.deepEqual(w.stderr.text.trimEnd().split('\n').slice(-3), [
    'Results: out/ci/summary.md (for a program: out/ci/summary.json)',
    'Open the report: apollo-run report out/ci',
    'Rerun what did not pass: apollo-run run --last-failed --artifacts out/ci (with your other flags)',
  ]);
  assert.equal(await w.cli('run', '--quiet'), 1);
  assert.deepEqual(w.stderr.text.split('\n').filter((l) => next.test(l)), [], '--quiet');
  delete w.scripts.b;
  assert.equal(await w.cli('run'), 0);
  assert.deepEqual(w.stderr.text.split('\n').filter((l) => next.test(l)), [], 'a passing run');
  assert.equal(await w.cli('run', '--tag', 'nope'), 2);
  assert.deepEqual(w.stderr.text.split('\n').filter((l) => next.test(l)), [], 'a configuration error');
  // A run that ended on an infrastructure error with no test to rerun: the summary and the report, no rerun line.
  const infra = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('a') });
  infra.deps.createPool = () => ({ list: async () => [EMU], acquire: async () => new FakeApp(counterApp()), release: async () => { throw new Error('dispose failed'); } });
  assert.equal(await infra.cli('run'), 3, infra.stderr.text);
  assert.deepEqual(infra.stderr.text.split('\n').filter((l) => next.test(l)).map((l) => l.split(':')[0]), ['Results', 'Open the report']);
  assert.match(infra.stderr.text, /^apollo-run run: .*dispose failed.*\nRun the command again; if it repeats, restart the device\.$/m);
});

test('a cancelled run in text: an error on stderr that says how many tests did not start; no "run cancelled" and no exit code on stdout', async (t) => {
  const w = await world(t, THREE);
  w.deps.llm = (_config, meter) => {
    setImmediate(() => w.signals.emit('SIGINT'));
    return fakeLlm({ planner: [tap(), done()] }, { meter }).llm;
  };
  assert.equal(await w.cli('run'), 4);
  assert.match(w.stderr.text, /^apollo-run run: the run was cancelled: \d tests? did not start$/m);
  assert.doesNotMatch(w.stdout.text, /run cancelled|exit code/);
  assert.match(w.stdout.text, /reports:\n {2}.*junit\.xml\n {2}.*summary\.md\n {2}.*summary\.json\n$/);
});

// ---- 4. The catalogue and its copies ----

test('the codes the entry reports without loading the catalogue are the catalogue\'s', () => {
  for (const [code, entry] of Object.entries(ENTRY_ERROR_CODES) as [ErrorCode, { exitCode: number; retryable: boolean }][]) {
    assert.deepEqual([entry.exitCode, entry.retryable], [ERROR_CODES[code].exitCode, ERROR_CODES[code].retryable], code);
  }
  assert.equal(ERROR_DOCUMENT_VERSION, CLI_ERROR_SCHEMA_VERSION);
  assert.equal(UNEXPECTED_ERROR_HINT, ERROR_CODES.internal_error.hint);
});

test('apollo-run help json lists every code of the catalogue with its exit code and whether it is retryable', async (t) => {
  assert.deepEqual(
    ERROR_CODES_HELP.map((row) => [...row]),
    ERROR_CODE_NAMES.map((code) => [code, ERROR_CODES[code].exitCode, ERROR_CODES[code].retryable, ERROR_CODES[code].meaning]),
    'ERROR_CODES_HELP in packages/cli/src/help.ts is a copy of the catalogue (packages/runner/src/error-codes.ts)',
  );
  const w = await world(t, {});
  assert.equal(await w.cli('help', 'json'), 0);
  const page = w.stdout.text;
  assert.equal(page, HELP_TOPICS.json.text);
  for (const code of ERROR_CODE_NAMES) {
    const e = ERROR_CODES[code];
    assert.match(page, new RegExp(`^ {2}${code} +${e.exitCode ?? '-'} +${e.retryable ? 'yes' : 'no'} +\\S`, 'm'), code);
  }
  for (const name of ['run --json', 'run --dry-run --json', 'list --json', 'devices --json', 'doctor --json', 'summary.json']) assert.ok(page.includes(name), name);
  assert.match(page, /schemas\/ directory \(packages\/runner\/schemas in the repository\)/);
  assert.match(page, /"error": \{ "code": "usage_error", "message": "\.\.\.", "hint": "\.\.\.", "retryable": false \}/);
  assert.ok(page.split('\n').every((l) => l.length <= 100), 'no line is wider than 100 columns');
});

test('devices: one behind an adb server on another computer is not called ready', async (t) => {
  const w = await world(t, THREE);
  w.listed = [{ ...EMU, remoteAdbHost: '192.0.2.2' }];
  assert.equal(await w.cli('devices', '--json'), 0);
  const [d] = w.json<{ devices: { state: string; stateReason: string | null }[] }>().devices;
  assert.equal(d!.state, 'needs_action');
  assert.match(d!.stateReason ?? '', /another computer \(192\.0\.2\.2\).*localhost/s);
  assert.equal(await w.cli('devices'), 0);
  assert.match(w.stdout.text, /needs_action: adb's server counts as on another computer \(192\.0\.2\.2\)/);
});

test('devices: the listing asks whether the adb server is tunneled, and calls none behind one ready', async (t) => {
  const w = await world(t, THREE);
  const asked: (boolean | undefined)[] = [];
  const pool = w.deps.createPool!({} as never);
  w.deps.createPool = () => ({ ...pool, list: async (_signal, opts) => { asked.push(opts?.checkTunnel); return [{ ...EMU, adbTunneled: true }]; } });
  assert.equal(await w.cli('devices', '--json'), 0);
  const [d] = w.json<{ devices: { state: string; stateReason: string | null }[] }>().devices;
  assert.equal(d!.state, 'needs_action');
  assert.match(d!.stateReason ?? '', /tunnel.*Run apollo-run there/s);
  assert.deepEqual(asked, [true]);
});
