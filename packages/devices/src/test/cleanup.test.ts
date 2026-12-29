import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { CleanupStack, SignalCleanup } from '../core/cleanup.js';
import { FakeHost, stripAdbPrefix } from '../testing/fakes.js';
import { makeAndroid, makeIos } from './helpers.js';

function blockInstallUntilAborted(host: FakeHost, onBlocked: () => void): void {
  host.hooks.push(async (call) => {
    if (call.file === 'plutil') return undefined;
    const rest = call.file === 'xcrun' ? call.args.slice(1) : stripAdbPrefix(call.args).rest;
    if (rest[0] !== 'install') return undefined;
    const signal = call.opts?.signal;
    onBlocked();
    await new Promise<void>((resolve) => {
      if (signal?.aborted) resolve(); else signal?.addEventListener('abort', () => resolve(), { once: true });
    });
    return { code: 130, stdout: '', stderr: 'killed' };
  });
}

test('Ctrl-C during driver install: no adb forward or temp file remains', async () => {
  const host = new FakeHost();
  const { driver, sig, tempRoot } = makeAndroid({ host });
  let blocked!: () => void;
  const installing = new Promise<void>((r) => { blocked = r; });
  blockInstallUntilAborted(host, blocked);
  const starting = driver.start();
  await installing;
  assert.equal(readdirSync(tempRoot).length, 1, 'temp dir exists during setup');
  sig.emitter.emit('SIGINT', 'SIGINT');
  await assert.rejects(starting, { name: 'DriverNotReadyError', reason: 'aborted' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sig.exits, ['SIGINT'], 'signal handler ran and then exited');
  assert.equal(host.forwards.size, 0);
  assert.deepEqual(readdirSync(tempRoot), []);
  assert.equal(sig.emitter.listenerCount('SIGINT'), 0, 'signal listener removed');
});

test('Ctrl-C after the forward exists removes it (iOS: runner stopped)', async () => {
  const android = makeAndroid();
  let forwarded!: () => void;
  const hasForward = new Promise<void>((r) => { forwarded = r; });
  android.rpc.on('getHierarchy', async (_req, opts) => {
    forwarded();
    await new Promise((r) => opts?.signal?.addEventListener('abort', r, { once: true }));
    throw new Error('cancelled');
  });
  const starting = android.driver.start();
  await hasForward;
  assert.equal(android.host.forwards.size, 1);
  await android.sig.signals.handle('SIGINT');
  await assert.rejects(starting, { reason: 'aborted' });
  assert.equal(android.host.forwards.size, 0);
  assert.ok(android.host.spawned.every((c) => c.hasExited()));
  assert.deepEqual(readdirSync(android.tempRoot), []);

  const ios = makeIos();
  let up!: () => void;
  const running = new Promise<void>((r) => { up = r; });
  ios.rpc.on('getHierarchy', async (_req, opts) => {
    up();
    await new Promise((r) => opts?.signal?.addEventListener('abort', r, { once: true }));
    throw new Error('cancelled');
  });
  const s2 = ios.driver.start();
  await running;
  await ios.sig.signals.handle('SIGINT');
  await assert.rejects(s2, { reason: 'aborted' });
  assert.ok(ios.host.spawned.every((c) => c.hasExited()));
  assert.ok(ios.host.simctlCommands().includes('simctl terminate AAAA-BBBB app.apollo.iosUITests.simrunner.xctrunner'));
  assert.deepEqual(readdirSync(ios.tempRoot), []);
});

test('AbortSignal during setup cleans up like SIGINT', async () => {
  const host = new FakeHost();
  const { driver, tempRoot } = makeAndroid({ host });
  const ac = new AbortController();
  blockInstallUntilAborted(host, () => ac.abort());
  await assert.rejects(driver.start(ac.signal), { reason: 'aborted' });
  assert.equal(host.forwards.size, 0);
  assert.deepEqual(readdirSync(tempRoot), []);
});

test('install failure: rollback, named cause', async () => {
  const host = new FakeHost();
  host.hooks.push((call) => (stripAdbPrefix(call.args).rest[0] === 'install' ? { code: 0, stdout: 'Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]', stderr: '' } : undefined));
  const { driver, tempRoot } = makeAndroid({ host });
  await assert.rejects(driver.start(), { reason: 'install_failed' });
  assert.deepEqual(readdirSync(tempRoot), []);
});

test('success path: dispose removes forward, stops instrumentation and recordings, releases port', async () => {
  const { driver, host, ports, tempRoot, sig } = makeAndroid();
  await driver.start();
  assert.equal(host.forwards.size, 1);
  const [fwd] = [...host.forwards];
  assert.match(fwd!, /^emulator-5554 tcp:(\d+) tcp:\1$/, 'same port on both sides (no drift)');
  await driver.startRecording('/tmp/apollo-test.mp4');
  await driver.dispose();
  await driver.dispose(); // idempotent
  assert.equal(host.forwards.size, 0);
  assert.equal(ports.get('emulator-5554'), undefined);
  assert.ok(host.spawned.every((c) => c.hasExited()));
  const recorder = host.spawned.find((c) => c.file === 'scrcpy');
  assert.deepEqual(recorder?.signals, ['SIGINT'], 'recorder stopped with SIGINT so the file is finalised');
  assert.deepEqual(readdirSync(tempRoot), []);
  assert.equal(sig.emitter.listenerCount('SIGINT'), 0);
});

test('CleanupStack runs in reverse order, collects errors, and shares concurrent runs', async () => {
  const order: string[] = [];
  const ac = new AbortController();
  const stack = new CleanupStack(ac);
  stack.add('a', () => { order.push('a'); });
  stack.add('b', () => { throw new Error('boom'); });
  const remove = stack.add('c', () => { order.push('c'); });
  stack.add('d', async () => { order.push('d'); });
  remove();
  const [e1, e2] = await Promise.all([stack.runAll(), stack.runAll()]);
  assert.deepEqual(order, ['d', 'a']);
  assert.equal(e1, e2);
  assert.match(e1[0]!.message, /cleanup b: boom/);
  assert.ok(ac.signal.aborted, 'in-flight setup is aborted first');
});

test('Ctrl-C says what could not be cleaned up', async () => {
  const said: string[] = [];
  const signals = new SignalCleanup(new EventEmitter() as unknown as NodeJS.Process, () => {}, 1_000, (m) => said.push(m));
  const stack = new CleanupStack();
  stack.add('restore orientation', () => Promise.reject(new Error('the runner is gone')));
  signals.register(stack);
  await signals.handle('SIGINT');
  assert.deepEqual(said, ['cleanup restore orientation: the runner is gone']);
});
