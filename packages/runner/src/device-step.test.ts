import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation, UiNode } from '@apollo-run/devices';
import { CostMeter, LlmClient } from '@apollo-run/providers';
import { fakeFactory, type FakeStep } from '@apollo-run/providers/testing';
import { DriverActionError } from '@apollo-run/devices';
import { stepKeys } from '@apollo-run/replay';
import { totp } from '@apollo-run/otp';
import { SecretVault, type CompiledTest, type DeviceStepAction, type ResolvedStep } from '@apollo-run/spec';
import { RunBudget, type Clock } from './budget.js';
import { cacheStepText } from './recorder.js';
import { runTest, type ArtifactSink, type RunTestInput, type TestEvent, type TestResult } from './run-test.js';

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

const SEED = 'JBSWY3DPEHPK3PXP';

test('device steps run on the driver without a model call', async () => {
  const t = compiled({ steps: [
    dev({ type: 'biometric', result: 'match' }),
    dev({ type: 'network', mode: 'offline', speed: 'edge' }),
    { kind: 'remember', as: 'x', selector: 'Next', source },
    dev({ type: 'push', title: 'Sale ${memory.x}', body: 'Hi', data: { id: '42' } }),
    dev({ type: 'image', file: '/abs/qr.png', to: 'gallery' }),
  ], memory: ['x'] });
  const h = harness([], t);
  const res = await runTest(h.input());
  assert.equal(res.status, 'passed', JSON.stringify(res.steps.map((s) => s.message)));
  assert.equal(h.calls.length, 0, 'no model call');
  assert.deepEqual(h.driver.performed, [
    { type: 'biometric', result: 'match' },
    { type: 'set_network', mode: 'offline', speed: 'edge' },
    { type: 'send_push', appId: 'com.example.app', title: 'Sale Next', body: 'Hi', data: { id: '42' } },
    { type: 'inject_image', path: '/abs/qr.png', to: 'gallery' },
  ]);
  assert.deepEqual(res.steps.map((s) => s.kind), ['device', 'device', 'remember', 'device', 'device']);
});

test('a driver refusal fails the device step; a push without an app id is an error', async () => {
  const t = compiled({ steps: [dev({ type: 'biometric', result: 'match' })] });
  const h = harness([], t);
  h.driver.perform = async () => { throw new DriverActionError('biometric', 'no finger enrolled'); };
  const res = await runTest(h.input());
  assert.equal(res.status, 'failed');
  assert.match(res.steps[0]!.message, /device biometric: .*no finger enrolled/);
  const p = harness([], compiled({ steps: [dev({ type: 'push', title: 't', body: 'b' })] }));
  const res2 = await runTest(p.input({ appIds: [] }));
  assert.equal(res2.status, 'error');
  assert.match(res2.steps[0]!.message, /push needs the app id/);
});

test('totp: the code is saved as a runtime secret, typed by a later step and scrubbed everywhere', async () => {
  const vault = new SecretVault({ login_seed: SEED });
  const t = compiled({
    steps: [dev({ type: 'totp', secret: 'login_seed', saveAs: 'code' }), act('Type the code')],
    secrets: ['code'],
    runtimeSecrets: ['code'],
    deviceSecrets: ['login_seed'],
  });
  const clock = new FakeClock();
  const h = harness([typeSecret('code'), done()], t, { vault, clock });
  const res = await driveClock(clock, runTest(h.input()), 10);
  assert.equal(res.status, 'passed', JSON.stringify(res.steps.map((s) => s.message)));
  const typed = h.driver.performed.find((a) => a.type === 'input_text') as { text: string } | undefined;
  assert.ok(typed && /^\d{6}$/.test(typed.text), 'the real code reaches the device');
  assert.match(res.steps[0]!.message, /saved as \$\{secrets\.code\}/);
  const everything = JSON.stringify({ events: h.events, finished: h.finished });
  assert.ok(!everything.includes(typed.text), 'the code never reaches events or the report');
  assert.ok(!everything.includes(SEED));
  assert.equal(vault.hasRuntime('code'), false, 'the shared vault never holds the code');
  assert.equal(typed.text, totp(SEED, { now: () => 0 }), 'on the budget clock');
});

test('email otp: the newest matching code from the inbox; a missing email fails the step', async () => {
  const sent: string[] = [];
  const t0 = Date.now();
  const fakeFetch = (async (url: string | URL) => {
    const u = new URL(String(url));
    sent.push(u.pathname + u.search);
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.pathname === '/api/v1/search') {
      return json({ total: 1, messages: [{ ID: 'm1', MessageID: 'm1@x', Created: new Date(t0 + 500).toISOString(), Subject: 'Your code', To: [{ Name: '', Address: 'a@x.test' }], Snippet: '' }] });
    }
    if (u.pathname === '/api/v1/message/m1') return json({ ID: 'm1', Subject: 'Your code', Text: 'Your code is 482913', HTML: '' });
    return new Response('{}', { status: 404 });
  }) as typeof fetch;
  const vault = new SecretVault({});
  const t = compiled({
    steps: [dev({ type: 'email_otp', inbox: 'local', to: 'a@x.test', subject: 'Your code', saveAs: 'code' }), act('Type the code')],
    secrets: ['code'],
    runtimeSecrets: ['code'],
  });
  const h = harness([typeSecret('code'), done()], t, { vault });
  const res = await runTest(h.input({ inboxes: { local: { provider: 'mailpit', url: 'http://mail.test' } }, inboxFetch: fakeFetch }));
  assert.equal(res.status, 'passed', JSON.stringify(res.steps.map((s) => s.message)));
  assert.deepEqual(h.driver.performed.find((a) => a.type === 'input_text'), { type: 'input_text', text: '482913' });
  assert.ok(!JSON.stringify(h.events).includes('482913'));
  assert.ok(sent.some((s) => s.startsWith('/api/v1/search')));

  const empty = (async () => new Response(JSON.stringify({ total: 0, messages: [] }), { status: 200 })) as unknown as typeof fetch;
  const clock = new FakeClock();
  const t2 = compiled({ steps: [dev({ type: 'email_otp', inbox: 'local', timeoutS: 2, saveAs: 'code' })], secrets: ['code'], runtimeSecrets: ['code'] });
  const h2 = harness([], t2, { vault, clock });
  const res2 = await driveClock(clock, runTest(h2.input({ inboxes: { local: { provider: 'mailpit', url: 'http://mail.test' } }, inboxFetch: empty })), 500);
  assert.equal(res2.status, 'failed', res2.steps[0]?.message);
  assert.match(res2.steps[0]!.message, /device email_otp/);
});

test('a device step is part of the replay key chain: changing it changes the keys of the steps after it', () => {
  const scope = { testId: 't', platform: 'android' as const, appVersion: '1', screen: { width: 1, height: 1 } };
  const a = act('Open the next page');
  const keyAfter = (...before: ResolvedStep[]) => stepKeys(scope, [...before, a].map((s) => cacheStepText(s))).at(-1);
  const network = (mode: 'offline' | 'online') => dev({ type: 'network', mode });
  assert.notEqual(keyAfter(network('offline')), keyAfter(network('online')));
  assert.notEqual(keyAfter(network('offline')), keyAfter(), 'adding or removing a device step counts too');
  assert.notEqual(keyAfter(dev({ type: 'biometric', result: 'match' })), keyAfter(dev({ type: 'biometric', result: 'no_match' })));
  assert.equal(keyAfter(network('offline')), keyAfter(network('offline')));
  // An image is keyed by the path as the test writes it, so two checkouts of a test share keys.
  const image = (root: string, written: string) => dev({ type: 'image', file: `${root}/tests/${written}`, written, to: 'camera' });
  assert.equal(keyAfter(image('/home/me/app', 'fixtures/qr.png')), keyAfter(image('/ci/work/app', 'fixtures/qr.png')));
  assert.notEqual(keyAfter(image('/ci/work/app', 'fixtures/qr.png')), keyAfter(image('/ci/work/app', 'fixtures/other.png')));
});

test('an otp test still refuses the seed and undeclared secrets in agent steps', async () => {
  const vault = new SecretVault({ login_seed: SEED, other_pw: 'hunter2-long-password' });
  const t = compiled({
    steps: [dev({ type: 'totp', secret: 'login_seed', saveAs: 'code' }), act('Type the seed'), act('Type the other password')],
    secrets: ['code'],
    runtimeSecrets: ['code'],
    deviceSecrets: ['login_seed'],
  });
  const typeLiteral = (text: string) => reply({ ...base, decision: { status: 'act', action: { type: 'input_text', text, target: null } } });
  const clock = new FakeClock();
  const h = harness([typeSecret('login_seed'), done(), typeLiteral('hunter2-long-password'), done()], t, { vault, clock });
  await driveClock(clock, runTest(h.input()), 10);
  const typed = h.driver.performed.filter((a) => a.type === 'input_text').map((a) => (a as { text: string }).text);
  assert.ok(!typed.includes(SEED), 'the seed is not typeable');
  assert.ok(!typed.includes('hunter2-long-password'), 'an undeclared secret typed literally is refused');
});

test('two email codes in one test: the second step waits for a new message', async () => {
  const t0 = Date.now();
  let polls = 0;
  const msgs = [
    { ID: 'm1', Created: new Date(t0 + 100).toISOString(), Text: 'Login code 111111' },
    { ID: 'm2', Created: new Date(t0 + 200).toISOString(), Text: 'Confirm code 222222', visibleFrom: 3 },
  ];
  const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
  const fakeFetch = (async (url: string | URL) => {
    const u = new URL(String(url));
    if (u.pathname === '/api/v1/messages' || u.pathname === '/api/v1/search') {
      polls++;
      const visible = msgs.filter((m) => (m.visibleFrom ?? 1) <= polls).reverse();
      return json({ total: visible.length, messages: visible.map((m) => ({ ID: m.ID, MessageID: `${m.ID}@x`, Created: m.Created, Subject: 's', To: [], Snippet: '' })) });
    }
    const m = msgs.find((x) => u.pathname === `/api/v1/message/${x.ID}`);
    return m ? json({ ID: m.ID, Subject: 's', Text: m.Text, HTML: '' }) : new Response('{}', { status: 404 });
  }) as typeof fetch;
  const t = compiled({
    steps: [
      dev({ type: 'email_otp', inbox: 'local', saveAs: 'a' }), act('Type a'),
      dev({ type: 'email_otp', inbox: 'local', saveAs: 'b' }), act('Type b'),
    ],
    secrets: ['a', 'b'],
    runtimeSecrets: ['a', 'b'],
  });
  const h = harness([typeSecret('a'), done(), typeSecret('b'), done()], t, { vault: new SecretVault({}) });
  const res = await runTest(h.input({ inboxes: { local: { provider: 'mailpit', url: 'http://mail.test' } }, inboxFetch: fakeFetch }));
  assert.equal(res.status, 'passed', JSON.stringify(res.steps.map((s) => s.message)));
  assert.deepEqual(h.driver.performed.filter((a) => a.type === 'input_text').map((a) => (a as { text: string }).text), ['111111', '222222']);
});
