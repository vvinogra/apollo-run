// A terminal's Ctrl-C, and its closing, signal the whole process group. The processes a driver keeps
// running (the instrumentation, the runner, recorders) are not in it: the restores need them after
// the signal. They still do not outlive this process.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';

const posix = { skip: process.platform === 'win32', timeout: 60_000 };
const module = (path: string): string => JSON.stringify(new URL(path, import.meta.url).href);

/** A process that starts one long-lived child as a driver does, and exits when its stdin ends. */
const OWNER = `
import { writeSync } from 'node:fs';
import { defaultSpawner } from ${module('../core/process.js')};
if (process.argv[1] !== 'none') process.on(process.argv[1], () => writeSync(1, 'signalled\\n'));
const child = defaultSpawner(process.execPath, ['-e', 'process.stdout.write("up"); setInterval(() => {}, 1000)']);
child.stdout.once('data', () => writeSync(1, 'child ' + child.pid + '\\n'));
process.stdin.on('end', () => process.exit(0)).resume();
`;

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 500 && alive(pid); i++) await pause(20);
  return !alive(pid);
}

/** The owner in a process group of its own, as a shell starts a job, and the pid of its child. */
async function owner(t: TestContext, handles: NodeJS.Signals | 'none') {
  const proc = spawn(process.execPath, ['--input-type=module', '-e', OWNER, handles], { detached: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const exit = once(proc, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  let out = '';
  proc.stdout.on('data', (d: Buffer) => { out += d.toString(); });
  const said = async (line: RegExp): Promise<RegExpExecArray> => {
    for (;;) {
      const found = line.exec(out);
      if (found) return found;
      assert.equal(proc.exitCode ?? proc.signalCode, null, `the owner left: ${out}`);
      await pause(20);
    }
  };
  const child = Number((await said(/^child (\d+)$/m))[1]);
  t.after(() => {
    for (const pid of [proc.pid!, child]) if (alive(pid)) process.kill(pid, 'SIGKILL');
  });
  return { proc, child, exit, said };
}

for (const signal of ['SIGINT', 'SIGHUP', 'SIGTERM', 'SIGQUIT'] as const) {
  test(`${signal} to the group of an application that handles it does not reach what a driver runs`, posix, async (t) => {
    const { proc, child, exit, said } = await owner(t, signal);
    process.kill(-proc.pid!, signal);
    await said(/^signalled$/m);
    // Time for the signal to have ended it, had it arrived.
    await pause(200);
    assert.ok(alive(child), 'the child is still running');
    proc.stdin.end();
    assert.deepEqual(await exit, [0, null]);
    assert.ok(await gone(child), 'and it ends with the application');
  });

  test(`${signal} that nothing handles ends what a driver runs, with the application`, posix, async (t) => {
    const { proc, child, exit } = await owner(t, 'none');
    process.kill(-proc.pid!, signal);
    assert.deepEqual(await exit, [null, signal]);
    assert.ok(await gone(child), 'the child is gone');
  });
}
