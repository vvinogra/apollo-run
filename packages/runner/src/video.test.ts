// Screen recording per attempt (`recordVideo`): started before the first step and stopped after
// teardown on pass, fail, timeout and cancel; a device that cannot record, a recorder that fails or
// hangs, or no dir is a `recording` warning and never changes the result; a multi-device test gets
// one video per role; runSuite gives each attempt its own dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import { access, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DeviceInfo, Driver, DriverAction, Observation, RecordingStop, StableObservation, UiNode } from '@apollo-run/devices';
import { DriverActionError } from '@apollo-run/devices';
import { CostMeter, LlmClient } from '@apollo-run/providers';
import { fakeFactory, type FakeStep } from '@apollo-run/providers/testing';
import { FakeApp, PLANNER_MODEL, SHOP_APP, fakeLlm, reply as agentReply } from '@apollo-run/agent/testing';
import type { CompiledTest, ResolvedStep } from '@apollo-run/spec';
import { RunBudget, type Clock } from './budget.js';
import { runTest, type ArtifactSink, type RunTestInput, type TestEvent, type TestResult } from './run-test.js';
import { runSuite, type DriverLease } from './run-suite.js';
import { SECRET_TEST_NOT_RECORDED, SINK_KEEPS_NO_VIDEO, VIDEO_FILE, usesSecrets, videoFileName, videoPartFileName } from './video.js';
import { driveClock, until } from './testing/drive-clock.js';

const PLANNER = 'anthropic/fake-planner';
const GROUNDER = 'google/fake-grounder';

class FakeClock implements Clock {
  t = 1_000_000;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();
  now(): number { return this.t; }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { at: this.t + ms, fn });
    return id;
  }
  clearTimeout(handle: unknown): void { this.timers.delete(handle as number); }
  advance(ms: number): void {
    this.t += ms;
    for (const [id, tm] of [...this.timers].sort((a, b) => a[1].at - b[1].at)) {
      if (tm.at > this.t) break;
      this.timers.delete(id);
      tm.fn();
    }
  }
}

const shot = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n]);
const button: UiNode = { index: 1, role: 'android.widget.Button', text: 'Next', bounds: { x: 100, y: 200, width: 400, height: 100 }, enabled: true, children: [] };

type RecordMode = 'ok' | 'unsupported' | 'fail-stop' | 'hang-start' | 'slow-start' | 'hang-stop';

/**
 * A driver that logs its recording calls into `log` (shared with the sink, so their order shows).
 * Its recorder behaves like the real drivers': the file is created at the path as the start is
 * asked for, a stop while the start is pending waits for it and then stops (a start that never
 * settles is never stopped), and a stop that is not clean throws a DriverActionError.
 */
class FakeDriver implements Driver {
  readonly device: DeviceInfo;
  readonly performed: DriverAction[] = [];
  hang = false;
  record: RecordMode = 'ok';
  /** Set: stopRecording says its recorder was told to stop this long before the call (negative: after it), as a driver whose recorder a signal's cleanup stopped first does. */
  stopSentAgoMs: number | undefined;
  private i = 0;
  private starting: Promise<void> | undefined;
  private file: string | undefined;
  constructor(readonly log: string[], id = 'emulator-5554', private readonly clock?: Clock) {
    this.device = { id, platform: 'android', kind: 'emulator', name: id, osVersion: '14' };
  }
  async observe(): Promise<Observation> {
    if (this.hang) return new Promise<never>(() => {});
    return { screenshot: shot(this.i), hierarchy: [button], foregroundApp: 'com.example.app', takenAt: 0, screen: { width: 1080, height: 2400 } };
  }
  async waitForStable(): Promise<StableObservation> {
    return { ...(await this.observe()), stable: true, waitedMs: 0, polls: 1 };
  }
  async perform(action: DriverAction): Promise<void> {
    if (this.hang) return new Promise<never>(() => {});
    this.performed.push(action);
    this.i++;
  }
  async startRecording(p: string): Promise<void> {
    this.log.push(`start ${this.device.id} ${p}`);
    if (this.record === 'unsupported') throw new DriverActionError('startRecording', 'not supported on real iOS devices: there is no supported screen capture path');
    this.file = p;
    // Synchronously, so a test never races the runner's own clean-up of the file.
    writeFileSync(p, 'mp4-start');
    this.starting = (async () => {
      if (this.record === 'hang-start') await new Promise<never>(() => {});
      // Past the runner's 100 ms bound, but within its stop's own 100 ms whenever the stop comes.
      if (this.record === 'slow-start') await new Promise<void>((r) => this.clock!.setTimeout(r, 150));
    })();
    await this.starting;
  }
  async stopRecording(): Promise<RecordingStop | void> {
    const calledAt = Date.now();
    const starting = this.starting;
    if (!starting) return;
    this.starting = undefined;
    await starting;
    this.log.push(`stop ${this.device.id}`);
    if (this.record === 'fail-stop') throw new DriverActionError('stopRecording', 'scrcpy recording: writing output failed: ENOSPC');
    if (this.record === 'hang-stop') return new Promise<never>(() => {});
    appendFileSync(this.file!, '-finalised');
    if (this.stopSentAgoMs !== undefined) return { stopSentAt: calledAt - this.stopSentAgoMs };
  }
  async dispose(): Promise<void> {}
}

const reply = (value: unknown): FakeStep => ({ text: JSON.stringify(value) });
const base = { plan: '[→ step]', think: 'thinking' };
const tap = () => reply({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: 1 } } } });
const done = () => reply({ ...base, decision: { status: 'done', reason: 'done' } });
const failed = () => reply({ ...base, decision: { status: 'failed', reason: 'error banner shown' } });

function llmFactory(planner: FakeStep[]) {
  const fake = fakeFactory({ [PLANNER]: planner, [GROUNDER]: [] });
  return (meter: CostMeter) => new LlmClient({
    config: { default: PLANNER, roles: { grounder: { model: GROUNDER } }, pricing: { [PLANNER]: { input: 1, output: 0 } } },
    env: {},
    meter,
    modelFactory: fake.factory,
    runtime: { sleep: async () => {}, random: () => 0.5, warn: () => {} },
  });
}

const source = { file: 'tests/t.yaml', flows: [] };
const act = (text: string, device?: string): ResolvedStep => ({ kind: 'action', text, source, ...(device ? { device } : {}) });
function compiled(extra: Partial<CompiledTest> = {}): CompiledTest {
  return {
    id: 't', name: 't', file: 'tests/t.yaml', relativePath: 't.yaml', tags: [], retries: 0,
    setup: [], steps: [act('Open the next page')], expected_state: [], teardown: [], secrets: [], ...extra,
  };
}

interface Harness {
  dir: string;
  log: string[];
  driver: FakeDriver;
  events: TestEvent[];
  finished: TestResult[];
  run: RunBudget;
  clock: FakeClock;
  input(more?: Partial<RunTestInput>): RunTestInput;
}

async function harness(planner: FakeStep[], t: CompiledTest = compiled(), opts: { signal?: AbortSignal } = {}): Promise<Harness> {
  const dir = path.join(await mkdtemp(path.join(tmpdir(), 'apollo-video-')), 'tests', 't');
  const log: string[] = [];
  const clock = new FakeClock();
  const run = new RunBudget({ clock, ...(opts.signal ? { signal: opts.signal } : {}) });
  const budget = run.startTest(t);
  const driver = new FakeDriver(log, 'emulator-5554', clock);
  const events: TestEvent[] = [];
  const finished: TestResult[] = [];
  const sink: ArtifactSink = {
    handlesVideo: true,
    onEvent: (e) => {
      events.push(e);
      log.push(`event ${e.type}`);
    },
    finish: (r) => {
      finished.push(r);
      log.push('finish');
    },
  };
  return {
    dir, log, driver, events, finished, run, clock,
    input: (more = {}) => ({ test: t, driver, llm: llmFactory(planner), budget, sink, graceMs: 20, recordVideo: true, artifactsDir: dir, recordingTimeoutMs: 100, ...more }),
  };
}

const cleanup = async (h: Harness): Promise<void> => rm(path.resolve(h.dir, '..', '..'), { recursive: true, force: true });
const ofType = <T extends TestEvent['type']>(events: TestEvent[], type: T): Extract<TestEvent, { type: T }>[] =>
  events.filter((e): e is Extract<TestEvent, { type: T }> => e.type === type);

test('a passing test: recording starts before the first step and stops after teardown; a video event before the result', async (t) => {
  const h = await harness([tap(), done(), done()], compiled({ teardown: [act('Log out')] }));
  t.after(() => cleanup(h));
  h.driver.record = 'ok';
  const r = await runTest(h.input());
  assert.equal(r.status, 'passed', r.message);
  assert.equal(r.teardown?.status, 'passed');
  const part = path.join(h.dir, '.video.mp4.part');
  assert.equal(videoPartFileName(VIDEO_FILE), '.video.mp4.part');
  assert.equal(h.log[0], `start emulator-5554 ${part}`, 'started before anything else, into a dot-file');
  await access(h.dir);
  const stop = h.log.indexOf('stop emulator-5554');
  assert.ok(stop > h.log.lastIndexOf('event step-end'), 'stopped after the last (teardown) step');
  assert.deepEqual(h.log.slice(stop), ['stop emulator-5554', 'event video', 'finish']);
  const [video] = ofType(h.events, 'video');
  assert.deepEqual(video, {
    type: 'video', file: 'video.mp4', startRequestedAt: video!.startRequestedAt, startedAt: video!.startedAt, stopRequestedAt: video!.stopRequestedAt, stoppedAt: video!.stoppedAt,
  });
  assert.ok(video!.startRequestedAt! <= video!.startedAt && video!.startedAt <= video!.stopRequestedAt! && video!.stopRequestedAt! <= video!.stoppedAt);
  // The runner never renames it: only a sink that keeps the video does.
  assert.deepEqual(await readdir(h.dir), ['.video.mp4.part']);
  const starts = ofType(h.events, 'step-start');
  assert.equal(starts.length, 2);
  for (const s of starts) {
    assert.equal(typeof s.at, 'number');
    assert.ok(s.at! >= video!.startedAt && s.at! <= video!.stoppedAt);
  }
  assert.deepEqual(ofType(h.events, 'recording'), []);
  assert.equal(r.deviceSettled, true);
});

test('a failed test, a timed-out test and a cancelled run stop the recording too', async (t) => {
  // Failed.
  const f = await harness([failed()]);
  t.after(() => cleanup(f));
  const failedResult = await runTest(f.input());
  assert.equal(failedResult.status, 'failed');
  assert.deepEqual(f.log.slice(-3), ['stop emulator-5554', 'event video', 'finish']);

  // Timed out: the driver hangs, the budget's timer fires, the grace runs out; the stop still happens.
  const to = await harness([tap(), done()], compiled({ timeout_s: 5 }));
  t.after(() => cleanup(to));
  to.driver.hang = true;
  const pending = runTest(to.input());
  const timedOut = await driveClock(to.clock, pending, 20);
  assert.equal(timedOut.status, 'error');
  assert.equal(timedOut.reason, 'timeout');
  assert.equal(timedOut.deviceSettled, false);
  assert.deepEqual(to.log.slice(-3), ['stop emulator-5554', 'event video', 'finish']);

  // Cancelled: the run's signal fires as the step starts.
  const ctrl = new AbortController();
  const c = await harness([tap(), done()], compiled({ teardown: [act('Log out')] }), { signal: ctrl.signal });
  t.after(() => cleanup(c));
  const input = c.input();
  const onEvent = input.sink.onEvent!;
  input.sink = { ...input.sink, onEvent: (e) => { onEvent(e); if (e.type === 'step-start') ctrl.abort(new Error('ctrl-c')); } };
  const cancelled = await driveClock(c.clock, runTest(input), 20);
  assert.equal(cancelled.reason, 'cancelled');
  assert.equal(cancelled.teardown?.skipped, true);
  assert.deepEqual(c.log.slice(-3), ['stop emulator-5554', 'event video', 'finish']);
});

test('a recorder a signal\'s cleanup stopped before the runner\'s stop: stopRequestedAt is when the driver sent SIGINT; a later SIGINT changes nothing', async (t) => {
  for (const agoMs of [4_000, -4_000]) {
    const h = await harness([tap(), done()]);
    t.after(() => cleanup(h));
    h.driver.stopSentAgoMs = agoMs;
    const input = h.input();
    const onEvent = input.sink.onEvent!;
    // The step takes 10 s, so the start and the stop are far apart.
    input.sink = { ...input.sink, onEvent: (e) => { onEvent(e); if (e.type === 'step-end') h.clock.t += 10_000; } };
    const r = await runTest(input);
    assert.equal(r.status, 'passed', r.message);
    const [video] = ofType(h.events, 'video');
    assert.ok(video, 'kept: the recorder stopped cleanly');
    // The fake clock stands still during the stop: the call was made at stoppedAt.
    if (agoMs > 0) {
      const early = video.stoppedAt - video.stopRequestedAt!;
      assert.ok(early >= agoMs && early < agoMs + 1_000, `the SIGINT time, on the test's clock: ${early} ms before the call`);
      assert.ok(video.stopRequestedAt! > video.startedAt);
    } else {
      assert.equal(video.stopRequestedAt, video.stoppedAt, 'the call came first: its time is kept');
    }
  }
});

/** The result without what differs from run to run. */
// Timings are wall-clock: they differ between any two runs.
const verdict = ({ timings: _timings, ...r }: TestResult): unknown => ({ ...r, durationMs: 0, steps: r.steps.map((s) => ({ ...s, durationMs: 0 })) });

test('a device that cannot record: a recording warning, and the same result as without recording', async (t) => {
  const plain = await harness([tap(), done()]);
  t.after(() => cleanup(plain));
  const without = await runTest(plain.input({ recordVideo: false }));
  assert.ok(!plain.log.some((l) => l.startsWith('start ') || l.startsWith('stop ')), 'no recording when it is off');
  assert.ok(ofType(plain.events, 'step-start').every((s) => typeof s.at === 'number'), 'steps carry their start time anyway');

  const h = await harness([tap(), done()]);
  t.after(() => cleanup(h));
  h.driver.record = 'unsupported';
  const r = await runTest(h.input());
  assert.deepEqual(verdict(r), verdict(without));
  const warnings = ofType(h.events, 'recording');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]!.phase, 'start');
  assert.match(warnings[0]!.message, /^screen recording did not start on emulator-5554: .*not supported on real iOS devices/);
  assert.deepEqual(ofType(h.events, 'video'), []);
  assert.ok(!h.log.includes('stop emulator-5554'), 'nothing to stop');
});

test('a recorder that does not answer: each call is bounded, a warning, the test goes on settled', async (t) => {
  const h = await harness([tap(), done()]);
  t.after(() => cleanup(h));
  h.driver.record = 'hang-start';
  const r = await driveClock(h.clock, runTest(h.input()), 50);
  assert.equal(r.status, 'passed', r.message);
  assert.equal(r.deviceSettled, true, 'a hung recorder is not a step still running');
  const warnings = ofType(h.events, 'recording');
  assert.deepEqual(warnings.map((w) => [w.phase, w.message]), [['start', 'screen recording did not start on emulator-5554: no answer after 100 ms']]);
  assert.deepEqual(ofType(h.events, 'video'), []);
  assert.deepEqual(await readdir(h.dir), [], 'the file of a start that never answered is deleted');

  // A start that answers late (as a real recorder's startup check can): it is stopped once it has
  // started, and its file, which has no video event, is deleted.
  const late = await harness([tap(), done()]);
  t.after(() => cleanup(late));
  late.driver.record = 'slow-start';
  const lr = await driveClock(late.clock, runTest(late.input()), 50);
  assert.equal(lr.status, 'passed', lr.message);
  assert.ok(late.log.includes('stop emulator-5554'), 'a start that timed out is stopped too');
  assert.deepEqual(ofType(late.events, 'recording').map((w) => w.phase), ['start']);
  assert.deepEqual(ofType(late.events, 'video'), []);
  assert.deepEqual(await readdir(late.dir), []);

  for (const mode of ['hang-stop', 'fail-stop'] as const) {
    const s = await harness([tap(), done()]);
    t.after(() => cleanup(s));
    s.driver.record = mode;
    const res = await driveClock(s.clock, runTest(s.input()), 50);
    assert.equal(res.status, 'passed', mode);
    const [w] = ofType(s.events, 'recording');
    assert.equal(w?.phase, 'stop', mode);
    assert.match(w!.message, mode === 'hang-stop' ? /did not stop cleanly on emulator-5554: no answer after 100 ms; its video is left out/ : /ENOSPC; its video is left out/);
    assert.deepEqual(ofType(s.events, 'video'), [], `${mode}: no video event for a file that may be broken`);
    assert.deepEqual(await readdir(s.dir), [], `${mode}: the file left by the failed stop is deleted`);
  }
});

test('a recording that takes 52 s to stop, the most a driver takes, keeps its video by default', async (t) => {
  const h = await harness([tap(), done()]);
  t.after(() => cleanup(h));
  h.driver.record = 'ok';
  const stop = h.driver.stopRecording.bind(h.driver);
  h.driver.stopRecording = () => new Promise((resolve, reject) => { h.clock.setTimeout(() => { stop().then(resolve, reject); }, 52_000); });
  const input = h.input();
  delete input.recordingTimeoutMs;
  const r = await driveClock(h.clock, runTest(input), 1_000);
  assert.equal(r.status, 'passed', r.message);
  assert.deepEqual(ofType(h.events, 'recording'), []);
  assert.equal(ofType(h.events, 'video').length, 1);
});

test('a start that does not answer never fails the test: the test\'s timeout clock is paused while it waits; a cancel stops the wait', async (t) => {
  // The start takes longer than the whole test may: still a warning only.
  const h = await harness([tap(), done()], compiled({ timeout_s: 1 }));
  t.after(() => cleanup(h));
  h.driver.record = 'hang-start';
  const r = await driveClock(h.clock, runTest(h.input({ recordingTimeoutMs: 5_000 })), 50);
  assert.equal(r.status, 'passed', r.message);
  assert.deepEqual(ofType(h.events, 'recording').map((w) => w.message), ['screen recording did not start on emulator-5554: no answer after 5000 ms']);

  // The run is cancelled while the start hangs: no waiting out the recording timeout.
  const ctrl = new AbortController();
  const c = await harness([tap(), done()], compiled(), { signal: ctrl.signal });
  t.after(() => cleanup(c));
  c.driver.record = 'hang-start';
  const input = c.input({ recordingTimeoutMs: 60_000 });
  const onEvent = input.sink.onEvent!;
  let warnedAt: number | undefined;
  input.sink = { ...input.sink, onEvent: (e) => { onEvent(e); if (e.type === 'recording') warnedAt ??= c.clock.now(); } };
  const pending = runTest(input);
  await until(() => c.log.some((l) => l.startsWith('start ')));
  const cancelledAt = c.clock.now();
  ctrl.abort(new Error('ctrl-c'));
  const cr = await driveClock(c.clock, pending, 50);
  assert.equal(cr.reason, 'cancelled');
  assert.equal(warnedAt, cancelledAt, 'the start was given up at the cancel');
  assert.match(ofType(c.events, 'recording')[0]!.message, /^screen recording did not start on emulator-5554: the test stopped first: /);
});

test('a test that uses secrets is not recorded: one warning, nothing started', async (t) => {
  for (const extra of [{ secrets: ['password'] }, { deviceSecrets: ['totp_seed'] }, { runtimeSecrets: ['otp'] }] as Partial<CompiledTest>[]) {
    const tt = compiled(extra);
    assert.equal(usesSecrets(tt), true);
    const h = await harness([tap(), done()], tt);
    t.after(() => cleanup(h));
    const r = await runTest(h.input());
    assert.equal(r.status, 'passed', r.message);
    assert.ok(!h.log.some((l) => l.startsWith('start ') || l.startsWith('stop ')), JSON.stringify(extra));
    assert.deepEqual(ofType(h.events, 'recording'), [{ type: 'recording', phase: 'start', message: SECRET_TEST_NOT_RECORDED }]);
    assert.equal(SECRET_TEST_NOT_RECORDED, 'not recorded: the test uses secrets');
    assert.deepEqual(ofType(h.events, 'video'), []);
  }
  assert.equal(usesSecrets(compiled()), false);
});

test('no artifacts dir: one warning, nothing recorded', async (t) => {
  const h = await harness([tap(), done()]);
  t.after(() => cleanup(h));
  const input = h.input();
  delete input.artifactsDir;
  const r = await runTest(input);
  assert.equal(r.status, 'passed');
  assert.deepEqual(ofType(h.events, 'recording').map((w) => w.message), ['screen recording is on but there is no artifacts dir to record into']);
  assert.ok(!h.log.some((l) => l.startsWith('start ')));
});

test('a multi-device test: one video per role, video-<role>.mp4, each with its role', async (t) => {
  const tt = compiled({ devices: [{ role: 'alice' }, { role: 'bob' }], steps: [act('Send hi', 'alice'), act('Open chat', 'bob')] });
  const h = await harness([done(), done()], tt);
  t.after(() => cleanup(h));
  const bob = new FakeDriver(h.log, 'SIM-1');
  const r = await runTest(h.input({ devices: { alice: { driver: h.driver }, bob: { driver: bob } } }));
  assert.equal(r.status, 'passed', r.message);
  assert.deepEqual(h.log.filter((l) => l.startsWith('start ')).sort(), [
    `start SIM-1 ${path.join(h.dir, '.video-bob.mp4.part')}`,
    `start emulator-5554 ${path.join(h.dir, '.video-alice.mp4.part')}`,
  ]);
  assert.deepEqual(ofType(h.events, 'video').map((v) => [v.device, v.file]).sort(), [['alice', 'video-alice.mp4'], ['bob', 'video-bob.mp4']]);
  assert.equal(videoFileName('bob'), 'video-bob.mp4');
  assert.equal(videoFileName(), VIDEO_FILE);

  // A role whose device cannot record: a warning naming the role; the other role's video stays.
  const h2 = await harness([done(), done()], tt);
  t.after(() => cleanup(h2));
  const bob2 = new FakeDriver(h2.log, 'iPhone-1');
  bob2.record = 'unsupported';
  const r2 = await runTest(h2.input({ devices: { alice: { driver: h2.driver }, bob: { driver: bob2 } } }));
  assert.equal(r2.status, 'passed');
  assert.deepEqual(ofType(h2.events, 'recording').map((w) => [w.device, w.message.split(':')[0]]), [['bob', 'screen recording did not start on role bob (iPhone-1)']]);
  assert.deepEqual(ofType(h2.events, 'video').map((v) => v.device), ['alice']);
});

test('runSuite: each attempt records into its own dir, next to its events', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-video-suite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paths: string[] = [];
  /** A fake app whose startRecording notes the path it is given. */
  const app = (): Driver => {
    const fake = new FakeApp({ appId: SHOP_APP, start: 'main', screens: { main: { render: () => [] } } });
    const startRecording = async (p: string): Promise<void> => { paths.push(p); };
    return new Proxy(fake, {
      get: (target, prop) => {
        if (prop === 'startRecording') return startRecording;
        const v: unknown = Reflect.get(target, prop, target);
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    }) as unknown as Driver;
  };
  let attempt = 0;
  const flaky: CompiledTest = { ...compiled(), id: 'auth/login', retries: 1 };
  const out = await runSuite({
    suiteName: 'smoke',
    tests: [flaky],
    artifactsDir: path.join(dir, 'artifacts'),
    acquireDriver: async (): Promise<DriverLease> => ({ driver: app(), platform: 'android', release: () => undefined }),
    llm: (meter) => fakeLlm({ planner: [agentReply({ ...base, decision: { status: attempt++ === 0 ? 'failed' : 'done', reason: 'r' } })] }, { meter, pricing: { [PLANNER_MODEL]: { input: 0, output: 0 } } }).llm,
    sink: () => ({ handlesVideo: true, finish: () => {} }),
    testOptions: { recordVideo: true, graceMs: 20 },
  });
  assert.equal(out.results[0]!.status, 'passed');
  assert.equal(out.results[0]!.flaky, true);
  assert.deepEqual(paths, [
    path.join(dir, 'artifacts', 'tests', 'auth', 'login', '.video.mp4.part'),
    path.join(dir, 'artifacts', 'attempts', '2', 'auth', 'login', '.video.mp4.part'),
  ]);
});

test('runSuite: a sink that does not handle videos, or none, gets nothing recorded (a warning): no part file is ever left', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-video-nosink-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log: string[] = [];
  for (const sink of ['events only', 'none'] as const) {
    const events: TestEvent[] = [];
    const driver = new FakeDriver(log);
    const out = await runSuite({
      suiteName: 'smoke',
      tests: [compiled()],
      artifactsDir: path.join(dir, sink === 'none' ? 'none' : 'plain'),
      acquireDriver: async (): Promise<DriverLease> => ({ driver, platform: 'android', release: () => undefined }),
      llm: (meter) => llmFactory([tap(), done()])(meter),
      ...(sink === 'none' ? {} : { sink: () => ({ onEvent: (e: TestEvent) => { events.push(e); }, finish: () => {} }) }),
      testOptions: { recordVideo: true, graceMs: 20 },
    });
    assert.equal(out.results[0]!.status, 'passed', `${sink}: ${out.results[0]!.message}`);
    assert.ok(!log.some((l) => l.startsWith('start ')), `${sink}: never started`);
    if (sink === 'events only') {
      assert.deepEqual(ofType(events, 'recording').map((w) => w.message), [SINK_KEEPS_NO_VIDEO]);
      assert.deepEqual(ofType(events, 'video'), [], 'no video event names a file no one keeps');
    }
    const files = await readdir(dir, { recursive: true });
    assert.ok(!files.some((f) => /\.mp4/.test(f)), `${sink}: ${files.join(', ')}`);
  }
});
