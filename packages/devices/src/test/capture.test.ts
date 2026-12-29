import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CaptureProcess, ScreenRecording } from '../core/capture.js';
import { CleanupStack } from '../core/cleanup.js';
import { LineRing } from '../core/process.js';
import { DriverActionError, DriverNotReadyError } from '../types.js';
import { FakeHost, type FakeChild } from '../testing/fakes.js';
import { makeAndroid, makeIos, testTempDir } from './helpers.js';

test('log capture: stop resolves only after the file is fully written', async () => {
  const host = new FakeHost();
  const dir = testTempDir('apollo-logs-');
  const file = join(dir, 'device.log');
  const cap = new CaptureProcess(host.spawn, 'logcat');
  await cap.start('adb', ['logcat'], { pipeStdoutTo: file, settleMs: 5 });
  const child = host.spawned[0]!;
  for (let i = 0; i < 1000; i++) child.stdout.write(`line ${i}\n`);
  await cap.stop();
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1000);
  assert.equal(lines.at(-1), 'line 999');
  assert.deepEqual(child.signals, ['SIGINT']);
  assert.equal(await cap.stop(), true, 'idempotent');
});

test('a recorder that dies at startup fails start, not stop', async () => {
  const host = new FakeHost();
  const spawn: typeof host.spawn = (f, a) => {
    const c = host.spawn(f, a);
    setTimeout(() => { c.stderr.write('ERROR: Could not find any ADB device\n'); setTimeout(() => c.exit(1), 1); }, 1);
    return c;
  };
  const cap = new CaptureProcess(spawn, 'scrcpy recording');
  await assert.rejects(cap.start('scrcpy', ['--record', 'x.mp4'], { settleMs: 200 }), /exited during startup: ERROR: Could not find any ADB device/);
});

test('output ring is bounded', () => {
  const ring = new LineRing(3, 10);
  ring.push('a\nb\nc\nd\n' + 'x'.repeat(100) + '\n');
  assert.deepEqual(ring.recent(), ['c', 'd', 'x'.repeat(10)]);
});

test('iOS recording and log capture use simctl and stop on dispose', async () => {
  const { driver, host } = makeIos();
  await driver.start();
  const dir = testTempDir('apollo-ioslog-');
  await driver.startRecording(join(dir, 'v.mp4'));
  await driver.startLogCapture(join(dir, 'sim.log'));
  await assert.rejects(driver.startRecording(join(dir, 'w.mp4')), /already running/);
  await driver.stopRecording();
  const rec = host.spawned.find((c) => c.args.includes('recordVideo'))!;
  assert.deepEqual(rec.signals, ['SIGINT']);
  await driver.dispose();
  assert.ok(host.spawned.every((c) => c.hasExited()));
});

test('iOS: startRecording returns once simctl says it records, so a stop never signals it before that', async () => {
  const { driver, host } = makeIos();
  await driver.start();
  host.recorderOutput = null;
  const before = host.spawned.length;
  let started = false;
  const starting = driver.startRecording(join(testTempDir('apollo-rec-'), 'v.mp4')).then(() => { started = true; });
  const rec = host.spawned[before]!;
  const stopping = driver.stopRecording();
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(started, false, 'well past the old 300 ms wait');
  assert.deepEqual(rec.signals, [], 'not signalled before it records');
  rec.stderr.write('Note: No display specified.\nRecording ');
  rec.stderr.write('started\n');
  await starting;
  await stopping;
  assert.deepEqual(rec.signals, ['SIGINT']);
  await driver.dispose();
});

test('a recorder that never says it is ready is used after the timeout; an unclean stop says how it ended', async () => {
  const host = new FakeHost();
  const cap = new CaptureProcess(host.spawn, 'simctl recordVideo');
  await cap.start('xcrun', ['simctl', 'io', 'x', 'wait'], { readyText: 'Recording started', readyTimeoutMs: 20 });
  assert.equal(cap.running, true);
  host.spawned[0]!.sigintExitCode = null;
  assert.equal(await cap.stop(20), false);
  assert.match(cap.ending, /^the stop signal ended it before it could finish/);

  const died = new CaptureProcess(host.spawn, 'simctl recordVideo');
  await died.start('xcrun', ['simctl', 'io', 'x', 'wait'], { readyText: 'Recording started', readyTimeoutMs: 20 });
  host.spawned[1]!.stderr.write('A recording is already in progress\n');
  host.spawned[1]!.exit(16);
  assert.equal(await died.stop(20), false);
  assert.equal(died.ending, 'it had already ended with code 16; it said: A recording is already in progress');
});

test('a missing recorder tool is reported by name, not as a silent no-op', async () => {
  const { defaultSpawner } = await import('../core/process.js');
  const cap = new CaptureProcess(defaultSpawner, 'scrcpy recording');
  await assert.rejects(cap.start('apollo-no-such-tool-xyz', ['--record', 'x.mp4'], { settleMs: 2_000 }), /exited during startup: .*ENOENT/);
});

test('capture to an unwritable path rejects start, spawns nothing and does not crash the process', async () => {
  const host = new FakeHost();
  const cap = new CaptureProcess(host.spawn, 'logcat');
  await assert.rejects(cap.start('adb', ['logcat'], { pipeStdoutTo: '/nonexistent-dir/x.log', settleMs: 5 }), /cannot write \/nonexistent-dir\/x\.log/);
  assert.equal(host.spawned.length, 0, 'no child left running');
  assert.equal(cap.running, false);
});

test('a write error during capture kills the child and is reported by stop', { skip: !existsSync('/dev/full') && 'needs /dev/full' }, async () => {
  const host = new FakeHost();
  const cap = new CaptureProcess(host.spawn, 'logcat');
  await cap.start('adb', ['logcat'], { pipeStdoutTo: '/dev/full', settleMs: 5 });
  const child = host.spawned[0]!;
  child.stdout.write('line\n'.repeat(1000));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(child.hasExited(), 'child stopped after the write error');
  await assert.rejects(cap.stop(), /writing output failed/);
});

// ---- Screen recording: a stop during a pending start, and a stop that is not clean ----

/** A child that ignores SIGINT, as a hung recorder does: only SIGKILL ends it. */
function ignoreSigint(child: FakeChild): void {
  const kill = child.kill.bind(child);
  child.kill = (signal: NodeJS.Signals = 'SIGTERM'): boolean => {
    if (signal !== 'SIGINT') return kill(signal);
    child.signals.push(signal);
    return true;
  };
}

for (const platform of ['android', 'ios'] as const) {
  test(`${platform}: stopRecording while the start is still settling waits for it, then stops the recorder`, async () => {
    const { driver, host } = platform === 'android' ? makeAndroid() : makeIos();
    await driver.start();
    const before = host.spawned.length;
    const starting = driver.startRecording(join(testTempDir('apollo-rec-'), '.video.mp4.part'));
    const rec = host.spawned[before]!;
    assert.ok(rec, 'the recorder is spawned at once');
    assert.equal(rec.hasExited(), false);
    // The runner gave up waiting for the start (or the test ended) and stops it.
    await driver.stopRecording();
    await starting;
    assert.deepEqual(rec.signals, ['SIGINT'], 'stopped, not left running');
    assert.ok(rec.hasExited());
    await driver.stopRecording();
    // A new recording can start once the last one stopped.
    const again = driver.startRecording(join(testTempDir('apollo-rec-'), 'v.mp4'));
    await assert.rejects(driver.startRecording(join(testTempDir('apollo-rec-'), 'w.mp4')), /already running/, 'a pending start counts as running');
    await again;
    await driver.stopRecording();
    await driver.dispose();
    assert.ok(host.spawned.every((c) => c.hasExited()));
  });
}

test('a start that fails while a stop waits for it: the stop resolves, the start rejects, nothing stays registered', async () => {
  const { driver, host } = makeAndroid();
  await driver.start();
  const before = host.spawned.length;
  const starting = driver.startRecording('/tmp/apollo-x.mp4');
  const rec = host.spawned[before]!;
  setTimeout(() => { rec.stderr.write('ERROR: Could not find any ADB device\n'); rec.exit(1); }, 5);
  const stopping = driver.stopRecording();
  await assert.rejects(starting, /exited during startup: ERROR: Could not find any ADB device/);
  await stopping;
  await driver.dispose();
});

test('a recorder that ended on its own with an error: stopRecording throws a DriverActionError (the file may be broken)', async () => {
  const { driver, host } = makeIos();
  await driver.start();
  const before = host.spawned.length;
  await driver.startRecording(join(testTempDir('apollo-rec-'), '.video.mp4.part'));
  host.spawned[before]!.exit(1);
  await assert.rejects(driver.stopRecording(), (e: Error) => e instanceof DriverActionError && /simctl recordVideo did not stop cleanly/.test(e.message));
  await driver.dispose();
});

test('CaptureProcess.stop: true on SIGINT, false when it took SIGKILL or the process had died with an error; concurrent stops share one', async () => {
  const host = new FakeHost();
  const clean = new CaptureProcess(host.spawn, 'scrcpy recording');
  await clean.start('scrcpy', ['--record', 'x.mp4'], { settleMs: 5 });
  const [a, b] = await Promise.all([clean.stop(20), clean.stop(20)]);
  assert.deepEqual([a, b], [true, true]);
  assert.deepEqual(host.spawned[0]!.signals, ['SIGINT'], 'one SIGINT for both calls');

  const hung = new CaptureProcess(host.spawn, 'scrcpy recording');
  await hung.start('scrcpy', ['--record', 'y.mp4'], { settleMs: 5 });
  ignoreSigint(host.spawned[1]!);
  const pending = hung.stop(20);
  assert.equal(await hung.stop(20), false, 'a second call gets the first one\'s answer');
  assert.equal(await pending, false);
  assert.deepEqual(host.spawned[1]!.signals, ['SIGINT', 'SIGKILL']);

  const died = new CaptureProcess(host.spawn, 'scrcpy recording');
  await died.start('scrcpy', ['--record', 'z.mp4'], { settleMs: 5 });
  host.spawned[2]!.exit(2);
  assert.equal(await died.stop(20), false);
});

test('CaptureProcess.stop: a recorder that exits on SIGINT is clean only with exit code 0', async () => {
  const host = new FakeHost();
  /** A recorder whose SIGINT ends it with `code` (null: the signal itself killed it, no handler ran). */
  const stopWith = async (code: number | null): Promise<boolean> => {
    const rec = new CaptureProcess(host.spawn, 'scrcpy recording');
    await rec.start('scrcpy', ['--record', 'x.mp4'], { settleMs: 5 });
    const child = host.spawned.at(-1)!;
    child.sigintExitCode = code;
    const clean = await rec.stop(20);
    assert.deepEqual(child.signals, ['SIGINT'], `exited on SIGINT (${String(code)}), no SIGKILL`);
    return clean;
  };
  assert.equal(await stopWith(0), true, 'it finalised its file and exited 0');
  assert.equal(await stopWith(1), false, 'an error while finalising');
  assert.equal(await stopWith(2), false);
  assert.equal(await stopWith(null), false, 'killed by the signal: its file was never finalised');

  // Through ScreenRecording: a DriverActionError, as for a recorder that needed SIGKILL.
  const rec = new ScreenRecording({ spawn: host.spawn, label: 'scrcpy recording', cleanup: new CleanupStack(), file: 'scrcpy', args: ['--record', 'y.mp4'], stopGraceMs: 20 });
  host.spawned.at(-1)!.sigintExitCode = 1;
  await rec.started;
  await assert.rejects(rec.stop(), (e: Error) => e instanceof DriverActionError && /did not stop cleanly/.test(e.message));
});

/** A recorder that takes `ms` to finalise its file after SIGINT, then exits 0. */
function slowToStop(child: FakeChild, ms: number): void {
  const kill = child.kill.bind(child);
  child.kill = (signal: NodeJS.Signals = 'SIGTERM'): boolean => {
    if (signal !== 'SIGINT') return kill(signal);
    child.signals.push(signal);
    setTimeout(() => child.exit(0), ms);
    return true;
  };
}

for (const platform of ['android', 'ios'] as const) {
  test(`${platform}: startRecording right after stopRecording waits for the last recorder to exit before it launches the next`, async () => {
    const { driver, host } = platform === 'android' ? makeAndroid() : makeIos();
    await driver.start();
    const dir = testTempDir('apollo-rec-');
    const before = host.spawned.length;
    await driver.startRecording(join(dir, 'a.mp4'));
    const first = host.spawned[before]!;
    slowToStop(first, 30);
    let spawnedWhenFirstExited: number | undefined;
    void first.exited.then(() => { spawnedWhenFirstExited = host.spawned.length; });
    // The runner stops one attempt's recording and starts the next one's without waiting.
    const stopping = driver.stopRecording();
    const starting = driver.startRecording(join(dir, 'b.mp4'));
    const third = driver.startRecording(join(dir, 'c.mp4')).then(() => 'started', (e: Error) => e.message);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(host.spawned.length, before + 1, 'no new recorder while the last one finalises its file');
    await stopping;
    await starting;
    assert.match(await third, /already running/, 'one recorder at a time: the other waiting start finds it running');
    assert.equal(spawnedWhenFirstExited, before + 1, 'the next recorder launched only once the last one had exited');
    assert.equal(host.spawned.length, before + 2);
    assert.ok(host.spawned[before + 1]!.args.includes(join(dir, 'b.mp4')));
    // A second stop with nothing to stop waits for one still in progress, then resolves.
    const second = host.spawned.at(-1)!;
    slowToStop(second, 20);
    const s1 = driver.stopRecording();
    let s2Done = false;
    const s2 = driver.stopRecording().then(() => { s2Done = true; });
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(s2Done, false, 'waits for the stop in progress');
    await Promise.all([s1, s2]);
    assert.ok(second.hasExited());
    await driver.dispose();
  });
}

test('ScreenRecording: a recorder that needs SIGKILL fails the stop with a DriverActionError; dispose stops one without throwing', async () => {
  const host = new FakeHost();
  const cleanup = new CleanupStack();
  const rec = new ScreenRecording({ spawn: host.spawn, label: 'scrcpy recording', cleanup, file: 'scrcpy', args: ['--record', 'x.mp4'], stopGraceMs: 20 });
  ignoreSigint(host.spawned[0]!);
  await rec.started;
  assert.equal(rec.active, true);
  await assert.rejects(rec.stop(), (e: Error) => e instanceof DriverActionError && /^stopRecording failed: scrcpy recording did not stop cleanly/.test(e.message));
  assert.deepEqual(host.spawned[0]!.signals, ['SIGINT', 'SIGKILL']);
  assert.equal(cleanup.size, 0);

  const other = new ScreenRecording({ spawn: host.spawn, label: 'scrcpy recording', cleanup, file: 'scrcpy', args: ['--record', 'y.mp4'], stopGraceMs: 20 });
  ignoreSigint(host.spawned[1]!);
  await other.started;
  assert.deepEqual(cleanup.names(), ['recording']);
  assert.deepEqual(await cleanup.runAll(), [], 'dispose: no error, the recorder killed');
  assert.ok(host.spawned[1]!.hasExited());
});

for (const platform of ['android', 'ios'] as const) {
  test(`${platform}: a start waiting for a stop to finish launches nothing when another stop or dispose came meanwhile`, async () => {
    const make = platform === 'android' ? makeAndroid : makeIos;
    // Another stop: the runner gave up waiting for the start and stops it.
    {
      const { driver, host } = make();
      await driver.start();
      const dir = testTempDir('apollo-rec-');
      const before = host.spawned.length;
      await driver.startRecording(join(dir, 'a.mp4'));
      slowToStop(host.spawned[before]!, 30);
      const stopping = driver.stopRecording();
      const starting = driver.startRecording(join(dir, 'b.mp4'));
      const again = driver.stopRecording();
      await assert.rejects(starting, (e: Error) => e instanceof DriverActionError && /stopRecording was called while this start waited/.test(e.message));
      await Promise.all([stopping, again]);
      assert.equal(host.spawned.length, before + 1, 'no recorder launched after the stop');
      // The slot is free: the next start launches a recorder.
      await driver.startRecording(join(dir, 'c.mp4'));
      assert.equal(host.spawned.length, before + 2);
      await driver.stopRecording();
      await driver.dispose();
    }
    // Dispose.
    {
      const { driver, host } = make();
      await driver.start();
      const dir = testTempDir('apollo-rec-');
      const before = host.spawned.length;
      await driver.startRecording(join(dir, 'a.mp4'));
      slowToStop(host.spawned[before]!, 30);
      const stopping = driver.stopRecording();
      const starting = driver.startRecording(join(dir, 'b.mp4'));
      const disposing = driver.dispose();
      await assert.rejects(starting, (e: Error) => e instanceof DriverNotReadyError && /disposed/.test(e.message));
      await stopping;
      await disposing;
      assert.equal(host.spawned.length, before + 1, 'no recorder launched after dispose');
      assert.ok(host.spawned.every((c) => c.hasExited()), 'nothing left running');
    }
  });

  test(`${platform}: a recorder a signal's cleanup stopped first: stopRecording reports when SIGINT was sent, and no recorder starts after the signal`, async () => {
    const { driver, host, sig } = platform === 'android' ? makeAndroid() : makeIos();
    await driver.start();
    const dir = testTempDir('apollo-rec-');
    const before = host.spawned.length;
    await driver.startRecording(join(dir, '.video.mp4.part'));
    const rec = host.spawned[before]!;
    const signalFrom = Date.now();
    await sig.signals.handle('SIGINT'); // one Ctrl-C: the driver's cleanup stops the recorder
    const signalTo = Date.now();
    assert.deepEqual(rec.signals, ['SIGINT']);
    await new Promise((r) => setTimeout(r, 30)); // the runner stops the recording later
    const calledAt = Date.now();
    const { stopSentAt } = await driver.stopRecording();
    assert.ok(stopSentAt !== undefined && stopSentAt >= signalFrom && stopSentAt <= signalTo && stopSentAt < calledAt, `${String(stopSentAt)} not in [${signalFrom}, ${signalTo}]`);
    assert.deepEqual(rec.signals, ['SIGINT'], 'one SIGINT');
    await assert.rejects(driver.startRecording(join(dir, 'b.mp4')), DriverNotReadyError);
    assert.equal(host.spawned.length, before + 1, 'no recorder launched after the signal');
    await driver.dispose();
  });
}

test('ScreenRecording.stop reports when SIGINT was first sent: by itself, or earlier by dispose', async () => {
  const host = new FakeHost();
  const cleanup = new CleanupStack();
  const rec = new ScreenRecording({ spawn: host.spawn, label: 'scrcpy recording', cleanup, file: 'scrcpy', args: ['--record', 'x.mp4'], stopGraceMs: 20 });
  await rec.started;
  const from = Date.now();
  const { stopSentAt } = await rec.stop();
  assert.ok(stopSentAt !== undefined && stopSentAt >= from && stopSentAt <= Date.now());

  const disposed = new ScreenRecording({ spawn: host.spawn, label: 'scrcpy recording', cleanup, file: 'scrcpy', args: ['--record', 'y.mp4'], stopGraceMs: 20 });
  await disposed.started;
  const disposeFrom = Date.now();
  assert.deepEqual(await cleanup.runAll(), []);
  const disposeTo = Date.now();
  await new Promise((r) => setTimeout(r, 30));
  const later = await disposed.stop();
  assert.ok(later.stopSentAt !== undefined && later.stopSentAt >= disposeFrom && later.stopSentAt <= disposeTo);
  assert.deepEqual(host.spawned[1]!.signals, ['SIGINT']);
});

// ---- simctl recordVideo: signalled only once it records, and given time to finalise (appolo-mb4) ----

/** Lets pending promise and stream callbacks run; `setImmediate` is not one of the mocked timers. */
const settle = (): Promise<void> => new Promise((r) => setImmediate(r));

test('iOS: a recorder that has not said it records is not signalled, and one slow to finalise is waited for', async (t) => {
  const { driver, host } = makeIos();
  await driver.start();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  host.recorderOutput = null;
  const starting = driver.startRecording(join(testTempDir('apollo-rec-'), 'v.mp4'));
  const rec = host.spawned.at(-1)!;
  slowToStop(rec, 12_000);
  t.mock.timers.tick(8_000);
  await starting;
  const stopping = driver.stopRecording();
  await settle();
  t.mock.timers.tick(10_000);
  await settle();
  assert.deepEqual(rec.signals, [], 'signalled now, simctl would die by the signal and write nothing');
  rec.stderr.write('Recording started\n');
  await settle();
  await settle();
  assert.deepEqual(rec.signals, ['SIGINT']);
  t.mock.timers.tick(6_000);
  await settle();
  t.mock.timers.tick(6_000);
  await stopping;
  assert.deepEqual(rec.signals, ['SIGINT'], 'twelve seconds to write the file is not a hang');
  t.mock.timers.reset();
  await driver.dispose();
});

test('iOS: dispose ends a recorder that does not stop, within the time a signal leaves', async (t) => {
  const { driver, host } = makeIos();
  await driver.start();
  await driver.startRecording(join(testTempDir('apollo-rec-'), 'v.mp4'));
  const rec = host.spawned.at(-1)!;
  ignoreSigint(rec);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stopping = driver.stopRecording().then(() => 'clean', (e: Error) => e.message);
  await settle();
  const disposing = driver.dispose();
  await settle();
  t.mock.timers.tick(7_000);
  await settle();
  assert.deepEqual(rec.signals, ['SIGINT'], 'not yet');
  t.mock.timers.tick(1_000);
  await settle();
  assert.deepEqual(rec.signals, ['SIGINT', 'SIGKILL']);
  assert.match(await stopping, /did not stop cleanly \(it was killed, as cleanup could not wait longer/);
  t.mock.timers.reset();
  await disposing;
});

test('a recorder that never says it records is signalled after the wait, and the error says it never did', async () => {
  const host = new FakeHost();
  host.recorderOutput = null;
  const rec = new ScreenRecording({ spawn: host.spawn, label: 'simctl recordVideo', cleanup: new CleanupStack(), file: 'xcrun', args: ['simctl', 'io', 'x', 'recordVideo'], readyText: 'Recording started', readyTimeoutMs: 20, readyAtStopMs: 20 });
  await rec.started;
  host.spawned[0]!.sigintExitCode = null;
  await assert.rejects(rec.stop(), /the stop signal ended it before it could finish, and it never said "Recording started"/);
  assert.deepEqual(host.spawned[0]!.signals, ['SIGINT']);
});

test('a recorder that dies while a stop waits for it to record is not waited for further', async () => {
  const host = new FakeHost();
  host.recorderOutput = null;
  const rec = new ScreenRecording({ spawn: host.spawn, label: 'simctl recordVideo', cleanup: new CleanupStack(), file: 'xcrun', args: ['simctl', 'io', 'x', 'recordVideo'], readyText: 'Recording started', readyTimeoutMs: 20, readyAtStopMs: 60_000 });
  await rec.started;
  const stopping = rec.stop();
  setTimeout(() => host.spawned[0]!.exit(16), 20);
  await assert.rejects(stopping, /ended with code 16/);
  assert.deepEqual(host.spawned[0]!.signals, []);
});
