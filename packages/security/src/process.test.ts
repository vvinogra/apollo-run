import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { rerunningSignalled, run, runChecked } from './process.js';

const node = process.execPath;
const printArgv = 'process.stdout.write(JSON.stringify(process.argv.slice(1)))';

test('rejects NUL bytes before spawning', () => {
  assert.throws(() => run(node, ['-e', 'x\0y']), TypeError);
  assert.throws(() => run('no\0de', []), TypeError);
});

test('rejects non-string arguments', () => {
  assert.throws(() => run(node, [42 as unknown as string]), TypeError);
});

test('no shell interpretation: metacharacters arrive as one literal argument', async () => {
  const hostile = ['com.app; rm -rf /', '$(id)', '`id`', 'a && b', "it's", '"q"', '*', '> /tmp/x', '$HOME'];
  const r = await run(node, ['-e', printArgv, ...hostile]);
  assert.equal(r.code, 0);
  assert.deepEqual(JSON.parse(r.stdout), hostile);
});

test('passes stdin input', async () => {
  const r = await run(node, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'hello' });
  assert.equal(r.stdout, 'hello');
});

test('caps captured output at maxOutputBytes', async () => {
  const r = await run(node, ['-e', 'process.stdout.write("x".repeat(100000))'], { maxOutputBytes: 1000 });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.length, 1000);
  assert.equal(r.truncated, true);
});

test('abort via signal kills the child and rejects', async () => {
  const ac = new AbortController();
  const p = run(node, ['-e', 'setTimeout(() => {}, 30000)'], { signal: ac.signal });
  setTimeout(() => ac.abort(), 50);
  await assert.rejects(p, (e: Error) => e.name === 'AbortError');
});

test('timeout kills the child and reports timedOut', async () => {
  const started = Date.now();
  const r = await run(node, ['-e', 'setTimeout(() => {}, 30000)'], { timeoutMs: 100 });
  assert.equal(r.timedOut, true);
  assert.ok(Date.now() - started < 10000);
  await assert.rejects(runChecked(node, ['-e', 'setTimeout(() => {}, 30000)'], { timeoutMs: 100 }), /timed out/);
});

test('runChecked rejects on non-zero exit with stderr', async () => {
  await assert.rejects(runChecked(node, ['-e', 'console.error("boom"); process.exit(3)']), /exited 3: boom/);
  assert.equal(await runChecked(node, ['-e', 'process.stdout.write("ok")']), 'ok');
});

const posix = { skip: process.platform === 'win32' };
// A child that starts a grandchild sharing its stdout/stderr, prints the
// grandchild pid (or writes it to argv[1]), then idles.
const withGrandchild = `
const { spawn } = require('node:child_process');
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
console.log(g.pid);
if (process.argv[1]) require('node:fs').writeFileSync(process.argv[1], String(g.pid));
setInterval(() => {}, 1000);`;

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// A busy machine takes any time to start node or to reap a process, so these tests wait for what
// they need to happen and bound only what would otherwise never end.
const SETTLED_MS = 20_000;
/** The real timer: some tests mock setTimeout to move `run`'s own timers by hand. */
const realSetTimeout = setTimeout;
const pause = (ms: number): Promise<void> => new Promise((r) => realSetTimeout(r, ms));

async function waitDead(pid: number, ms = SETTLED_MS): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await pause(25);
  }
  return !alive(pid);
}

/** What a child wrote to `file`, once it has. */
async function written(file: string): Promise<string> {
  for (;;) {
    const text = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
    if (text) return text;
    await pause(20);
  }
}

function scratch(t: TestContext): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('timeout is bounded even when a grandchild holds stdout, and the grandchild dies', { ...posix, timeout: 60_000 }, async (t) => {
  const pidFile = path.join(scratch(t), 'pid');
  // The timeout runs from the spawn, so it is moved by hand once the grandchild is up.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = run(node, ['-e', withGrandchild, pidFile], { timeoutMs: 500 });
  const grandchild = Number(await written(pidFile));
  t.mock.timers.tick(500);
  // The whole tree takes the SIGTERM: it settles with no more of run's time, neither grace nor drain.
  const r = await running;
  t.mock.timers.reset();
  assert.equal(r.timedOut, true);
  assert.equal(Number(r.stdout.trim()), grandchild, 'what it printed before the timeout is kept');
  assert.ok(await waitDead(grandchild), 'grandchild still running');
});

test('a child that ignores SIGTERM is SIGKILLed after killGraceMs', { ...posix, timeout: 60_000 }, async (t) => {
  const ready = path.join(scratch(t), 'ready');
  const ignoresSigterm = `
process.on('SIGTERM', () => {});
require('node:fs').writeFileSync(process.argv[1], String(process.pid));
setInterval(() => {}, 1000);`;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = run(node, ['-e', ignoresSigterm, ready], { timeoutMs: 200, killGraceMs: 300 });
  const child = Number(await written(ready));
  t.mock.timers.tick(200);
  // Time for a SIGKILL to land, had one been sent with the SIGTERM instead of after the grace.
  await pause(200);
  assert.ok(alive(child), 'still running: it ignores SIGTERM and the grace is not over');
  t.mock.timers.tick(300);
  const r = await running;
  assert.equal(r.timedOut, true);
  assert.equal(r.signal, 'SIGKILL');
});

test('abort kills grandchildren and rejects promptly', { ...posix, timeout: 60_000 }, async (t) => {
  const pidFile = path.join(scratch(t), 'pid');
  const ac = new AbortController();
  const p = run(node, ['-e', withGrandchild, pidFile], { signal: ac.signal });
  const grandchild = Number(await written(pidFile));
  const started = Date.now();
  ac.abort();
  await assert.rejects(p, (e: Error) => e.name === 'AbortError');
  assert.ok(Date.now() - started < SETTLED_MS);
  assert.ok(await waitDead(grandchild), 'grandchild survived the abort');
});

test('an already-aborted signal rejects without spawning', async () => {
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(run(node, ['-e', 'setTimeout(()=>{}, 30000)'], { signal: ac.signal }), (e: Error) => e.name === 'AbortError');
});

test('runChecked: redactor hides secrets in the error; long args are cut', async () => {
  const secret = 'hunter2-very-secret';
  const redactor = (t: string): string => t.split(secret).join('***');
  await assert.rejects(
    runChecked(node, ['-e', 'console.error(process.argv[1]); process.exit(2)', secret], { redactor }),
    (e: Error) => !e.message.includes(secret) && /exited 2/.test(e.message),
  );
  const long = 'x'.repeat(5000);
  await assert.rejects(runChecked(node, ['-e', 'process.exit(1)', long]), (e: Error) => !e.message.includes(long) && e.message.length < 1000);
});

const PROCESS_URL = new URL('./process.js', import.meta.url).href;

/**
 * A parent process that runs a long child (which starts a grandchild) through
 * `run()`, writes both pids, then receives `sig`. `appHandler` is extra code
 * run first (e.g. the app's own signal listener).
 */
async function signalParent(sig: NodeJS.Signals, appHandler = ''): Promise<{ code: number | null; signal: NodeJS.Signals | null; child: number; grandchild: number; out: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-sig-'));
  try {
    const pidFile = path.join(dir, 'gpid');
    const code = `
      import { run } from ${JSON.stringify(PROCESS_URL)};
      import { readFileSync, existsSync } from 'node:fs';
      ${appHandler}
      const p = run(process.execPath, ['-e', ${JSON.stringify(withGrandchild)}, ${JSON.stringify(pidFile)}]);
      p.catch(() => {});
      while (!existsSync(${JSON.stringify(pidFile)}) || !readFileSync(${JSON.stringify(pidFile)}, 'utf8')) await new Promise((r) => setTimeout(r, 20));
      console.log('READY ' + readFileSync(${JSON.stringify(pidFile)}, 'utf8'));
      setInterval(() => {}, 1000);`;
    const parent = spawn(node, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    parent.stdout.on('data', (d: Buffer) => { out += d.toString(); });
    const grandchild = await new Promise<number>((resolve) => {
      const check = (): void => {
        const m = /READY (\d+)/.exec(out);
        if (m) resolve(Number(m[1])); else setTimeout(check, 20);
      };
      check();
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => parent.on('exit', (c, s) => r({ code: c, signal: s })));
    parent.kill(sig);
    const res = await Promise.race([exited, new Promise<{ code: null; signal: null }>((r) => setTimeout(() => { parent.kill('SIGKILL'); r({ code: null, signal: null }); }, SETTLED_MS).unref())]);
    return { ...res, child: parent.pid!, grandchild, out };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  test(`${sig} without an app handler: detached children are killed and the process dies of ${sig}`, posix, async () => {
    const r = await signalParent(sig);
    assert.equal(r.signal, sig, `parent ended with ${JSON.stringify(r)}`);
    assert.ok(await waitDead(r.grandchild), 'grandchild orphaned');
  });
}

test('an app that handles SIGINT itself keeps control of exiting; children still die when it exits', posix, async () => {
  const r = await signalParent('SIGINT', "process.on('SIGINT', () => { console.log('APP'); setTimeout(() => process.exit(7), 200); });");
  assert.equal(r.code, 7, `parent ended with ${JSON.stringify(r)}`);
  assert.match(r.out, /APP/);
  assert.ok(await waitDead(r.grandchild), 'grandchild orphaned');
});

/**
 * A parent process that handles `sig` as a run does: its handler cleans up with a command of its
 * own and exits 7 once that ends. A command is in flight when the signal arrives. With `again` the
 * signal comes a second time while the cleanup command runs.
 */
async function cleanUpOnSignal(sig: NodeJS.Signals, again: boolean, listen: 'on' | 'once' = 'on'): Promise<{ code: number | null; out: string }> {
  const code = `
    import { run } from ${JSON.stringify(PROCESS_URL)};
    let cleaning = false;
    process.${listen}(${JSON.stringify(sig)}, () => {
      if (cleaning) return;
      cleaning = true;
      run(process.execPath, ['-e', 'setTimeout(() => {}, 1000)']).then((r) => {
        process.stdout.write('CLEANUP ' + r.code, () => process.exit(7));
      });
      console.log('CLEANING');
    });
    run(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    console.log('READY');`;
  const parent = spawn(node, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  const said = (word: string): Promise<void> => new Promise((resolve) => {
    const check = (): void => { if (out.includes(word)) resolve(); else setTimeout(check, 20); };
    check();
  });
  parent.stdout.on('data', (d: Buffer) => { out += d.toString(); });
  const exited = new Promise<number | null>((r) => parent.on('close', (c) => r(c)));
  await said('READY');
  parent.kill(sig);
  if (again) {
    await said('CLEANING');
    parent.kill(sig);
  }
  const stuck = setTimeout(() => parent.kill('SIGKILL'), SETTLED_MS);
  try {
    return { code: await exited, out };
  } finally {
    clearTimeout(stuck);
  }
}

// A terminal that closes sends SIGHUP twice. And the handler's first command starts within the
// signal's own emit, before this package's listener runs.
for (const [sig, again] of [['SIGINT', false], ['SIGTERM', false], ['SIGHUP', false], ['SIGHUP', true]] as const) {
  test(`${sig}${again ? ' sent twice' : ''} does not kill what an app that handles it runs to clean up`, posix, async () => {
    const r = await cleanUpOnSignal(sig, again);
    assert.match(r.out, /CLEANUP 0/);
    assert.equal(r.code, 7);
  });
}

// A `once` listener is off the list by the time it runs.
test('a once listener also counts as the app handling the signal', posix, async () => {
  const r = await cleanUpOnSignal('SIGINT', false, 'once');
  assert.match(r.out, /CLEANUP 0/);
  assert.equal(r.code, 7);
});

// A command that counts its starts in a file, and ends itself by `signal` in the first `times` of them.
const endsItself = `
const fs = require('node:fs');
const [starts, times, signal] = process.argv.slice(1);
fs.appendFileSync(starts, '.');
if (fs.readFileSync(starts).length > Number(times)) process.stdout.write('done');
else { process.kill(process.pid, signal); setInterval(() => {}, 1000); }
`;

function selfEnding(t: TestContext, times: number, signal: NodeJS.Signals) {
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-rerun-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const starts = path.join(dir, 'starts');
  return { args: ['-e', endsItself, starts, String(times), signal], starts: () => readFileSync(starts, 'utf8').length };
}

for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
  test(`a command that puts something back and is ended by ${signal} is run again`, posix, async (t) => {
    const command = selfEnding(t, 1, signal);
    const result = await rerunningSignalled(() => run(node, command.args));
    assert.deepEqual([result.code, result.signal, result.stdout], [0, null, 'done']);
    assert.equal(command.starts(), 2);
  });
}

test('a command is run again only so often', posix, async (t) => {
  const command = selfEnding(t, 100, 'SIGHUP');
  const result = await rerunningSignalled(() => run(node, command.args));
  assert.equal(result.signal, 'SIGHUP');
  assert.equal(command.starts(), 3);
});

test('no other command is run again', posix, async (t) => {
  const outside = selfEnding(t, 1, 'SIGHUP');
  assert.equal((await run(node, outside.args)).signal, 'SIGHUP');
  assert.equal(outside.starts(), 1);
  const otherSignal = selfEnding(t, 1, 'SIGKILL');
  assert.equal((await rerunningSignalled(() => run(node, otherSignal.args))).signal, 'SIGKILL');
  assert.equal(otherSignal.starts(), 1);
});

test('a command that its own time limit or cancel ends is not run again', { ...posix, timeout: 60_000 }, async (t) => {
  const dir = scratch(t);
  const hang = (name: string) => ['-e', "require('node:fs').writeFileSync(process.argv[1], '.', { flag: 'a' }); setInterval(() => {}, 1000)", path.join(dir, name)];
  // The limit is reached only once the command is known to run, however long node takes to start.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = rerunningSignalled(() => run(node, hang('timed'), { timeoutMs: 200 }));
  await written(path.join(dir, 'timed'));
  t.mock.timers.tick(200);
  const timed = await running;
  t.mock.timers.reset();
  assert.deepEqual([timed.timedOut, timed.signal], [true, 'SIGTERM']);
  const controller = new AbortController();
  const cancelled = rerunningSignalled(() => run(node, hang('cancelled'), { signal: controller.signal }));
  await written(path.join(dir, 'cancelled'));
  controller.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  for (const name of ['timed', 'cancelled']) assert.equal(readFileSync(path.join(dir, name), 'utf8'), '.', name);
});
