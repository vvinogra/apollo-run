// Network capture in runTest and runSuite (openspec/specs/network-capture, "HAR per test"):
// the hook starts before the first step with the test's device (every role's), finishes after teardown with the
// test's scrub, and its summary or problem reaches the result and the run's problems.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation, UiNode } from '@apollo-run/devices';
import { CostMeter, LlmClient } from '@apollo-run/providers';
import { fakeFactory, type FakeStep } from '@apollo-run/providers/testing';
import { SecretVault, type CompiledTest, type DeviceStepAction, type ResolvedStep } from '@apollo-run/spec';
import { RunBudget, type Clock } from './budget.js';
import { runSuite } from './run-suite.js';
import {
  NETWORK_FINISH_TIMEOUT_MS,
  runTest,
  type ArtifactSink,
  type NetworkCaptureHook,
  type NetworkSummary,
  type RunTestInput,
  type TestEvent,
  type TestResult,
} from './run-test.js';

const PLANNER = 'anthropic/fake-planner';
const GROUNDER = 'google/fake-grounder';

class FakeClock implements Clock {
  t = 0;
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
const node = (p: Partial<UiNode>): UiNode => ({ index: 1, role: 'android.widget.Button', bounds: { x: 100, y: 200, width: 400, height: 100 }, enabled: true, children: [], ...p });

/** A device whose screen is `screen` (a Next button by default); its screenshot changes on every action. */
class FakeDriver implements Driver {
  readonly performed: DriverAction[] = [];
  readonly device: DeviceInfo;
  screen: UiNode[] = [node({ text: 'Next' })];
  hang = false;
  observed = 0;
  private i = 0;
  constructor(id: string, platform: 'android' | 'ios' = 'android') {
    this.device = { id, platform, kind: platform === 'android' ? 'emulator' : 'simulator', name: id, osVersion: '1' };
  }
  async observe(): Promise<Observation> {
    if (this.hang) return new Promise<never>(() => {});
    this.observed++;
    return { screenshot: shot(this.i), hierarchy: this.screen, foregroundApp: 'com.example.app', takenAt: 0, screen: { width: 1080, height: 2400 } };
  }
  async waitForStable(): Promise<StableObservation> {
    return { ...(await this.observe()), stable: true, waitedMs: 0, polls: 1 };
  }
  async perform(action: DriverAction): Promise<void> {
    if (this.hang) return new Promise<never>(() => {});
    this.performed.push(action);
    this.i++;
  }
  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}
}

const reply = (value: unknown): FakeStep => ({ text: JSON.stringify(value) });
const base = { plan: '[→ step]', think: 'thinking' };
const done = () => reply({ ...base, decision: { status: 'done', reason: 'done' } });

function llmFactory(planner: FakeStep[]) {
  const fake = fakeFactory({ [PLANNER]: planner, [GROUNDER]: [] });
  const factory = (meter: CostMeter) => new LlmClient({
    config: { default: PLANNER, roles: { grounder: { model: GROUNDER } }, pricing: { [PLANNER]: { input: 1, output: 0 } } },
    env: {},
    meter,
    modelFactory: fake.factory,
    runtime: { sleep: async () => {}, random: () => 0.5, warn: () => {} },
  });
  return { factory, calls: fake.calls };
}

const source = { file: 'tests/t.yaml', flows: [] };
const act = (text: string, device?: string): ResolvedStep => ({ kind: 'action', text, source, ...(device ? { device } : {}) });

function compiled(extra: Partial<CompiledTest>): CompiledTest {
  return {
    id: 't', name: 't', file: 'tests/t.yaml', relativePath: 't.yaml', tags: [], retries: 0,
    setup: [], steps: [], expected_state: [], teardown: [], secrets: [], ...extra,
  };
}

const dev = (action: DeviceStepAction, device?: string): ResolvedStep => ({ kind: 'device', action, source, ...(device ? { device } : {}) });
const typeSecret = (name: string) => reply({ ...base, decision: { status: 'act', action: { type: 'input_text', text: `\${secrets.${name}}`, target: null } } });

function harness(planner: FakeStep[], t: CompiledTest, opts: { clock?: Clock; vault?: SecretVault } = {}) {
  const run = new RunBudget(opts.clock ? { clock: opts.clock } : {});
  const budget = run.startTest(t);
  const { factory, calls } = llmFactory(planner);
  const driver = new FakeDriver('emulator-5554');
  const events: TestEvent[] = [];
  const finished: TestResult[] = [];
  const sink: ArtifactSink = { onEvent: (e) => events.push(e), finish: (r) => { finished.push(r); } };
  const input = (more: Partial<RunTestInput> = {}): RunTestInput => ({
    test: t, driver, llm: factory, budget, sink, appIds: ['com.example.app'], ...(opts.vault ? { vault: opts.vault } : {}), ...more,
  });
  return { calls, driver, events, finished, input };
}

const SUMMARY: NetworkSummary = { har: 'network.har', total: 2, failed: 1, slowest: [{ method: 'GET', url: 'http://api.test/a', status: 500, timeMs: 12 }], byHost: { 'api.test': 2 } };

/** A capture hook that logs to `log` and returns `summary` (or runs `onFinish`). */
function fakeCapture(log: string[], opts: { startError?: Error; onFinish?: (scrub: (t: string) => string) => Promise<NetworkSummary> } = {}) {
  const seen: { driver?: Driver; devices?: readonly { role: string; driver: Driver }[]; signal?: AbortSignal; scrub?: (t: string) => string } = {};
  const hook: NetworkCaptureHook = {
    start: async (driver, signal, devices) => {
      log.push('capture-start');
      seen.driver = driver;
      if (devices) seen.devices = devices;
      seen.signal = signal;
      if (opts.startError) throw opts.startError;
      return {
        finish: async (scrub) => {
          log.push('capture-finish');
          seen.scrub = scrub;
          return opts.onFinish ? opts.onFinish(scrub) : SUMMARY;
        },
      };
    },
  };
  return { hook, seen };
}

/** Logs every action the device performs into `log`. */
function logActions(driver: FakeDriver, log: string[]): void {
  const perform = driver.perform.bind(driver);
  driver.perform = async (a: DriverAction) => { log.push(`perform:${a.type}`); await perform(a); };
}

const STEPS = { setup: [dev({ type: 'biometric', result: 'match' })], steps: [dev({ type: 'network', mode: 'online' })], teardown: [dev({ type: 'biometric', result: 'no_match' })] };

test('a multi-device test hands the capture every role\'s device', async () => {
  const cap = fakeCapture([]);
  const h = harness([], compiled({ devices: [{ role: 'alice' }, { role: 'bob' }], steps: [dev({ type: 'network', mode: 'online' }, 'bob')] }));
  const bob = new FakeDriver('emulator-5556');
  const res = await runTest(h.input({ networkCapture: cap.hook, devices: { alice: { driver: h.driver }, bob: { driver: bob } } }));
  assert.equal(res.status, 'passed', res.message);
  assert.deepEqual(cap.seen.devices?.map((d) => [d.role, d.driver.device?.id]), [['alice', 'emulator-5554'], ['bob', 'emulator-5556']]);
  assert.equal(cap.seen.driver, cap.seen.devices?.[0]?.driver, 'the first role\'s device is the default one');

  const one = fakeCapture([]);
  const h2 = harness([], compiled({ steps: [dev({ type: 'network', mode: 'online' })] }));
  await runTest(h2.input({ networkCapture: one.hook }));
  assert.equal(one.seen.devices, undefined);
});

test('capture starts before setup on the default device and finishes after teardown with the test scrub', async () => {
  const vault = new SecretVault({ api_key: 'sk-live-123456' });
  const log: string[] = [];
  const cap = fakeCapture(log);
  const h = harness([], compiled({ ...STEPS, secrets: ['api_key'] }), { vault });
  logActions(h.driver, log);
  const res = await runTest(h.input({ networkCapture: cap.hook }));
  assert.equal(res.status, 'passed', res.message);
  assert.deepEqual(log, ['capture-start', 'perform:biometric', 'perform:set_network', 'perform:biometric', 'capture-finish']);
  assert.equal(cap.seen.driver?.device.id, 'emulator-5554');
  assert.equal(cap.seen.signal?.aborted, false, 'the budget signal');
  assert.equal(cap.seen.scrub?.('token=sk-live-123456'), 'token=${secrets.api_key}', 'the vault scrub');
  assert.deepEqual(res.network, SUMMARY);
  assert.deepEqual(h.finished[0]!.network, SUMMARY, 'the sink gets the summary');
});

test('capture finish also masks runtime codes saved by device steps', async () => {
  const vault = new SecretVault({ login_seed: 'JBSWY3DPEHPK3PXP' });
  const clock = new FakeClock();
  let typed = '';
  const cap = fakeCapture([], { onFinish: async (scrub) => ({ ...SUMMARY, problem: scrub(`otp=${typed}`) }) });
  const t = compiled({
    steps: [dev({ type: 'totp', secret: 'login_seed', saveAs: 'code' }), act('Type the code')],
    secrets: ['code'], runtimeSecrets: ['code'], deviceSecrets: ['login_seed'],
  });
  const h = harness([typeSecret('code'), done()], t, { vault, clock });
  const perform = h.driver.perform.bind(h.driver);
  h.driver.perform = async (a) => { if (a.type === 'input_text') typed = a.text; await perform(a); };
  const res = await driveClock(clock, runTest(h.input({ networkCapture: cap.hook })), 10);
  assert.equal(res.status, 'passed', res.message);
  assert.match(typed, /^\d{6}$/);
  assert.equal(res.network?.problem, 'otp=${secrets.code}');
});

test('a capture that cannot start: infra error, no step or teardown runs, finish is never called', async () => {
  const vault = new SecretVault({ api_key: 'sk-live-123456' });
  const log: string[] = [];
  const cap = fakeCapture(log, { startError: new Error('mitmdump died on sk-live-123456') });
  const h = harness([], compiled({ ...STEPS, secrets: ['api_key'] }), { vault });
  logActions(h.driver, log);
  const res = await runTest(h.input({ networkCapture: cap.hook }));
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'infra');
  assert.equal(res.message, 'network capture could not start: mitmdump died on ${secrets.api_key}');
  assert.deepEqual(log, ['capture-start']);
  assert.deepEqual(res.steps, []);
  assert.equal(res.teardown, undefined);
  assert.equal(res.network, undefined);
  assert.equal(h.finished.length, 1, 'the sink still finishes');
});

test('a finish that throws or hangs becomes network.problem and never changes the status', async () => {
  const vault = new SecretVault({ api_key: 'sk-live-123456' });
  const thrown = fakeCapture([], { onFinish: async () => { throw new Error('disk full near sk-live-123456'); } });
  const h = harness([], compiled({ steps: STEPS.steps, secrets: ['api_key'] }), { vault });
  const res = await runTest(h.input({ networkCapture: thrown.hook }));
  assert.equal(res.status, 'passed');
  assert.deepEqual(res.network, { total: 0, failed: 0, slowest: [], byHost: {}, problem: 'network capture failed: disk full near ${secrets.api_key}' });

  const clock = new FakeClock();
  const hung = fakeCapture([], { onFinish: () => new Promise<never>(() => {}) });
  let aborts = 0;
  const hook: NetworkCaptureHook = { start: async (d, sig) => ({ ...(await hung.hook.start(d, sig)), abort: async () => { aborts++; } }) };
  const h2 = harness([], compiled({ steps: STEPS.steps }), { clock });
  const pending = runTest(h2.input({ networkCapture: hook }));
  const res2 = await driveClock(clock, pending, NETWORK_FINISH_TIMEOUT_MS / 4);
  assert.equal(res2.status, 'passed');
  assert.match(res2.network?.problem ?? '', /did not finish within 60 s/);
  assert.equal(aborts, 1, 'the abandoned capture is aborted');
  assert.equal(res2.deviceSettled, false, 'its proxy reset may still be running');
});

test('a proxy that was not reset leaves the device unsettled', async () => {
  const cap = fakeCapture([], { onFinish: async () => ({ ...SUMMARY, problem: 'resetting the device proxy failed: adb gone', proxyReset: false }) });
  const h = harness([], compiled({ steps: STEPS.steps }));
  const res = await runTest(h.input({ networkCapture: cap.hook }));
  assert.equal(res.status, 'passed');
  assert.equal(res.deviceSettled, false);
});

test('a test stopped by its time limit mid-step still finishes its capture after teardown', async () => {
  const clock = new FakeClock();
  const log: string[] = [];
  const cap = fakeCapture(log);
  const t = compiled({ steps: [dev({ type: 'network', mode: 'online' })], teardown: STEPS.teardown, timeout_s: 1 });
  const h = harness([], t, { clock });
  logActions(h.driver, log);
  let first = true;
  const perform = h.driver.perform.bind(h.driver);
  h.driver.perform = async (a) => {
    if (first) { first = false; log.push('hang'); return new Promise<never>(() => {}); }
    await perform(a);
  };
  const res = await driveClock(clock, runTest(h.input({ networkCapture: cap.hook, graceMs: 10 })), 100);
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'timeout');
  assert.equal(log[0], 'capture-start');
  assert.equal(log.at(-1), 'capture-finish', 'finished after the abort');
  assert.deepEqual(res.network, SUMMARY);
});

test('runSuite: the capture gets the sink dir; a problem is a network run problem (exit 2); a hook factory that throws is an infra error', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-net-suite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const tests = ['a', 'b', 'c'].map((id) => compiled({ id, name: id, file: `tests/${id}.yaml`, relativePath: `${id}.yaml`, steps: STEPS.steps }));
  const sinkDirs: string[] = [];
  const captureDirs: string[] = [];
  const out = await runSuite({
    suiteName: 's',
    tests,
    artifactsDir: path.join(dir, 'artifacts'),
    acquireDriver: async () => ({ driver: new FakeDriver('emulator-5554'), platform: 'android', release: () => {} }),
    llm: (meter) => llmFactory([]).factory(meter),
    sink: (_t, d) => { sinkDirs.push(d); return { finish: () => {} }; },
    networkCapture: (test, d) => {
      captureDirs.push(d);
      if (test.id === 'c') throw new Error('no free port');
      return fakeCapture([], { onFinish: async () => (test.id === 'b' ? { ...SUMMARY, problem: 'mitmdump exited during the test' } : SUMMARY) }).hook;
    },
    testOptions: { appIds: ['com.example.app'] },
  });
  assert.deepEqual(captureDirs, sinkDirs);
  assert.deepEqual(out.results.map((r) => [r.testId, r.status, r.reason]), [['a', 'passed', undefined], ['b', 'passed', undefined], ['c', 'error', 'infra']]);
  assert.match(out.results[2]!.message, /network capture could not start: no free port/);
  assert.deepEqual(out.problems, [{ kind: 'network', code: 'network_capture_incomplete', testId: 'b', message: 'network capture of test b: mitmdump exited during the test' }]);
  assert.equal(out.exitCode, 3);
});

test('runSuite: a retry captures into its attempt dir and its problem names the attempt', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-net-retry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const test1 = compiled({ steps: [act('Tap Next')], retries: 1 });
  const captureDirs: string[] = [];
  let attempt = 0;
  const failed = reply({ ...base, decision: { status: 'failed', reason: 'nope' } });
  const out = await runSuite({
    suiteName: 's',
    tests: [test1],
    artifactsDir: path.join(dir, 'artifacts'),
    acquireDriver: async () => ({ driver: new FakeDriver('emulator-5554'), platform: 'android', release: () => {} }),
    llm: (meter) => llmFactory(attempt++ === 0 ? [failed] : [done()]).factory(meter),
    networkCapture: (_t, d) => {
      captureDirs.push(path.relative(dir, d));
      return fakeCapture([], { onFinish: async () => ({ ...SUMMARY, problem: 'mitmdump wrote no HAR' }) }).hook;
    },
    testOptions: { appIds: ['com.example.app'] },
  });
  assert.deepEqual(captureDirs, [path.join('artifacts', 'tests', 't'), path.join('artifacts', 'attempts', '2', 't')]);
  assert.deepEqual(out.problems.map((p) => p.message), ['network capture of test t: mitmdump wrote no HAR', 'network capture of test t (attempt 2): mitmdump wrote no HAR']);
});
