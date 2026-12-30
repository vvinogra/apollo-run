import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { awaitDriverReady } from '../core/readiness.js';
import { DriverNotReadyError } from '../types.js';
import { IOS_DRIVER_RUNNER_BUNDLE_ID, IOS_SIMULATOR_RUNNER_BUNDLE_ID } from '../ios/IosSimulatorDriver.js';
import { ANDROID_HIERARCHY, FakeClock, FakeRpc, type FakeChild } from '../testing/fakes.js';
import { artifactsDir, makeAndroid, makeIos } from './helpers.js';

test('ready only after a real hierarchy read, not after a ping or screenshot', async () => {
  const rpc = new FakeRpc(ANDROID_HIERARCHY);
  rpc.connect('127.0.0.1', 1);
  let n = 0;
  rpc.on('getHierarchy', () => (++n < 3
    ? { success: true, hierarchy: '[]', screenWidth: 1, screenHeight: 1 } // server up, UiAutomation not attached
    : { success: true, hierarchy: ANDROID_HIERARCHY, screenWidth: 1, screenHeight: 1 }));
  await awaitDriverReady(rpc, { platform: 'android', timeoutMs: 1_000, pollMs: 1 });
  assert.equal(n, 3);
  assert.ok(!rpc.methods().includes('getDeviceScale') && !rpc.methods().includes('getScreenshot'));
});

test('readiness fails within the timeout with a named cause', async () => {
  const rpc = new FakeRpc(ANDROID_HIERARCHY);
  rpc.connect('127.0.0.1', 1);
  rpc.on('getHierarchy', () => ({ success: false, message: 'UiAutomation not connected', screenWidth: 0, screenHeight: 0 }));
  const started = Date.now();
  await assert.rejects(awaitDriverReady(rpc, { platform: 'android', timeoutMs: 150, pollMs: 10 }), (e: unknown) => {
    assert.ok(e instanceof DriverNotReadyError);
    assert.equal(e.reason, 'hierarchy_unavailable');
    assert.match(e.message, /UiAutomation not connected/);
    return true;
  });
  assert.ok(Date.now() - started < 1_000);

  const down = new FakeRpc(ANDROID_HIERARCHY); // never connected -> UNAVAILABLE
  await assert.rejects(awaitDriverReady(down, { platform: 'android', timeoutMs: 50, pollMs: 5 }), { reason: 'grpc_unreachable' });
  await assert.rejects(awaitDriverReady(down, { platform: 'android', timeoutMs: 1_000, processExited: () => 'instrumentation crashed' }), { reason: 'process_exited' });
});

test('default readiness timeout is 60 s; APOLLO_READINESS_TIMEOUT_MS overrides it when valid', async () => {
  const { DEFAULT_READINESS_TIMEOUT_MS, readinessTimeoutFromEnv } = await import('../core/readiness.js');
  assert.equal(DEFAULT_READINESS_TIMEOUT_MS, 60_000);
  assert.equal(readinessTimeoutFromEnv({}), 60_000);
  assert.equal(readinessTimeoutFromEnv({ APOLLO_READINESS_TIMEOUT_MS: '120000' }), 120_000);
  for (const bad of ['', '0', '-5', '1.5', 'abc', '1e9']) assert.equal(readinessTimeoutFromEnv({ APOLLO_READINESS_TIMEOUT_MS: bad }), 60_000, bad);
  // A real iOS device has its own default.
  assert.equal(readinessTimeoutFromEnv({}, 120_000), 120_000);
  assert.equal(readinessTimeoutFromEnv({ APOLLO_READINESS_TIMEOUT_MS: 'abc' }, 120_000), 120_000);
});

test('each readiness poll waits at most 15 s, and never past the budget', async () => {
  const { awaitDriverReady, READINESS_CALL_CAP_MS } = await import('../core/readiness.js');
  let t = 0;
  const timeouts: number[] = [];
  const rpc = {
    call: async (_m: string, _r: unknown, opts: { timeoutMs?: number }) => {
      timeouts.push(opts.timeoutMs ?? -1);
      t += opts.timeoutMs ?? 0; // every read hangs until its deadline
      throw Object.assign(new Error('DEADLINE_EXCEEDED'), { code: 4 });
    },
  } as unknown as Parameters<typeof awaitDriverReady>[0];
  await assert.rejects(awaitDriverReady(rpc, { platform: 'android', timeoutMs: 40_000, pollMs: 500, now: () => t, sleep: async (ms) => { t += ms; } }), /grpc_unreachable/);
  assert.equal(timeouts[0], READINESS_CALL_CAP_MS);
  assert.equal(READINESS_CALL_CAP_MS, 15_000);
  assert.ok(timeouts.every((ms) => ms <= 15_000));
  assert.ok(t <= 40_000 + 500, `stayed within the budget (${t} ms)`);
});

// The restart tests run the readiness budget on virtual time. On the wall clock
// the first attempt uses up two thirds of the budget, and a stall of a few
// tens of ms on a loaded machine left no time for the restart.
test('stale UiAutomation on the second run: readiness fails, driver restarts the instrumentation once', async () => {
  const clock = new FakeClock();
  const { driver, rpc, host } = makeAndroid({ readinessTimeoutMs: 100, clock });
  rpc.on('getHierarchy', () => (host.spawned.length < 2
    ? { success: false, message: 'UiAutomation bound with id=-1', screenWidth: 0, screenHeight: 0 }
    : { success: true, hierarchy: ANDROID_HIERARCHY, screenWidth: 1, screenHeight: 1 }));
  const started = clock.now();
  await driver.start();
  assert.ok(clock.now() - started <= 100, 'restarted and ready within the shared readiness deadline');
  const instr = host.spawned.filter((c) => c.args.includes('instrument'));
  assert.equal(instr.length, 2, 'instrumentation restarted once');
  assert.ok(instr[0]!.hasExited(), 'first instrumentation was killed');
  const cmds = host.adbCommands();
  assert.ok(cmds.filter((c) => c === 'shell pm clear app.apollo.android.test').length >= 2, 'test package cleared before the restart');
  // The instrumentation runs in the target package's process, so that is the one to wait for.
  assert.ok(cmds.includes('shell pidof app.apollo.android'), 'waited for the old process instead of sleeping');
  assert.ok(!cmds.includes('shell pidof app.apollo.android.test'), 'not the test package, which never has its own process');
  await driver.dispose();
});

test('device port already bound: the instrumentation exits on bind and the driver moves to another port', async () => {
  const { driver, rpc, host } = makeAndroid({ readinessTimeoutMs: 5_000 });
  rpc.on('getHierarchy', () => {
    const instr = host.spawned.filter((c) => c.args.includes('instrument'));
    if (instr.length < 2) {
      const first = instr[0]!;
      if (!first.hasExited()) {
        // As `am instrument -r` prints it: the bind error, then JUnit's stack and failure tail, so
        // the error is far above the last few lines.
        first.stdout.write([
          'INSTRUMENTATION_STATUS: stack=java.io.IOException: Failed to bind to address 0.0.0.0/0.0.0.0:47100',
          'Caused by: java.net.BindException: bind failed: EADDRINUSE (Address already in use)',
          '\tat libcore.io.IoBridge.bind(IoBridge.java:178)',
          ...Array.from({ length: 40 }, (_, i) => `\tat io.grpc.netty.NettyServer.start(NettyServer.java:${200 + i})`),
          'INSTRUMENTATION_STATUS_CODE: -2',
          'INSTRUMENTATION_RESULT: stream=',
          'FAILURES!!!',
          'Tests run: 1,  Failures: 1',
          'INSTRUMENTATION_CODE: -1',
        ].join('\n') + '\n');
        setTimeout(() => first.exit(1), 5);
      }
      return { success: false, message: 'not ready', screenWidth: 0, screenHeight: 0 };
    }
    return { success: true, hierarchy: ANDROID_HIERARCHY, screenWidth: 1, screenHeight: 1 };
  });
  await driver.start();
  const instr = host.spawned.filter((c) => c.args.includes('instrument'));
  assert.equal(instr.length, 2, 'started again once');
  const portOf = (c: (typeof instr)[number]) => c.args[c.args.indexOf('port') + 1];
  assert.notEqual(portOf(instr[0]!), portOf(instr[1]!), 'on another port');
  assert.deepEqual([...host.forwards], [`emulator-5554 tcp:${portOf(instr[1]!)} tcp:${portOf(instr[1]!)}`], 'only the new port is forwarded');
  await driver.dispose();
  assert.equal(host.forwards.size, 0);
});

test('readiness failure after the restart rejects with the cause and leaves nothing behind', async () => {
  const clock = new FakeClock();
  const { driver, rpc, host, ports } = makeAndroid({ readinessTimeoutMs: 50, clock });
  rpc.on('getHierarchy', () => ({ success: false, message: 'still stale', screenWidth: 0, screenHeight: 0 }));
  const started = clock.now();
  await assert.rejects(driver.start(), { name: 'DriverNotReadyError', reason: 'hierarchy_unavailable' });
  assert.ok(clock.now() - started <= 50, 'both attempts within the one 50 ms budget');
  assert.equal(host.spawned.filter((c) => c.args.includes('instrument')).length, 2);
  assert.equal(host.forwards.size, 0, 'no adb forward left');
  assert.equal(ports.get('emulator-5554'), undefined, 'port released');
  assert.ok(host.spawned.every((c) => c.hasExited()), 'no driver process left');
});

test('iOS runner that exits during startup is reported as process_exited', async () => {
  const { driver, rpc, host } = makeIos({ readinessTimeoutMs: 500 });
  rpc.on('getHierarchy', () => {
    host.spawned.at(-1)?.exit(1);
    throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
  });
  await assert.rejects(driver.start(), { reason: 'process_exited' });
});

test('iOS runner that XCTest cannot put in the background says how to get the simulator out of it', async () => {
  const { driver, rpc, host } = makeIos({ readinessTimeoutMs: 500 });
  rpc.on('getHierarchy', () => {
    const runner = host.spawned.at(-1)!;
    if (!runner.hasExited()) {
      runner.stderr.write('Failed to initialize for UI testing: Error Domain=com.apple.dt.xctest.ui-testing.error Code=10300 "Failed to background test runner within 30.0s."\n');
      setImmediate(() => runner.exit(0));
    }
    throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
  });
  await assert.rejects(driver.start(), { reason: 'process_exited', message: /Hint: .*xcrun simctl shutdown AAAA-BBBB, then boot.*if that does not help, erase it \(xcrun simctl erase AAAA-BBBB, which deletes its apps and data\)/ });
});

test('the default budget still hears XCTest give up on a runner it cannot put in the background', async () => {
  // As on an iPad simulator: the runner prints at once, XCTest gives up 30.6 s later and it exits.
  const clock = new FakeClock();
  const { driver, rpc, host } = makeIos({ clock, readinessTimeoutMs: 60_000, readinessPollMs: 500 });
  const since = new Map<object, { at: number; said: boolean }>();
  rpc.on('getHierarchy', () => {
    const runner = host.spawned.at(-1)!;
    let seen = since.get(runner);
    if (!seen) {
      since.set(runner, seen = { at: clock.now(), said: false });
      runner.stderr.write('t =      nans Interface orientation changed to Portrait\n');
    }
    if (!seen.said && clock.now() - seen.at >= 30_600) {
      seen.said = true;
      runner.stderr.write('Failed to initialize for UI testing: Error Domain=com.apple.dt.xctest.ui-testing.error Code=10300 "Failed to background test runner within 30.0s."\n');
    }
    if (clock.now() - seen.at >= 31_400) runner.exit(0);
    throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
  });
  const began = clock.now();
  // The restart is cut off before XCTest gives up on it too: what the first one heard is kept.
  await assert.rejects(driver.start(), { reason: 'grpc_unreachable', message: /Hint: .*xcrun simctl shutdown AAAA-BBBB.*xcrun simctl erase AAAA-BBBB/ });
  assert.equal(since.size, 2, 'the runner is still restarted once');
  assert.ok(clock.now() - began <= 61_000, `took ${clock.now() - began} ms`);
});

test('the simulator runner is started by an id of its own, and an older build by the one it carries', async () => {
  // An iPad simulator that ran a runner without a launch screen keeps failing to start that id.
  assert.notEqual(IOS_SIMULATOR_RUNNER_BUNDLE_ID, IOS_DRIVER_RUNNER_BUNDLE_ID);
  const older = artifactsDir();
  writeFileSync(join(older.runnerApp, 'Info.plist'),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${IOS_DRIVER_RUNNER_BUNDLE_ID}</string></dict></plist>`);
  for (const [artifacts, id] of [[undefined, IOS_SIMULATOR_RUNNER_BUNDLE_ID], [{ runnerApp: older.runnerApp }, IOS_DRIVER_RUNNER_BUNDLE_ID]] as const) {
    const { driver, host } = makeIos(artifacts ? { artifacts } : {});
    await driver.start();
    await driver.dispose();
    // The launch is spawned, the rest are one-shot calls.
    const commands = [...host.simctlCommands(), ...host.spawned.map((c) => c.args.join(' '))].filter((c) => c.includes('.xctrunner'));
    assert.ok(commands.some((c) => c.startsWith('simctl launch ') && c.endsWith(` ${id}`)), commands.join('; '));
    assert.ok(commands.includes(`simctl terminate AAAA-BBBB ${id}`), commands.join('; '));
    // One an older version left running is stopped too; nothing else is done under its id.
    const others = commands.filter((c) => !c.endsWith(` ${id}`));
    assert.deepEqual(others, id === IOS_DRIVER_RUNNER_BUNDLE_ID ? [] : [`simctl terminate AAAA-BBBB ${IOS_DRIVER_RUNNER_BUNDLE_ID}`]);
  }
});

test('a started driver records how long it took to answer, and on which launch', async () => {
  for (const make of [makeAndroid, makeIos]) {
    const quick = make({ clock: new FakeClock() });
    await quick.driver.start();
    assert.equal(quick.driver.readiness?.attempts, 1);
    await quick.driver.dispose();

    // The first launch never answers; the second does.
    const clock = new FakeClock();
    const slow = make({ clock, readinessTimeoutMs: 1_000 });
    const began = clock.now();
    slow.rpc.on('getHierarchy', () => {
      if (clock.now() - began < 600) throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
      return { success: true, hierarchy: slow.rpc.hierarchy, screenWidth: 1, screenHeight: 1 };
    });
    await slow.driver.start();
    assert.equal(slow.driver.readiness?.attempts, 2);
    assert.ok(slow.driver.readiness!.ms >= 600 && slow.driver.readiness!.ms <= 1_000, `took ${slow.driver.readiness!.ms} ms, both launches counted`);
    await slow.driver.dispose();
  }
});

/**
 * An iOS simulator as on a slow host just after boot: `simctl launch` brings the runner up (it
 * prints its first line) `launchMs` after it is asked, and the runner answers `answerMs` later.
 */
function slowIos(opts: { launchMs: number; answerMs: number; launchTimeoutMs?: number; hangMs?: number }) {
  const clock = new FakeClock();
  const made = makeIos({ clock, readinessTimeoutMs: 60_000, readinessPollMs: 1_000, ...(opts.launchTimeoutMs ? { launchTimeoutMs: opts.launchTimeoutMs } : {}) });
  made.host.launchOutput = null;
  const askedAt = new Map<FakeChild, number>();
  const printed = new Set<FakeChild>();
  made.rpc.on('getHierarchy', async () => {
    const runner = made.host.spawned.at(-1)!;
    if (!askedAt.has(runner)) askedAt.set(runner, clock.now());
    const age = clock.now() - askedAt.get(runner)!;
    if (age >= opts.launchMs && !printed.has(runner)) {
      printed.add(runner);
      runner.stderr.write("Test Suite 'All tests' started\n");
      // The call in flight as the runner comes up may hang.
      if (opts.hangMs) await clock.sleep(opts.hangMs);
    }
    if (age < opts.launchMs + opts.answerMs) throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
    return { success: true, hierarchy: made.rpc.hierarchy, screenWidth: 390, screenHeight: 844 };
  });
  return { ...made, clock, runners: () => made.host.spawned.filter((c) => c.args.includes('--console')).length };
}

test('iOS: the time simctl takes to launch the runner does not count against the readiness budget', async () => {
  const sim = slowIos({ launchMs: 100_000, answerMs: 5_000 });
  await sim.driver.start();
  assert.equal(sim.runners(), 1, 'the launch under way is waited for, not stopped and started again');
  const { ms, launchMs, attempts } = sim.driver.readiness!;
  assert.equal(attempts, 1);
  assert.ok(launchMs! >= 100_000 && launchMs! <= 102_000, `launch took ${launchMs} ms`);
  assert.ok(ms >= 105_000 && ms <= 107_000, `ready after ${ms} ms`);
  await sim.driver.dispose();
});

test('iOS: a launched runner that never answers is restarted once and fails within the budget', async () => {
  const sim = slowIos({ launchMs: 100_000, answerMs: Number.POSITIVE_INFINITY });
  const began = sim.clock.now();
  await assert.rejects(sim.driver.start(), { reason: 'grpc_unreachable', message: /within 25s of the driver starting/ });
  assert.equal(sim.runners(), 2);
  const answering = sim.clock.now() - began - 2 * 100_000;
  assert.ok(answering <= 62_000, `the launched runners had ${answering} ms of a 60000 ms budget`);
});

test('iOS: a launch that never finishes fails on its own limit, without a second launch', async () => {
  const sim = slowIos({ launchMs: Number.POSITIVE_INFINITY, answerMs: 0, launchTimeoutMs: 200_000 });
  await assert.rejects(sim.driver.start(), { reason: 'timeout', message: /did not start within 200s/ });
  assert.equal(sim.runners(), 1);
});

test('iOS: a runner that answers without printing anything is ready', async () => {
  const sim = slowIos({ launchMs: Number.POSITIVE_INFINITY, answerMs: 0 });
  sim.rpc.on('getHierarchy', () => ({ success: true, hierarchy: sim.rpc.hierarchy, screenWidth: 390, screenHeight: 844 }));
  await sim.driver.start();
  assert.equal(sim.driver.readiness?.launchMs, undefined);
  await sim.driver.dispose();
});

test('iOS: the budget counts from when the runner printed, even if a call is hanging then', async () => {
  const sim = slowIos({ launchMs: 100_000, answerMs: Number.POSITIVE_INFINITY, hangMs: 14_000 });
  const began = sim.clock.now();
  await assert.rejects(sim.driver.start(), { reason: 'grpc_unreachable' });
  const running = sim.clock.now() - began - 2 * 100_000;
  assert.ok(running <= 62_000, `the launched runners had ${running} ms of a 60000 ms budget`);
});

test('iOS: a runner that replies without printing anything counts as running', async () => {
  const sim = slowIos({ launchMs: Number.POSITIVE_INFINITY, answerMs: 0 });
  sim.rpc.on('getHierarchy', () => ({ success: false, message: 'no window yet', hierarchy: '', screenWidth: 390, screenHeight: 844 }));
  const began = sim.clock.now();
  await assert.rejects(sim.driver.start(), { reason: 'hierarchy_unavailable', message: /no window yet/ });
  assert.equal(sim.runners(), 2, 'restarted once, as any runner that is up and never ready');
  assert.ok(sim.clock.now() - began <= 62_000, `took ${sim.clock.now() - began} ms`);
});

test('a driver that is not ready in time names APOLLO_READINESS_TIMEOUT_MS and the value to set it above', async () => {
  for (const make of [makeAndroid, makeIos]) {
    const made = make({ clock: new FakeClock(), readinessTimeoutMs: 1_000 });
    made.rpc.on('getHierarchy', () => ({ success: false, message: 'no window yet', hierarchy: '', screenWidth: 390, screenHeight: 844 }));
    // The last attempt had less than the whole budget: the hint still names the whole of it.
    await assert.rejects(made.driver.start(), { message: /\(set APOLLO_READINESS_TIMEOUT_MS above 1000 to wait longer\): no window yet/ });
  }
  const sim = slowIos({ launchMs: Number.POSITIVE_INFINITY, answerMs: 0, launchTimeoutMs: 200_000 });
  await assert.rejects(sim.driver.start(), { message: /did not start within 200s \(set APOLLO_READINESS_TIMEOUT_MS above 200000 to wait longer\)/ });
});

const BLOCKED = 'Failed to initialize for UI testing: Error Code=10300 "Failed to background test runner within 30.0s."';

/** A simulator with a permission dialog open: runners give up after 30.5 s until SpringBoard is restarted. */
function iosWithDialog(opts: { stopFails?: boolean; deniedService?: string; refusals?: number } = {}) {
  const { deniedService = 'kTCCServiceCamera' } = opts;
  const sim = slowIos({ launchMs: 1_000, answerMs: 5_000 });
  const answering = sim.rpc;
  let open = true;
  let refusals = opts.refusals ?? 0;
  let listed = 0;
  const seen = new Map<FakeChild, number>();
  const old = 'kTCCServicePhotos|com.example.other|0';
  sim.host.hooks.push(({ file, args }) => {
    const words = args.join(' ');
    if (words.endsWith('launchctl stop com.apple.SpringBoard')) {
      if (opts.stopFails) return { code: 1, stdout: '', stderr: 'no such service' };
      open = false;
    }
    // The old SpringBoard is still listed once after the stop.
    if (words.endsWith('launchctl list')) return { code: 0, stdout: `PID\tStatus\tLabel\n${open || listed++ === 0 ? 100 : 200}\t0\tcom.apple.SpringBoard\n`, stderr: '' };
    if (words.includes('getenv')) return { code: 0, stdout: '/sim/data\n', stderr: '' };
    if (file === 'sqlite3') return { code: 0, stdout: `${old}\n${open ? '' : `${deniedService}|com.example.app|0\n`}`, stderr: '' };
    return undefined;
  });
  answering.on('getHierarchy', () => {
    const runner = sim.host.spawned.at(-1)!;
    if (!seen.has(runner)) { seen.set(runner, sim.clock.now()); runner.stderr.write('Interface orientation changed to Portrait\n'); }
    const age = sim.clock.now() - seen.get(runner)!;
    if (open && age >= 30_500 && !runner.hasExited()) { runner.stderr.write(`${BLOCKED}\n`); setImmediate(() => runner.exit(0)); }
    if (!open && refusals > 0) {
      refusals--;
      runner.stderr.write('The system shell (SpringBoard:100) probably crashed.\n');
      setImmediate(() => runner.exit(64));
      throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
    }
    if (open || age < 5_000) throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
    return { success: true, hierarchy: sim.rpc.hierarchy, screenWidth: 390, screenHeight: 844 };
  });
  return sim;
}

/** Runs `body` and returns the process warnings it caused. */
async function warningsOf(body: () => Promise<void>): Promise<string[]> {
  const got: string[] = [];
  const listen = (w: Error): void => { got.push(w.message); };
  process.on('warning', listen);
  try { await body(); await new Promise((r) => setImmediate(r)); } finally { process.off('warning', listen); }
  return got;
}

test('iOS: a system dialog left open is closed, and the permission it asked for can be asked again', async () => {
  const sim = iosWithDialog();
  const warnings = await warningsOf(async () => { await sim.driver.start(); });
  assert.equal(sim.driver.readiness?.attempts, 2);
  const cmds = sim.host.simctlCommands();
  assert.ok(cmds.includes('simctl spawn AAAA-BBBB launchctl stop com.apple.SpringBoard'));
  assert.ok(cmds.includes('simctl spawn AAAA-BBBB launchctl stop com.apple.locationd'));
  // Only the answer the restart made up: the user's own "Don't Allow" for another app stays.
  assert.deepEqual(cmds.filter((c) => c.includes(' privacy ')), ['simctl privacy AAAA-BBBB reset camera com.example.app']);
  assert.deepEqual(warnings, []);
  await sim.driver.dispose();
});

test('iOS: the runner is launched once the new SpringBoard is up, and once more if the old one refused it', async () => {
  const sim = iosWithDialog({ refusals: 1 });
  await sim.driver.start();
  assert.equal(sim.driver.readiness?.attempts, 3);
  const cmds = sim.host.simctlCommands();
  const lists = cmds.slice(cmds.findIndex((c) => c.endsWith('stop com.apple.SpringBoard'))).filter((c) => c.endsWith('launchctl list'));
  assert.equal(lists.length, 2, 'waited until another pid was listed');
  assert.ok(cmds.includes('simctl privacy AAAA-BBBB reset camera com.example.app'));
  await sim.driver.dispose();

  const stuck = iosWithDialog({ refusals: 9 });
  await assert.rejects(stuck.driver.start(), { reason: 'process_exited', message: /probably crashed/ });
  assert.equal(stuck.runners(), 3);
});

test('iOS: a start cancelled while SpringBoard restarts still resets the permission', async () => {
  const sim = iosWithDialog();
  const cancel = new AbortController();
  sim.host.hooks.unshift(({ args }) => {
    if (args.includes('com.apple.locationd')) cancel.abort(new Error('cancelled'));
    return undefined;
  });
  await assert.rejects(sim.driver.start(cancel.signal));
  assert.equal(sim.runners(), 1);
  assert.ok(sim.host.simctlCommands().includes('simctl privacy AAAA-BBBB reset camera com.example.app'));
});

test('iOS: a permission that simctl cannot put back is a warning, not a failed start', async () => {
  const sim = iosWithDialog({ deniedService: 'kTCCServiceUserTracking' });
  const warnings = await warningsOf(async () => { await sim.driver.start(); });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /UserTracking as denied for com\.example\.app/);
  await sim.driver.dispose();
});

test('iOS: a dialog that cannot be closed is named in the error', async () => {
  const sim = iosWithDialog({ stopFails: true });
  sim.rpc.on('getHierarchy', () => {
    const runner = sim.host.spawned.at(-1)!;
    if (!runner.hasExited()) { runner.stderr.write(`${BLOCKED}\n`); setImmediate(() => runner.exit(0)); }
    throw Object.assign(new Error('UNAVAILABLE'), { code: 14 });
  });
  await assert.rejects(sim.driver.start(), { reason: 'process_exited', message: /a system dialog left open can cause this/ });
});

test('iOS: a runner that fails for another reason does not restart SpringBoard', async () => {
  const sim = slowIos({ launchMs: 1_000, answerMs: Number.POSITIVE_INFINITY });
  await assert.rejects(sim.driver.start());
  assert.ok(!sim.host.simctlCommands().some((c) => c.includes('SpringBoard')));
});
