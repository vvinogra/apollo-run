import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { run, runChecked } from './process.js';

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
if (process.argv[1]) require('node:fs').writeFileSync(process.argv[1], String(g.pid)); else console.log(g.pid);
setInterval(() => {}, 1000);`;

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitDead(pid: number, ms = 2000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !alive(pid);
}

test('timeout is bounded even when a grandchild holds stdout, and the grandchild dies', posix, async () => {
  const started = Date.now();
  const r = await run(node, ['-e', withGrandchild], { timeoutMs: 500 });
  const took = Date.now() - started;
  assert.equal(r.timedOut, true);
  assert.ok(took < 4000, `took ${took} ms`);
  const grandchild = Number(r.stdout.trim());
  assert.ok(grandchild > 0, `no grandchild pid in ${JSON.stringify(r.stdout)}`);
  assert.ok(await waitDead(grandchild), 'grandchild still running');
});

test('a child that ignores SIGTERM is SIGKILLed after killGraceMs', posix, async () => {
  const started = Date.now();
  const r = await run(node, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { timeoutMs: 200, killGraceMs: 300 });
  const took = Date.now() - started;
  assert.equal(r.timedOut, true);
  assert.ok(took < 3000, `took ${took} ms`);
});

test('abort kills grandchildren and rejects promptly', posix, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'appolo-run-'));
  try {
    const pidFile = path.join(dir, 'pid');
    const ac = new AbortController();
    const p = run(node, ['-e', withGrandchild, pidFile], { signal: ac.signal });
    setTimeout(() => ac.abort(), 500);
    const started = Date.now();
    await assert.rejects(p, (e: Error) => e.name === 'AbortError');
    assert.ok(Date.now() - started < 4000);
    const grandchild = Number(readFileSync(pidFile, 'utf8').trim());
    assert.ok(grandchild > 0);
    assert.ok(await waitDead(grandchild), 'grandchild survived the abort');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  const dir = mkdtempSync(path.join(tmpdir(), 'appolo-sig-'));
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
    const res = await Promise.race([exited, new Promise<{ code: null; signal: null }>((r) => setTimeout(() => { parent.kill('SIGKILL'); r({ code: null, signal: null }); }, 3000))]);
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

test('an app that handles SIGINT itself keeps control of exiting; children are still killed', posix, async () => {
  const r = await signalParent('SIGINT', "process.on('SIGINT', () => { console.log('APP'); setTimeout(() => process.exit(7), 200); });");
  assert.equal(r.code, 7, `parent ended with ${JSON.stringify(r)}`);
  assert.match(r.out, /APP/);
  assert.ok(await waitDead(r.grandchild), 'grandchild orphaned');
});
