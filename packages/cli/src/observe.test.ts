/* eslint-disable no-control-regex -- these tests look for terminal escape sequences */
// A run that can be watched from the shell, through main() with fake devices and a scripted fake
// planner: progress on stderr, --quiet, summary.json while the run goes, --last-failed and --debug
// (openspec/specs/ci-reporting and cli-setup).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import type { DeviceInfo } from '@apollo-run/devices';
import { runDoctor, type DoctorOptions } from '@apollo-run/runner';
import { main, type CliDeps, type CliPool } from './main.js';
import { parseRunArgs } from './run-command.js';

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
const failed = (): FakeStep => reply({ ...base, decision: { status: 'failed', reason: 'error banner shown' } });

/** A stream that keeps every write, and may say it is a terminal. */
class Stream {
  chunks: string[] = [];
  isTTY?: boolean;
  columns?: number;
  write(s: string): void { this.chunks.push(s); }
  get text(): string { return this.chunks.join(''); }
  clear(): void { this.chunks = []; }
}

interface World {
  root: string;
  home: string;
  artifacts: string;
  stdout: Stream;
  stderr: Stream;
  signals: EventEmitter;
  /** The ids of the tests a planner was made for, in order: the tests that ran. */
  ran: string[];
  /** Per test id, one planner script per attempt (the last repeats). Default: tap, then done. */
  scripts: Record<string, FakeStep[][]>;
  deps: Partial<CliDeps>;
  run(...args: string[]): Promise<number>;
}

const TEST_YAML = (name: string, extra = ''): string => `name: ${name}\n${extra}steps:\n  - Tap Next\n`;

/** A temp workspace with `files` (relative to the root), a home outside it and fake deps. */
async function world(t: { after(fn: () => Promise<void>): void }, files: Record<string, string>): Promise<World> {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-observe-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(path.join(root, '.apollo', 'tests'), { recursive: true });
  await mkdir(home, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  const stdout = new Stream();
  const stderr = new Stream();
  const signals = new EventEmitter();
  const ran: string[] = [];
  const scripts: Record<string, FakeStep[][]> = {};
  const attempts = new Map<string, number>();
  const pool: CliPool = { list: async () => [], acquire: async () => new FakeApp(counterApp()), release: async () => {} };
  const deps: Partial<CliDeps> = {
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
    // A write of summary.json after every test, not spaced: what is on disk between two tests is exact.
    liveSummaryIntervalMs: 0,
  };
  const w: World = {
    root, home, artifacts: path.join(root, 'artifacts'), stdout, stderr, signals, ran, scripts, deps,
    run: (...args) => {
      attempts.clear();
      return main(['run', ...args], w.deps);
    },
  };
  return w;
}

const THREE = { '.apollo/tests/a.yaml': TEST_YAML('a'), '.apollo/tests/b.yaml': TEST_YAML('b'), '.apollo/tests/c.yaml': TEST_YAML('c') };
const ERASE = '\r\u001b[2K';
const ANSI_COLOR = /\u001b\[\d+m/g;
const stable = (text: string): string => text.replace(/\b\d+(\.\d+)?(ms|s)(?= |,|:|$)/gm, '<time>');

/** What a terminal shows after `chunks`: an erase-line empties the current line, a newline ends it. */
function screen(chunks: readonly string[]): { lines: string[]; current: string } {
  const lines: string[] = [];
  let current = '';
  let rest = chunks.join('');
  while (rest.length) {
    if (rest.startsWith(ERASE)) {
      current = '';
      rest = rest.slice(ERASE.length);
      continue;
    }
    const ch = rest[0]!;
    rest = rest.slice(1);
    if (ch === '\n') {
      lines.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  return { lines, current };
}

const summary = (w: World): { state?: string; outcome: string | null; exitCode: number | null; tests: { id: string; status: string; type: string | null }[]; totals: Record<string, number>; notRerun?: { id: string; status: string }[] } =>
  JSON.parse(readFileSync(path.join(w.artifacts, 'summary.json'), 'utf8'));

// ---- 1. Progress on stderr, and --quiet ----

test('parseRunArgs: --quiet / -q, --last-failed and --debug are flags that take no value', () => {
  const plain = parseRunArgs([]);
  assert.deepEqual([plain.quiet, plain.lastFailed, plain.debug], [undefined, undefined, undefined]);
  assert.equal(parseRunArgs(['--quiet']).quiet, true);
  assert.equal(parseRunArgs(['-q']).quiet, true);
  assert.equal(parseRunArgs(['a.yaml', '-q', '--tag', 'x']).quiet, true);
  assert.equal(parseRunArgs(['--last-failed']).lastFailed, true);
  assert.equal(parseRunArgs(['--debug']).debug, true);
  assert.deepEqual(parseRunArgs(['--last-failed', '--strict', '-q', '--debug', 'auth']).paths, ['auth']);
  for (const bad of [['--quiet=yes'], ['--last-failed=1'], ['--debug=true'], ['--last-fail'], ['-Q']]) {
    assert.throws(() => parseRunArgs(bad), { name: 'UsageError' }, bad.join(' '));
  }
});

test('a run writes a line to stderr when it starts, when each test starts and when it finishes; stdout has none of them', async (t) => {
  const w = await world(t, THREE);
  w.scripts.b = [[failed()]];
  assert.equal(await w.run(), 1, w.stderr.text);
  assert.deepEqual(stable(w.stderr.text).trimEnd().split('\n').filter((l) => !l.startsWith('warning: ')), [
    'running 3 tests',
    '[1/3] a: started on fake-1 (android)',
    '[1/3] a: passed in <time>, $0.00 on fake-1 (android)',
    '[2/3] b: started on fake-1 (android)',
    '[2/3] b: failed (step) in <time>, $0.00 on fake-1 (android): step 1 (Tap Next): error banner shown',
    '[3/3] c: started on fake-1 (android)',
    '[3/3] c: passed in <time>, $0.00 on fake-1 (android)',
    // The run did not pass: where to look next.
    'Results: artifacts/summary.md (for a program: artifacts/summary.json)',
    'Open the report: apollo-run report artifacts',
    'Rerun what did not pass: apollo-run run --last-failed (with your other flags)',
  ]);
  // Piped: plain text. No colour, no carriage return, no cursor movement.
  assert.doesNotMatch(w.stderr.text, /[\u001b\r]/);
  assert.ok(w.stderr.chunks.every((chunk) => chunk.endsWith('\n')), 'whole lines only');
  assert.doesNotMatch(w.stdout.text, /^\[\d\/3\] |^running 3 tests/m);
  // stdout ends with the report paths: the exit code is the process's, not a line of text.
  assert.match(w.stdout.text, /^models: .*\n(.*\n)*reports:\n {2}.*junit\.xml\n {2}.*summary\.md\n {2}.*summary\.json\n$/);
  assert.doesNotMatch(w.stdout.text + w.stderr.text, /exit code/);
});

test('a retry has its own line, and the test ends flaky', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('a', 'retries: 1\n') });
  w.scripts.a = [[failed()], [tap(), done()]];
  assert.equal(await w.run(), 0, w.stderr.text);
  assert.deepEqual(stable(w.stderr.text).trimEnd().split('\n').filter((l) => !l.startsWith('warning: ')), [
    'running 1 test',
    '[1/1] a: started on fake-1 (android)',
    '[1/1] a: retry 1 of 1 on fake-1 (android); attempt 1 failed after <time>: step 1 (Tap Next): error banner shown',
    '[1/1] a: flaky (passed on attempt 2) in <time>, $0.00 on fake-1 (android)',
  ]);
});

test('--quiet and -q: no progress line, no informational line and no next-step line; warnings, problems, the totals and the report paths stay', async (t) => {
  for (const flag of ['--quiet', '-q']) {
    const loud = await world(t, { ...THREE, '.apollo/tests/ios.yaml': TEST_YAML('ios', 'platforms: [ios]\n') });
    const quiet = await world(t, { ...THREE, '.apollo/tests/ios.yaml': TEST_YAML('ios', 'platforms: [ios]\n') });
    for (const w of [loud, quiet]) w.scripts.b = [[failed()]];
    assert.equal(await loud.run('--platform', 'android'), 1);
    assert.equal(await quiet.run('--platform', 'android', flag), 1);

    assert.match(loud.stderr.text, /^\[1\/3\] a: started on /m);
    assert.doesNotMatch(quiet.stderr.text, /^\[\d\/\d\] |^running /m, `${flag}: no progress line`);
    const warnings = (text: string): string[] => text.split('\n').filter((l) => l.startsWith('warning: '));
    // The env names no app build, so the run warns that the replay cache is not read: a warning survives --quiet.
    assert.ok(warnings(quiet.stderr.text).some((l) => /^warning: replay cache: not read/.test(l)), quiet.stderr.text);
    assert.deepEqual(warnings(quiet.stderr.text), warnings(loud.stderr.text), 'the same warnings');
    assert.equal(quiet.stderr.text, warnings(quiet.stderr.text).map((l) => `${l}\n`).join(''), 'and nothing else on stderr');

    assert.match(loud.stdout.text, /^models: /m);
    assert.match(loud.stdout.text, /^skipped ios: /m);
    assert.doesNotMatch(quiet.stdout.text, /^(models|skipped ios|allow|last-failed): /m);
    assert.match(quiet.stdout.text, /^b .*FAILED/m, 'the budget block is the result, not information');
    assert.match(quiet.stdout.text, /reports:\n {2}.*junit\.xml\n {2}.*summary\.md\n {2}.*summary\.json\n$/);
    assert.match(loud.stderr.text, /^Results: artifacts\/summary\.md /m, 'the next steps, without --quiet');
  }
});

test('on a terminal: the status word is coloured, and a status line shows the step each test is on without ever ending up in a line', async (t) => {
  const piped = await world(t, THREE);
  const tty = await world(t, THREE);
  for (const w of [piped, tty]) w.scripts.b = [[failed()]];
  tty.stderr.isTTY = true;
  tty.stderr.columns = 72;
  assert.equal(await piped.run(), 1);
  assert.equal(await tty.run(), 1);

  // The status line was drawn, with the step a test was on.
  const drawn = tty.stderr.chunks.filter((chunk) => chunk.startsWith(ERASE) && chunk.length > ERASE.length).map((chunk) => chunk.slice(ERASE.length));
  assert.ok(drawn.includes('a step 1: Tap Next'), JSON.stringify(drawn));
  assert.ok(drawn.includes('b step 1: Tap Next'));
  for (const status of drawn) {
    assert.ok(status.length <= 71, 'cut to the width');
    assert.doesNotMatch(status, /[\u001b\r\n]/, 'plain text, on one line');
  }
  // What the terminal shows at the end: the same lines a pipe gets, each whole, and no status left.
  const shown = screen(tty.stderr.chunks);
  assert.equal(shown.current, '', 'the status line is erased when the run ends');
  assert.deepEqual(shown.lines.map((l) => stable(l.replace(ANSI_COLOR, ''))), stable(piped.stderr.text).trimEnd().split('\n'));
  // Colour: only the status word of a finish line.
  assert.ok(shown.lines.includes('[2/3] b: started on fake-1 (android)'));
  assert.ok(shown.lines.some((l) => /^\[1\/3\] a: \u001b\[32mpassed\u001b\[0m in /.test(l)), shown.lines.join('\n'));
  assert.ok(shown.lines.some((l) => /^\[2\/3\] b: \u001b\[31mfailed\u001b\[0m \(step\) in /.test(l)));
  // The only escape sequences are the colours and erase-line: the cursor never moves up.
  assert.equal(tty.stderr.text.replaceAll(ERASE, '').replace(ANSI_COLOR, '').match(/[\u001b\r]/), null);
  // stdout is not the terminal here: it is what a piped run prints.
  assert.equal(stable(tty.stdout.text).replaceAll(tty.root, '<root>'), stable(piped.stdout.text).replaceAll(piped.root, '<root>'));
});

test('on a terminal: NO_COLOR turns the colour off, TERM=dumb and --quiet everything, --debug the status line', async (t) => {
  const run = async (env: Record<string, string>, ...args: string[]): Promise<Stream> => {
    const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('a') });
    w.stderr.isTTY = true;
    w.deps.env = env;
    assert.equal(await w.run(...args), 0, w.stderr.text);
    return w.stderr;
  };
  const noColor = await run({ NO_COLOR: '1' });
  assert.doesNotMatch(noColor.text, ANSI_COLOR);
  assert.ok(noColor.text.includes(`${ERASE}a step 1: Tap Next`), 'the status line is not colour');
  assert.match(screen(noColor.chunks).lines.join('\n'), /^\[1\/1\] a: passed in /m);

  const emptyNoColor = await run({ NO_COLOR: '' });
  assert.match(emptyNoColor.text, /\u001b\[32mpassed\u001b\[0m/, 'an empty NO_COLOR is not set');

  const dumb = await run({ TERM: 'dumb' });
  assert.doesNotMatch(dumb.text, /[\u001b\r]/);
  assert.match(dumb.text, /^\[1\/1\] a: passed in /m);

  const quiet = await run({}, '--quiet');
  assert.doesNotMatch(quiet.text, /[\u001b\r]|\[1\/1\]/);

  const debug = await run({}, '--debug');
  assert.ok(!debug.text.includes(ERASE), 'no status line under the debug lines');
  assert.match(debug.text, /^debug: \+\d+\.\d{3}s test a: step 1 \(steps\) action: "Tap Next"$/m);
  assert.match(debug.text, /\u001b\[32mpassed\u001b\[0m/);
});

// ---- 2. summary.json while the run goes ----

test('summary.json is the run\'s as soon as its first test has a device, and is rewritten after every test; junit.xml and summary.md come at the end', async (t) => {
  const w = await world(t, THREE);
  w.scripts.b = [[failed()]];
  // An earlier run's reports.
  await mkdir(w.artifacts, { recursive: true });
  for (const name of ['junit.xml', 'summary.md']) await writeFile(path.join(w.artifacts, name), 'earlier\n');
  await writeFile(path.join(w.artifacts, 'summary.json'), '{"schemaVersion":2,"state":"done","suiteName":"earlier","tests":[]}\n');

  const seen: Record<string, { files: string[]; tests: [string, string, string | null][]; state: string | undefined; exitCode: number | null }> = {};
  const llm = w.deps.llm!;
  w.deps.llm = (config, meter, test) => {
    // A test's planner is made once it has its device: what is on disk is what a watcher would read.
    const s = summary(w);
    seen[test.id] = { files: readdirSync(w.artifacts).filter((f) => !f.startsWith('.')).sort(), tests: s.tests.map((x) => [x.id, x.status, x.type]), state: s.state, exitCode: s.exitCode };
    return llm(config, meter, test);
  };
  assert.equal(await w.run(), 1, w.stderr.text);

  assert.deepEqual(seen.a, { files: ['summary.json', 'tests'], state: 'running', exitCode: null, tests: [['a', 'skipped', 'not-finished'], ['b', 'skipped', 'not-finished'], ['c', 'skipped', 'not-finished']] });
  assert.deepEqual(seen.b!.tests, [['a', 'passed', null], ['b', 'skipped', 'not-finished'], ['c', 'skipped', 'not-finished']]);
  assert.deepEqual(seen.c!.tests, [['a', 'passed', null], ['b', 'failed', 'step'], ['c', 'skipped', 'not-finished']]);
  for (const id of ['b', 'c']) assert.deepEqual([seen[id]!.files, seen[id]!.state, seen[id]!.exitCode], [['summary.json', 'tests'], 'running', null], id);

  const final = summary(w);
  assert.deepEqual([final.state, final.outcome, final.exitCode, final.totals.notFinished], ['done', 'failed', 1, 0]);
  assert.deepEqual(readdirSync(w.artifacts).sort(), ['junit.xml', 'summary.json', 'summary.md', 'tests']);
  assert.match(await readFile(path.join(w.artifacts, 'junit.xml'), 'utf8'), /tests="3" failures="1"/);
});

// ---- 3. --last-failed ----

/** Every file under `dir` with its size and modification time: what "untouched" means. */
function untouched(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const name of readdirSync(at).sort()) {
      const file = path.join(at, name);
      const st = statSync(file, { bigint: true });
      if (st.isDirectory()) walk(file);
      else out[path.relative(dir, file)] = `${st.size} ${st.mtimeNs}`;
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

test('--last-failed reruns only what did not pass; a second one reruns what still fails; with nothing left it says so and exits 0', async (t) => {
  const w = await world(t, { ...THREE, '.apollo/tests/d.yaml': TEST_YAML('d') });
  w.scripts.b = [[failed()]];
  w.scripts.c = [[failed()]];
  assert.equal(await w.run(), 1);
  assert.deepEqual(w.ran.splice(0), ['a', 'b', 'c', 'd']);

  // b is fixed: the rerun runs b and c, and its reports list those two.
  delete w.scripts.b;
  w.stdout.clear();
  w.stderr.clear();
  assert.equal(await w.run('--last-failed'), 1, w.stderr.text);
  assert.deepEqual(w.ran.splice(0), ['b', 'c']);
  assert.match(w.stdout.text, /^last-failed: 2 of the 2 tests that did not pass in the previous run \(artifacts\/summary\.json\)$/m);
  assert.match(w.stderr.text, /^running 2 tests$/m);
  assert.match(w.stderr.text, /^\[1\/2\] b: started /m);
  assert.deepEqual(summary(w).tests.map((x) => [x.id, x.status]), [['b', 'passed'], ['c', 'failed']]);

  // The next one reads the rerun's summary: c only.
  delete w.scripts.c;
  assert.equal(await w.run('--last-failed'), 0, w.stderr.text);
  assert.deepEqual(w.ran.splice(0), ['c']);

  // Nothing left: said on stdout, exit 0, and no file of the previous run is touched.
  const before = untouched(w.artifacts);
  w.stdout.clear();
  w.stderr.clear();
  assert.equal(await w.run('--last-failed'), 0);
  assert.deepEqual(w.ran, []);
  assert.equal(w.stdout.text, 'last-failed: nothing to run: no test of the previous run failed (a flaky test counts as passed without --strict) (artifacts/summary.json)\n');
  assert.equal(w.stderr.text, '');
  assert.deepEqual(untouched(w.artifacts), before);
});

test('--last-failed: a flaky test is rerun only with --strict', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('a', 'retries: 1\n'), '.apollo/tests/b.yaml': TEST_YAML('b') });
  w.scripts.a = [[failed()], [tap(), done()]];
  assert.equal(await w.run(), 0, w.stderr.text);
  assert.equal(summary(w).tests[0]!.status, 'flaky');
  w.ran.splice(0);
  assert.equal(await w.run('--last-failed'), 0);
  assert.deepEqual(w.ran, [], 'a flaky test passed');
  w.stdout.clear();
  assert.equal(await w.run('--last-failed', '--strict'), 1, 'it is flaky again, and --strict counts that as failed');
  assert.deepEqual(w.ran, ['a', 'a']);
  assert.match(w.stdout.text, /^last-failed: 1 of the 1 tests that did not pass /m);
  // With --strict and nothing flaky or failed, the message does not mention flaky tests.
  delete w.scripts.a;
  assert.equal(await w.run('--strict'), 0);
  w.stdout.clear();
  assert.equal(await w.run('--last-failed', '--strict'), 0);
  assert.equal(w.stdout.text, 'last-failed: nothing to run: no test of the previous run failed (artifacts/summary.json)\n');
});

test('--last-failed after a killed run: the failed test and the ones the run never finished', async (t) => {
  const w = await world(t, { ...THREE, '.apollo/tests/d.yaml': TEST_YAML('d'), '.apollo/tests/e.yaml': TEST_YAML('e') });
  w.scripts.b = [[failed()]];
  // What the artifacts dir holds while c runs is what a kill at that moment leaves.
  let killedAt: string | undefined;
  const llm = w.deps.llm!;
  w.deps.llm = (config, meter, test) => {
    if (test.id === 'c') killedAt = readFileSync(path.join(w.artifacts, 'summary.json'), 'utf8');
    return llm(config, meter, test);
  };
  assert.equal(await w.run(), 1);
  assert.ok(killedAt);
  await writeFile(path.join(w.artifacts, 'summary.json'), killedAt);
  await rm(path.join(w.artifacts, 'junit.xml'));
  await rm(path.join(w.artifacts, 'summary.md'));
  assert.deepEqual([summary(w).state, summary(w).exitCode], ['running', null]);

  w.ran.splice(0);
  w.stdout.clear();
  delete w.scripts.b;
  assert.equal(await w.run('--last-failed'), 0, w.stderr.text);
  assert.deepEqual(w.ran, ['b', 'c', 'd', 'e'], 'a passed and is not run again');
  assert.match(w.stdout.text, /^last-failed: 4 of the 4 tests that did not pass in the previous run \(artifacts\/summary\.json\); that run did not finish$/m);
  assert.equal(summary(w).state, 'done');
});

test('--last-failed is narrowed by paths, --tag and --exclude-tag; a test that is gone is a warning; nothing left is exit 2', async (t) => {
  const w = await world(t, {
    '.apollo/tests/a.yaml': TEST_YAML('a'),
    '.apollo/tests/cart/add.yaml': TEST_YAML('add', 'tags: [checkout]\n'),
    '.apollo/tests/cart/pay.yaml': TEST_YAML('pay', 'tags: [checkout, slow]\n'),
    '.apollo/tests/gone.yaml': TEST_YAML('gone'),
  });
  for (const id of ['a', 'cart/add', 'cart/pay', 'gone']) w.scripts[id] = [[failed()]];
  assert.equal(await w.run(), 1);
  const previous = readFileSync(path.join(w.artifacts, 'summary.json'), 'utf8');
  const again = async (...args: string[]): Promise<{ code: number; ran: string[] }> => {
    await writeFile(path.join(w.artifacts, 'summary.json'), previous);
    w.ran.splice(0);
    w.stdout.clear();
    w.stderr.clear();
    return { code: await w.run('--last-failed', ...args), ran: w.ran.splice(0) };
  };
  assert.deepEqual((await again('--tag', 'checkout')).ran, ['cart/add', 'cart/pay']);
  assert.match(w.stdout.text, /^last-failed: 2 of the 4 tests that did not pass in the previous run \(artifacts\/summary\.json\); 2 left out by the selection$/m);
  assert.deepEqual((await again('--tag', 'checkout', '--exclude-tag', 'slow')).ran, ['cart/add']);
  assert.deepEqual((await again('cart')).ran, ['cart/add', 'cart/pay']);
  assert.deepEqual((await again('a.yaml')).ran, ['a']);

  // A test that was deleted since: a warning names it, the others run.
  await rm(path.join(w.root, '.apollo', 'tests', 'gone.yaml'));
  const rerun = await again();
  assert.deepEqual(rerun.ran, ['a', 'cart/add', 'cart/pay']);
  assert.match(w.stderr.text, /^warning: --last-failed: test gone did not pass in the previous run and no longer exists; it is left out$/m);
  assert.match(w.stdout.text, /^last-failed: 3 of the 4 tests that did not pass in the previous run \(artifacts\/summary\.json\); 1 no longer exist$/m);

  // No test that did not pass is in the selection: a configuration error, and nothing is written.
  await writeFile(path.join(w.artifacts, 'summary.json'), previous);
  const before = untouched(w.artifacts);
  w.ran.splice(0);
  w.stdout.clear();
  w.stderr.clear();
  w.scripts = {};
  assert.equal(await w.run('--last-failed', '--tag', 'nope'), 2);
  assert.deepEqual(w.ran, []);
  assert.match(w.stderr.text, /^apollo-run run: --last-failed: none of the 4 tests that did not pass in the previous run \(artifacts\/summary\.json\) is left to run: /m);
  assert.match(w.stdout.text, /^reports: none \(the run did not start, so nothing was written\)\n$/m);
  assert.deepEqual(untouched(w.artifacts), before);
});

test('--last-failed narrowed by paths, tags or --platform keeps the failures it did not rerun for the next one', async (t) => {
  const w = await world(t, {
    '.apollo/tests/a.yaml': TEST_YAML('a'),
    '.apollo/tests/b.yaml': TEST_YAML('b', 'tags: [checkout]\n'),
  });
  w.scripts.a = [[failed()]];
  w.scripts.b = [[failed()]];
  assert.equal(await w.run(), 1);
  const previous = readFileSync(path.join(w.artifacts, 'summary.json'), 'utf8');
  for (const narrow of [['a.yaml'], ['--exclude-tag', 'checkout']]) {
    await writeFile(path.join(w.artifacts, 'summary.json'), previous);
    delete w.scripts.a;
    w.ran.splice(0);
    assert.equal(await w.run('--last-failed', ...narrow), 0, w.stderr.text);
    assert.deepEqual(w.ran.splice(0), ['a'], narrow.join(' '));
    // b is no part of this run, and is listed for the next one.
    assert.deepEqual(summary(w).tests.map((x) => [x.id, x.status]), [['a', 'passed']]);
    assert.deepEqual(summary(w).totals.tests, 1);
    assert.deepEqual(summary(w).notRerun?.map((x) => [x.id, x.status]), [['b', 'failed']], narrow.join(' '));
  }
  // The next rerun runs it, and then nothing is left.
  assert.equal(await w.run('--last-failed'), 1, w.stderr.text);
  assert.deepEqual(w.ran.splice(0), ['b']);
  assert.equal(summary(w).notRerun, undefined);
  delete w.scripts.b;
  assert.equal(await w.run('--last-failed'), 0, w.stderr.text);
  assert.deepEqual(w.ran.splice(0), ['b']);
  w.stdout.clear();
  assert.equal(await w.run('--last-failed'), 0);
  assert.match(w.stdout.text, /nothing to run/);
});

test('--last-failed with no usable summary is an error that names the file, with a hint that says what to do, and nothing is written', async (t) => {
  const NONE = 'Run the tests once without --last-failed, or give the previous run\'s directory with --artifacts.';
  const AGAIN = 'Run the tests once without --last-failed to write a new one.';
  const cases: [string, string | undefined, string[], string, string][] = [
    ['no artifacts dir', undefined, [], '--last-failed needs the previous run\'s summary, and there is no artifacts/summary.json', NONE],
    ['another dir', undefined, ['--artifacts', 'out/ci'], `--last-failed needs the previous run's summary, and there is no ${path.join('out', 'ci', 'summary.json')}`, NONE],
    ['not JSON', '{"schemaVersion": 2,', [], '--last-failed cannot use artifacts/summary.json: it is not valid JSON', AGAIN],
    ['not a summary', '"hello"', [], '--last-failed cannot use artifacts/summary.json: it is not a run summary', AGAIN],
    ['another schemaVersion', '{"schemaVersion": 1, "tests": []}', [], '--last-failed cannot use artifacts/summary.json: it has schemaVersion 1 and this apollo-run reads schemaVersion 2 (another version wrote it)', AGAIN],
    ['no tests', '{"schemaVersion": 2}', [], '--last-failed cannot use artifacts/summary.json: it has no list of tests', AGAIN],
  ];
  for (const [what, text, args, message, hint] of cases) {
    const w = await world(t, THREE);
    if (text !== undefined) {
      await mkdir(w.artifacts, { recursive: true });
      await writeFile(path.join(w.artifacts, 'summary.json'), text);
      await writeFile(path.join(w.artifacts, 'junit.xml'), 'earlier\n');
    }
    const before = untouched(w.root);
    assert.equal(await w.run('--last-failed', ...args), 2, what);
    assert.equal(w.stderr.text, `apollo-run run: ${message}\n${hint}\n`, what);
    assert.equal(w.stdout.text, '', what);
    assert.deepEqual(w.ran, [], what);
    assert.deepEqual(untouched(w.root), before, `${what}: nothing is written or removed`);
    assert.equal(existsSync(w.artifacts), text !== undefined, what);
  }
});

// ---- 4. --debug ----

test('run --debug: debug lines on stderr with the elapsed time; what was loaded, each step and model call; never a secret, a prompt or the model\'s reasoning', async (t) => {
  const w = await world(t, {
    '.apollo/env/dev.yaml': `app:\n  android: ${SHOP_APP}\nsecrets:\n  password: \${APP_PASSWORD}\n`,
    '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Tap Next\n  - Type ${secrets.password} into the field\n',
  });
  w.deps.env = { APP_PASSWORD: 'hunter2-secret' };
  // The model repeats the secret in its reasoning and in why it failed.
  w.scripts.a = [[
    tap(), done(),
    reply({ plan: 'type hunter2-secret', think: 'the password is hunter2-secret', decision: { status: 'failed', reason: 'cannot type hunter2-secret: no field' } }),
  ]];
  assert.equal(await w.run('--debug'), 1, w.stderr.text);
  const lines = w.stderr.text.trimEnd().split('\n');
  const debug = lines.filter((l) => l.startsWith('debug: '));
  assert.ok(debug.length > 25, `${debug.length} debug lines`);
  for (const line of debug) assert.match(line, /^debug: \+\d+\.\d{3}s \S/);
  const times = debug.map((l) => Number(/^debug: \+(\d+\.\d{3})s/.exec(l)![1]));
  assert.ok(times.every((x, i) => i === 0 || x >= times[i - 1]!), 'the elapsed time only grows');
  const text = debug.map((l) => l.replace(/^debug: \+\d+\.\d{3}s /, '')).join('\n');
  for (const expected of [
    /^apollo-run \S+ \(node v\d+\.\d+\.\d+, \w+ \w+\): run, from /m,
    /^workspace: .*proj \(tests .*\.apollo\/tests, env .*\.apollo\/env, config none\)$/m,
    /^env: dev from .*\.apollo\/env\/dev\.yaml; .*1 secrets declared$/m,
    /^models config: no config file; user-level config /m,
    /^model for planner: /m,
    /^limits in effect over each test's own: /m,
    /^allow: --allow \[\], user-level config \[\]$/m,
    /^lease: test a leased fake-1 \(android emulator, Fake Pixel, OS 14\); its driver is started$/m,
    /^test a: attempt 1 of 1 starts on fake-1 \(android\)/m,
    /^test a: step 1 \(steps\) action: "Tap Next"$/m,
    /^test a: step 1 plan \(.+\): tap "the Next button"$/m,
    /^test a: step 1 act: tap \(\d+, \d+\)$/m,
    /^test a: step 2 \(steps\) action: "Type \$\{secrets\.password\} into the field"$/m,
    /^test a: step 2 ended: failed in .*cannot type \$\{secrets\.password\}: no field/m,
    /^model call: planner \S+ \d+(ms|s), \d+ in \/ \d+ out, \$0\.00/m,
    /^reports: wrote .*junit\.xml, .*summary\.md and .*summary\.json \(state done, exit code 1\)$/m,
    /^run: ended with exit code 1, 0 problems$/m,
  ]) assert.match(text, expected);
  // The secret's value is in no line of stderr (debug, progress or warning); nor is what the model was thinking.
  assert.deepEqual(lines.filter((l) => l.includes('hunter2-secret')), []);
  assert.doesNotMatch(w.stderr.text, /THE-PLAN|THE-REASONING|the password is/);
  // Progress lines are still there, between the debug lines.
  assert.ok(lines.some((l) => l === '[1/1] a: started on fake-1 (android)'));
  // stdout is what it is without --debug.
  assert.doesNotMatch(w.stdout.text, /debug:/);
});

test('--debug wins over --quiet for debug lines; APOLLO_DEBUG=1 is --debug; without either there is no debug line', async (t) => {
  const run = async (env: Record<string, string>, ...args: string[]): Promise<string> => {
    const w = await world(t, { '.apollo/tests/a.yaml': TEST_YAML('a') });
    w.deps.env = env;
    assert.equal(await w.run(...args), 0, w.stderr.text);
    return w.stderr.text;
  };
  const both = await run({}, '--quiet', '--debug');
  assert.match(both, /^debug: \+\d+\.\d{3}s test a: step 1 \(steps\) action: "Tap Next"$/m);
  assert.doesNotMatch(both, /^\[1\/1\] |^running 1 test/m, 'no progress line with --quiet');
  assert.ok(both.split('\n').every((l) => l === '' || l.startsWith('debug: ') || l.startsWith('warning: ')), both);

  for (const on of ['1', 'true']) {
    const fromEnv = await run({ APOLLO_DEBUG: on });
    assert.match(fromEnv, /^debug: \+\d+\.\d{3}s workspace: /m, on);
    assert.match(fromEnv, /^\[1\/1\] a: started on /m);
  }
  const off: Record<string, string>[] = [{}, { APOLLO_DEBUG: '0' }, { APOLLO_DEBUG: '' }];
  for (const env of off) assert.doesNotMatch(await run(env), /^debug: /m);
});

test('every command takes --debug, also before the command: debug lines on stderr, stdout as it is without it', async (t) => {
  const w = await world(t, { ...THREE, '.apollo/env/dev.yaml': `app:\n  android: ${SHOP_APP}\n` });
  const cli = async (args: string[], over: Partial<CliDeps> = {}): Promise<{ code: number; out: string; err: string }> => {
    w.stdout.clear();
    w.stderr.clear();
    const code = await main(args, { ...w.deps, ...over });
    return { code, out: w.stdout.text, err: w.stderr.text };
  };
  const debugLines = (err: string): string[] => err.split('\n').filter((l) => l.startsWith('debug: ')).map((l) => l.replace(/^debug: \+\d+\.\d{3}s /, ''));

  // list: the workspace that was found and what was read from it.
  const list = await cli(['list']);
  for (const args of [['list', '--debug'], ['--debug', 'list'], ['list', '--json', '--debug']]) {
    const r = await cli(args);
    assert.equal(r.code, 0, args.join(' '));
    if (!args.includes('--json')) assert.equal(r.out, list.out, 'the listing is the same');
    else assert.doesNotThrow(() => JSON.parse(r.out), 'stdout is still JSON alone');
    const lines = debugLines(r.err);
    assert.match(lines[0]!, /^apollo-run \S+ \(node v[\d.]+, \w+ \w+\): list, from /);
    assert.match(lines[1]!, /^list: workspace .*proj \(tests .*\.apollo\/tests, suites .*, env .*, config none\), found from /);
    assert.match(lines[2]!, /^list: read 3 test files under .* with env dev: 3 tests, 0 suites, 0 problems$/);
    assert.equal(r.err.split('\n').filter((l) => l && !l.startsWith('debug: ')).length, 0);
  }
  assert.equal((await cli(['list'], { env: { APOLLO_DEBUG: '1' } })).err.startsWith('debug: +'), true, 'APOLLO_DEBUG=1 on any command');
  assert.equal(list.err, '');

  // devices: the listing, and JSON on stdout untouched.
  const device: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '15', state: 'ready' };
  const pool: CliPool = { list: async () => [device], acquire: async () => new FakeApp(counterApp()), release: async () => {} };
  const plainDevices = await cli(['devices', '--json'], { createPool: () => pool });
  const devices = await cli(['devices', '--json', '--debug'], { createPool: () => pool });
  assert.equal(devices.code, 0);
  assert.equal(devices.out, plainDevices.out);
  assert.deepEqual(debugLines(devices.err).slice(1), ['devices: listing android and ios devices', 'devices: 1 found: emulator-5554 (android emulator, ready)']);

  // doctor: what it loaded, and every host command it ran with how it ended.
  const ranByDoctor: string[] = [];
  const fakeDoctor = (opts: DoctorOptions) => runDoctor({
    ...opts,
    hostPlatform: 'linux',
    run: async (file, args) => {
      ranByDoctor.push([path.basename(file), ...args].join(' '));
      if (path.basename(file) === 'adb' && args[0] === 'version') return { code: 0, stdout: 'Android Debug Bridge version 1.0.41\nVersion 35.0.2\n', stderr: '' };
      throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' });
    },
  });
  const plainDoctor = await cli(['doctor', '--platform', 'android'], { runDoctor: fakeDoctor });
  ranByDoctor.length = 0;
  const doctor = await cli(['doctor', '--platform', 'android', '--debug'], { runDoctor: fakeDoctor });
  assert.equal(doctor.code, plainDoctor.code);
  assert.equal(doctor.out, plainDoctor.out, 'the report is the same');
  const doctorLines = debugLines(doctor.err);
  assert.ok(doctorLines.some((l) => /^doctor: workspace .*proj \(tests .*, env .*, config none\), found from /.test(l)), doctorLines.join('\n'));
  assert.ok(doctorLines.some((l) => /^doctor: models config no config file; user-level config /.test(l)));
  assert.ok(doctorLines.some((l) => /^doctor ran: adb version: exit 0 in \d+ms$/.test(l)));
  assert.ok(ranByDoctor.length > 1, 'the checks ran host commands');
  assert.equal(doctorLines.filter((l) => l.startsWith('doctor ran: ')).length, ranByDoctor.length, 'one line per host command');
  assert.ok(doctorLines.some((l) => /^doctor ran: .*: not found in \d+ms$/.test(l)));
  assert.match(doctorLines.at(-1)!, /^doctor: \d+ checks: \d+ ok, \d+ warn, \d+ fail, \d+ skipped$/);
  assert.equal(plainDoctor.err, 'apollo-run doctor: checking this machine (up to a minute)...\n');

  // init: the workspace, whether app ids are looked for, each file written or kept.
  const init = await cli(['init', '--android', 'com.acme.shop', '--debug']);
  assert.equal(init.code, 0, init.err);
  const initLines = debugLines(init.err);
  assert.ok(initLines.some((l) => /^init: workspace .*proj \(exists, config none; tests .*, env .*\)$/.test(l)), initLines.join('\n'));
  assert.ok(initLines.some((l) => /^init: .*\.apollo\/env\/dev\.yaml is there, so no app ids are looked for$/.test(l)), initLines.join('\n'));
  assert.ok(initLines.some((l) => /^init: kept \(it exists\) .*\.apollo\/env\/dev\.yaml$/.test(l)));
  assert.ok(initLines.some((l) => /^init: wrote .*\.apollo\/tests\/smoke\/app-opens\.yaml$/.test(l)));

  await rm(path.join(w.root, '.apollo/env/dev.yaml'));
  const fresh = await cli(['init', '--debug']);
  assert.ok(debugLines(fresh.err).some((l) => /^init: app ids found in .*: android \[.*\], ios \[.*\]$/.test(l)), fresh.err);

  // mcp serve: where the workspace is looked for, and the server start, before the server takes over.
  let served: string | undefined;
  const serve = await cli(['mcp', 'serve', '--debug'], { serveMcp: async (cwd) => { served = cwd; return 0; } });
  assert.equal(serve.code, 0);
  assert.equal(served, w.root);
  assert.equal(serve.out, '', 'stdout carries the protocol only');
  assert.match(debugLines(serve.err)[1]!, /^mcp serve: looking for the workspace upward from .*proj \(the current directory\)$/);
  assert.match(debugLines(serve.err)[2]!, /^mcp serve: starting the MCP server on stdio/);

  // mcp install and report take the flag too.
  const install = await cli(['mcp', 'install', '--client', 'cursor', '--dry-run', '--debug']);
  assert.equal(install.code, 0, install.err);
  assert.match(debugLines(install.err)[1]!, /^mcp install: client cursor, scope the default, home .*, from .*; the entry runs /);
  await mkdir(w.artifacts, { recursive: true });
  const report = cli(['report', '--debug'], { serveReport: async () => ({ url: 'http://127.0.0.1:1/?token=x', close: async () => {} }) as never });
  for (let i = 0; i < 50 && w.signals.listenerCount('SIGINT') === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  w.signals.emit('SIGINT', 'SIGINT');
  assert.equal((await report).code, 0);
  assert.match(debugLines(w.stderr.text)[1]!, /^report: serving .*artifacts on a free port of 127\.0\.0\.1$/);

  // A usage error is the same two lines with the flag as without, after the line that says what ran.
  const usage = await cli(['doctor', '--jsno', '--debug']);
  assert.deepEqual([usage.code, usage.out], [2, '']);
  assert.match(usage.err, /^debug: \+\d+\.\d{3}s apollo-run \S+ \(node .*\): doctor, from .*\napollo-run doctor: unknown option "--jsno"\. Did you mean "--json"\?\nRun "apollo-run doctor --help" for usage\.\n$/);
  assert.deepEqual(await cli(['--debug']), { code: 2, out: '', err: (await cli([])).err });
  assert.equal((await cli(['--debug', '--version'])).out, (await cli(['--version'])).out);
});
