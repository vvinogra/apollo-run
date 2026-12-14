// Screen recording per attempt (`recordVideo`): started before the first step and stopped after
// teardown on pass, fail, timeout and cancel; a device that cannot record, a recorder that fails or
// hangs, or no dir is a `recording` warning and never changes the result; a multi-device test gets
// one video per role; runSuite gives each attempt its own dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation, UiNode } from '@appolo/devices';
import { DriverActionError } from '@appolo/devices';
import { CostMeter, LlmClient } from '@appolo/providers';
import { fakeFactory, type FakeStep } from '@appolo/providers/testing';
import { FakeApp, PLANNER_MODEL, SHOP_APP, fakeLlm, reply as agentReply } from '@appolo/agent/testing';
import type { CompiledTest, ResolvedStep } from '@appolo/spec';
import { RunBudget, type Clock } from './budget.js';
import { runTest, type ArtifactSink, type RunTestInput, type TestEvent, type TestResult } from './run-test.js';
import { runSuite, type DriverLease } from './run-suite.js';
import { VIDEO_FILE, videoFileName } from './video.js';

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

async function driveClock<T>(clock: FakeClock, pending: Promise<T>, stepMs: number): Promise<T> {
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 2_000 && !settled; i++) {
    await new Promise((r) => setImmediate(r));
    if (!settled) clock.advance(stepMs);
  }
  return pending;
}

const shot = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n]);
const button: UiNode = { index: 1, role: 'android.widget.Button', text: 'Next', bounds: { x: 100, y: 200, width: 400, height: 100 }, enabled: true, children: [] };

type RecordMode = 'ok' | 'unsupported' | 'fail-stop' | 'hang-start' | 'hang-stop';

/** A driver that logs its recording calls into `log` (shared with the sink, so their order shows). */
class FakeDriver implements Driver {
  readonly device: DeviceInfo;
  readonly performed: DriverAction[] = [];
  hang = false;
  record: RecordMode = 'ok';
  private i = 0;
  constructor(readonly log: string[], id = 'emulator-5554') {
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
    if (this.record === 'hang-start') return new Promise<never>(() => {});
  }
  async stopRecording(): Promise<void> {
    this.log.push(`stop ${this.device.id}`);
    if (this.record === 'fail-stop') throw new Error('scrcpy recording: writing output failed: ENOSPC');
    if (this.record === 'hang-stop') return new Promise<never>(() => {});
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
  const dir = path.join(await mkdtemp(path.join(tmpdir(), 'appolo-video-')), 'tests', 't');
  const log: string[] = [];
  const clock = new FakeClock();
  const run = new RunBudget({ clock, ...(opts.signal ? { signal: opts.signal } : {}) });
  const budget = run.startTest(t);
  const driver = new FakeDriver(log);
  const events: TestEvent[] = [];
  const finished: TestResult[] = [];
  const sink: ArtifactSink = {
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
  const file = path.join(h.dir, VIDEO_FILE);
  assert.equal(h.log[0], `start emulator-5554 ${file}`, 'started before anything else');
  await access(h.dir);
  const stop = h.log.indexOf('stop emulator-5554');
  assert.ok(stop > h.log.lastIndexOf('event step-end'), 'stopped after the last (teardown) step');
  assert.deepEqual(h.log.slice(stop), ['stop emulator-5554', 'event video', 'finish']);
  const [video] = ofType(h.events, 'video');
  assert.deepEqual(video, { type: 'video', file: 'video.mp4', startedAt: video!.startedAt, stoppedAt: video!.stoppedAt });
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

/** The result without what differs from run to run. */
const verdict = (r: TestResult): unknown => ({ ...r, durationMs: 0, steps: r.steps.map((s) => ({ ...s, durationMs: 0 })) });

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
  assert.ok(h.log.includes('stop emulator-5554'), 'a start that timed out is stopped too');
  assert.deepEqual(ofType(h.events, 'video'), []);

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
  }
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
    `start SIM-1 ${path.join(h.dir, 'video-bob.mp4')}`,
    `start emulator-5554 ${path.join(h.dir, 'video-alice.mp4')}`,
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
  const dir = await mkdtemp(path.join(tmpdir(), 'appolo-video-suite-'));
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
    testOptions: { recordVideo: true, graceMs: 20 },
  });
  assert.equal(out.results[0]!.status, 'passed');
  assert.equal(out.results[0]!.flaky, true);
  assert.deepEqual(paths, [
    path.join(dir, 'artifacts', 'tests', 'auth', 'login', VIDEO_FILE),
    path.join(dir, 'artifacts', 'attempts', '2', 'auth', 'login', VIDEO_FILE),
  ]);
});
