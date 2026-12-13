import { test } from 'node:test';
import assert from 'node:assert/strict';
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
