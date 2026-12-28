import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation, UiNode } from '@apollo-run/devices';
import { CostMeter, LlmClient } from '@apollo-run/providers';
import { fakeFactory, promptText, type FakeStep } from '@apollo-run/providers/testing';
import { MemoryReplayCache } from '@apollo-run/replay';
import { SecretVault, type CompiledTest, type ResolvedStep } from '@apollo-run/spec';
import { RunBudget, type Clock } from './budget.js';
import { runTest, type ArtifactSink, type RunTestInput, type TestEvent, type TestResult } from './run-test.js';
import { TestMemory, MemoryError } from './memory.js';
import { EVENTS_FILE, jsonlSink } from './sink.js';
import { driveClock } from './testing/drive-clock.js';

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
const tap = () => reply({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: 1 } } } });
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
const check = (a: Extract<ResolvedStep, { kind: 'assert' }>['assert'], device?: string): ResolvedStep => ({ kind: 'assert', assert: a, source, ...(device ? { device } : {}) });
const remember = (as: string, selector: string, device?: string): ResolvedStep => ({ kind: 'remember', as, selector, source, ...(device ? { device } : {}) });

function compiled(extra: Partial<CompiledTest>): CompiledTest {
  return {
    id: 't', name: 't', file: 'tests/t.yaml', relativePath: 't.yaml', tags: [], retries: 0,
    setup: [], steps: [], expected_state: [], teardown: [], secrets: [], ...extra,
  };
}
const TWO = [{ role: 'alice' }, { role: 'bob' }];

function harness(planner: FakeStep[], t: CompiledTest, opts: { clock?: Clock } = {}) {
  const run = new RunBudget(opts.clock ? { clock: opts.clock } : {});
  const budget = run.startTest(t);
  const { factory, calls } = llmFactory(planner);
  const alice = new FakeDriver('emulator-5554');
  const bob = new FakeDriver('SIM-1', 'ios');
  const events: TestEvent[] = [];
  const finished: TestResult[] = [];
  const sink: ArtifactSink = { onEvent: (e) => events.push(e), finish: (r) => { finished.push(r); } };
  const input = (more: Partial<RunTestInput> = {}): RunTestInput => ({
    test: t, driver: alice, devices: { alice: { driver: alice }, bob: { driver: bob } }, llm: factory, budget, sink,
    assertionTimeoutMs: 300, ...more,
  });
  return { budget, calls, alice, bob, events, finished, input };
}

test('lockstep: each step runs on its role\'s device, in file order; records and events name the device', async () => {
  const t = compiled({ devices: TWO, steps: [act('Send hi', 'alice'), act('Open chat', 'bob'), check({ visible: 'Next' }, 'bob'), act('Close', 'alice')] });
  const h = harness([tap(), done(), tap(), tap(), done(), done()], t);
  const r = await runTest(h.input());
  assert.equal(r.status, 'passed', r.message);
  assert.equal(h.alice.performed.length, 1);
  assert.equal(h.bob.performed.length, 2);
  assert.deepEqual(r.steps.map((s) => [s.device, s.status]), [['alice', 'passed'], ['bob', 'passed'], ['bob', 'passed'], ['alice', 'passed']]);
  const starts = h.events.filter((e) => e.type === 'step-start').map((e) => (e as { device?: string }).device);
  assert.deepEqual(starts, ['alice', 'bob', 'bob', 'alice']);
  assert.ok(r.deviceSettled);
});

test('a role without a device is an infra error and nothing runs on any device', async () => {
  const t = compiled({ devices: TWO, steps: [act('Send hi', 'alice')], teardown: [act('Log out', 'bob')] });
  const h = harness([tap(), done()], t);
  const r = await runTest(h.input({ devices: { alice: { driver: h.alice } } }));
  assert.equal(r.reason, 'infra');
  assert.match(r.message, /declares devices: \(alice, bob\) but has no device for bob/);
  assert.equal(r.steps.length, 0);
  assert.equal(r.teardown, undefined);
  assert.equal(h.alice.performed.length + h.alice.observed, 0);
  assert.equal(h.calls.length, 0);
  assert.equal(h.finished.length, 1);
  // Without any devices map at all, too.
  const h2 = harness([], t);
  assert.equal((await runTest(h2.input({ devices: undefined }))).reason, 'infra');
});

test('devices that leave every step out are an infra error, not a pass', async () => {
  const t = compiled({ devices: TWO, steps: [{ ...act('Send hi', 'alice'), platform: 'ios' }] });
  const h = harness([], t);
  const r = await runTest(h.input());
  assert.equal(r.reason, 'infra');
  assert.match(r.message, /no step is left to run on the devices it got/);
  assert.equal(h.alice.performed.length + h.alice.observed, 0);
  assert.equal(h.calls.length, 0);
});

test('shared memory: a value read on alice reaches bob\'s goal and assertion; nothing else is typed', async () => {
  const t = compiled({
    devices: TWO,
    steps: [
      remember('code', 'id:pair_code', 'alice'),
      act('Type ${memory.code} into the pairing field', 'bob'),
      check({ text_equals: { target: 'id:entered', value: '${memory.code}' } }, 'bob'),
    ],
    memory: ['code'],
  });
  const h = harness([done()], t);
  h.alice.screen = [node({ id: 'pair_code', text: ' 4821 ' })];
  h.bob.screen = [node({ id: 'entered', text: '4821' })];
  const r = await runTest(h.input());
  assert.equal(r.status, 'passed', r.message);
  assert.match(r.steps[0]!.message, /remembered code \(4 characters\) from "id:pair_code"/);
  assert.doesNotMatch(JSON.stringify(r.steps[0]), /4821/, 'the value stays out of the record');
  assert.equal(r.steps[0]!.kind, 'remember');
  assert.ok(promptText(h.calls[0]!).includes('Type 4821 into the pairing field'));
  assert.equal(r.steps[1]!.text, 'Type ${memory.code} into the pairing field', 'records keep the placeholder');
  assert.equal(h.alice.performed.length, 0, 'remember takes no action');
});

test('a remember that finds no element, several, or no text fails the test; teardown still runs', async () => {
  for (const [screen, why] of [
    [[node({ id: 'other', text: 'x' })], /"id:code" is not visible/],
    [[node({ id: 'code', text: 'a' }), node({ id: 'code', text: 'b' })], /ambiguous selector \(2 matches\)/],
    [[node({ id: 'code' })], /"id:code" has no text/],
  ] as const) {
    const t = compiled({ devices: TWO, steps: [remember('code', 'id:code', 'alice'), act('Use ${memory.code}', 'bob')], teardown: [act('Log out', 'bob')], memory: ['code'] });
    const h = harness([done()], t);
    h.alice.screen = [...screen];
    const r = await runTest(h.input());
    assert.equal(r.status, 'failed');
    assert.match(r.message, /step 1 \(remember code: text of id:code\): remember code: /);
    assert.match(r.message, why);
    assert.equal(r.steps.length, 1);
    assert.equal(r.teardown?.status, 'passed', 'teardown on bob ran');
  }
});

test('screen text that holds "${" is never remembered, so it cannot become a secret placeholder', async () => {
  const vault = new SecretVault({ api_key: 'k-123' });
  const t = compiled({ steps: [remember('v', 'id:v'), act('Type ${memory.v}')], memory: ['v'], secrets: ['api_key'] });
  const h = harness([tap(), done()], t);
  h.alice.screen = [node({ id: 'v', text: '${secrets.api_key}' })];
  const r = await runTest(h.input({ devices: undefined, vault }));
  assert.equal(r.status, 'failed');
  assert.match(r.message, /contains "\$\{", which is not allowed/);
  assert.equal(h.calls.length, 0);
  assert.equal(h.alice.performed.length, 0);
});

test('a value that joins the text next to it into a placeholder fails the step before the agent sees it', async () => {
  const t = compiled({ steps: [remember('d', 'id:d'), act('Type ${memory.d}{secrets.api_key}')], memory: ['d'], secrets: ['api_key'] });
  const h = harness([tap(), done()], t);
  h.alice.screen = [node({ id: 'd', text: 'US$' })];
  const r = await runTest(h.input({ devices: undefined }));
  assert.equal(r.status, 'failed');
  assert.match(r.message, /joins the text next to it into \$\{secrets\.…\}/);
  assert.equal(h.calls.length, 0);
});

test('teardown using a value whose remember never ran fails that teardown step; the verdict stays', async () => {
  const t = compiled({
    devices: TWO,
    steps: [check({ visible: 'Missing' }, 'alice'), remember('code', 'id:code', 'alice')],
    teardown: [act('Forget ${memory.code}', 'bob')],
    memory: ['code'],
  });
  const h = harness([], t);
  const r = await runTest(h.input());
  assert.equal(r.status, 'failed');
  assert.equal(r.cause, 'assertion');
  assert.equal(r.teardown?.status, 'failed');
  assert.match(r.teardown!.message, /memory "code" was not set \(the step that remembers it did not run\)/);
  assert.equal(h.calls.length, 0);
});

test('a hung call on bob after a timeout: deviceSettled is false for the test', async () => {
  const clock = new FakeClock();
  const t = compiled({ devices: TWO, timeout_s: 5, steps: [act('Tap', 'alice'), act('Tap', 'bob')] });
  const h = harness([tap(), done(), tap()], t, { clock });
  h.bob.hang = true;
  const pending = runTest(h.input({ graceMs: 20 }));
  await new Promise((r) => setImmediate(r));
  const r = await driveClock(clock, (async () => { clock.advance(5_000); return pending; })(), 20);
  assert.equal(r.reason, 'timeout');
  assert.equal(r.deviceSettled, false);
  assert.equal(r.steps.at(-1)!.device, 'bob');
});

test('the replay cache is neither read nor written for a multi-device test or a test with memory', async () => {
  for (const t of [
    compiled({ devices: TWO, steps: [act('Tap', 'alice'), act('Tap', 'bob')] }),
    compiled({ steps: [remember('n', 'text:Next'), act('Tap ${memory.n}')], memory: ['n'] }),
    compiled({ steps: [remember('n', 'text:Next'), act('Type ${memory.n}')], memory: ['n'] }),
  ]) {
    const store = new MemoryReplayCache({ warn: () => {} });
    let reads = 0;
    const get = store.get.bind(store);
    store.get = (...a: Parameters<typeof store.get>) => { reads++; return get(...a); };
    // The third case types the remembered value: nothing of it may reach the cache.
    const typeNext = reply({ ...base, decision: { status: 'act', action: { type: 'input_text', text: 'Next' } } });
    const h = harness(t.steps[1]?.kind === 'action' && t.steps[1].text.startsWith('Type') ? [typeNext, done()] : [tap(), done(), tap(), done()], t);
    const r = await runTest(h.input({ cache: { store, appVersion: '1' }, ...(t.devices ? {} : { devices: undefined }) }));
    assert.equal(r.status, 'passed', r.message);
    assert.equal(r.cache, undefined);
    if (t.steps[1]?.kind === 'action' && t.steps[1].text.startsWith('Type')) {
      assert.deepEqual(r.steps[1]!.result?.actions.map((a) => a.action), [{ type: 'input_text', text: '${memory.n}' }], 'the record keeps the placeholder');
    }
    assert.equal(reads, 0);
    assert.equal(store.raw.size, 0, 'nothing recorded');
  }
});

test('each role gets its own app ids; the check-only step runs on the default role', async () => {
  const t = compiled({ devices: TWO, steps: [check({ visible: 'Next' }, 'bob')], expected_state: [act('Alice sees the chat')] });
  const h = harness([done()], t);
  const devices = { alice: { driver: h.alice, appIds: ['com.example.app'] }, bob: { driver: h.bob, platform: 'ios' as const, appIds: ['com.b'] } };
  const r = await runTest(h.input({ devices }));
  assert.equal(r.status, 'passed', r.message);
  assert.equal(r.steps.at(-1)!.device, 'alice');
  // Bob's step is judged against bob's app ids, not alice's.
  const t2 = compiled({ devices: TWO, steps: [act('Open chat', 'bob')], stay_in_app: true });
  const h2 = harness([done()], t2);
  const r2 = await runTest(h2.input({ devices: { alice: { driver: h2.alice, appIds: ['com.example.app'] }, bob: { driver: h2.bob, appIds: ['com.b'] } } }));
  assert.equal(r2.status, 'failed');
  assert.match(r2.message, /allowed: com\.b/);
});

test('stay_in_app holds with platform-limited steps and for the check after a last assert; without it that check is told another app is in front', async () => {
  // The screen's app is com.example.app; the app under test is another one, as after it closed.
  const outcome = async (stay: boolean) => {
    const t = compiled({
      steps: [{ ...act('Only on iOS'), platform: 'ios' }, check({ visible: 'Next' })], expected_state: [act('The order is saved')],
      teardown: [check({ visible: 'Next' })], ...(stay ? { stay_in_app: true } : {}),
    });
    const h = harness([done()], t);
    const r = await runTest(h.input({ devices: undefined, platform: 'android', appIds: ['com.b'] }));
    return { r, prompt: promptText(h.calls[0]!), calls: h.calls.length };
  };
  const stays = await outcome(true);
  assert.equal(stays.r.status, 'failed');
  assert.match(stays.r.message, /cannot pass while outside the app under test/);
  assert.equal(stays.r.teardown?.status, 'passed');
  const free = await outcome(false);
  assert.equal(free.r.status, 'passed', free.r.message);
  assert.equal(free.calls, 1, 'the iOS step did not run');
  assert.ok(free.prompt.replaceAll('\\', '').includes('"com.example.app" is in the foreground, not the app under test (com.b)'));
});

test('a step is told to answer a prompt it opened only when what follows on its device, before the next agent, would not hold', async () => {
  const LINE = 'with nobody to answer it';
  // The tap brings another app in front; the screen under it keeps its elements.
  const told = async (over: Parameters<typeof compiled>[0], replies = [tap(), done(), done()]) => {
    const h = harness(replies, compiled(over));
    const perform = h.alice.perform.bind(h.alice);
    const observe = h.alice.observe.bind(h.alice);
    let away = false;
    h.alice.perform = async (a) => { await perform(a); away = true; };
    h.alice.observe = async (...a) => ({ ...await observe(...a), ...(away ? { foregroundApp: 'com.android.permissioncontroller' } : {}) });
    await runTest(h.input({ ...(over.devices ? { devices: { alice: { driver: h.alice, appIds: ['com.example.app'] }, bob: { driver: h.bob } } } : { devices: undefined }), appIds: ['com.example.app'] }));
    const prompts = h.calls.map(promptText);
    assert.ok(prompts[1]!.includes('com.android.permissioncontroller'), prompts[1]);
    assert.ok(!prompts.some((p) => p.includes('Camera ready')), 'the model is not told what is asserted');
    return prompts[1]!.includes(LINE);
  };
  const photo = act('Tap Take photo');
  assert.equal(await told({ steps: [photo, check({ visible: 'Camera ready' })] }), true);
  assert.equal(await told({ steps: [photo, remember('n', 'id:Camera ready')], memory: ['n'] }), true);
  assert.equal(await told({ steps: [photo, check({ visible: 'Next' })] }), false, 'the check is about what is on the screen');
  assert.equal(await told({ steps: [photo] }), false);
  assert.equal(await told({ steps: [photo, act('Tap Deny'), check({ visible: 'Camera ready' })] }), false, 'the next step can answer it');
  assert.equal(await told({ steps: [photo, check({ visible: 'Next' })], expected_state: [act('The photo is shown')] }), true, 'the check-only step');
  const alice = act('Tap Take photo', 'alice');
  assert.equal(await told({ devices: TWO, steps: [alice, act('Open chat', 'bob'), { ...check({ visible: 'Camera ready' }), device: 'alice' }] }), true);
  assert.equal(await told({ devices: TWO, steps: [alice, { ...check({ visible: 'Camera ready' }), device: 'bob' }] }), false);
});

test('memory is filled into the expected text: flash\'s appended check, pro\'s verifier, and the check-only step', async () => {
  for (const profile of ['flash', 'pro'] as const) {
    const t = compiled({ steps: [remember('n', 'id:n'), act('Open the order')], expected_state: [act('Order ${memory.n} is shown')], memory: ['n'] });
    const h = harness(profile === 'pro' ? [done(), reply({ verdict: 'pass', reason: 'shown', evidence: 'A-17' })] : [done()], t);
    h.alice.screen = [node({ id: 'n', text: 'A-17' })];
    const r = await runTest(h.input({ devices: undefined, profile }));
    const prompts = h.calls.map(promptText).join('\n');
    assert.ok(prompts.includes('Order A-17 is shown'), `${profile}: ${r.message}`);
    assert.ok(!prompts.includes('${memory.n}'), profile);
  }
  const t = compiled({ steps: [remember('n', 'id:n')], expected_state: [act('Order ${memory.n} is shown')], memory: ['n'] });
  const h = harness([done()], t);
  h.alice.screen = [node({ id: 'n', text: 'A-17' })];
  const r = await runTest(h.input({ devices: undefined }));
  assert.equal(r.status, 'passed', r.message);
  assert.ok(promptText(h.calls[0]!).includes('Verify (observe only): Order A-17 is shown'));
});

test('a role on another platform does not inherit the run\'s app ids', async () => {
  const t = compiled({ devices: TWO, steps: [act('Open chat', 'bob')] });
  const h = harness([done()], t);
  // alice is android (the run's platform); bob is iOS with no app ids of its own: no app check for bob.
  const r = await runTest(h.input({ appIds: ['com.android.only'], devices: { alice: { driver: h.alice }, bob: { driver: h.bob } } }));
  assert.equal(r.status, 'passed', r.message);
});

test('TestMemory: fills values once, reports unset names, catches joins', () => {
  const m = new TestMemory();
  m.set('a', '${x');
  assert.throws(() => m.fill('${memory.b}'), MemoryError);
  m.set('b', '$');
  assert.equal(m.fill('no refs'), 'no refs');
  assert.throws(() => m.fill('${memory.b}{params.p}'), /joins the text next to it/);
  m.set('c', 'v');
  assert.equal(m.fill('${memory.c}-${memory.c} ${secrets.k}'), 'v-v ${secrets.k}');
});

test('TestMemory.redact masks every stored value, longest first, and keeps placeholder tokens whole', () => {
  const m = new TestMemory();
  assert.equal(m.redact('nothing stored 4821'), 'nothing stored 4821');
  m.set('code', '4821');
  m.set('long', '4821-77');
  m.set('tiny', 'ab');
  assert.equal(m.redact('typed 4821-77, then 4821; ab stays'), 'typed ${memory.long}, then ${memory.code}; ab stays');
  m.set('word', 'code');
  assert.equal(m.redact('${memory.code} and code'), '${memory.code} and ${memory.word}');
  m.set('code', '9930');
  assert.equal(m.redact('old 4821 new 9930'), 'old ${memory.code} new ${memory.code}', 'a replaced value stays masked');
  m.set('accent', 'Café');
  assert.equal(m.redact('Café and Café'), '${memory.accent} and ${memory.accent}', 'NFC and NFD forms');
  m.set('dollar', 'US$');
  assert.equal(m.redact('US${memory.code} and US$ 5'), 'US${memory.code} and ${memory.dollar} 5', 'a value ending in $ leaves a token after it whole');
  m.set('re', 'a.b*');
  assert.equal(m.redact('a.b* axb'), '${memory.re} axb', 'regex characters are literal');
});

test('remembered values never reach the result, the records or any event, with or without a vault', async () => {
  const CODE = '4821-77';
  for (const withVault of [false, true]) {
    const vault = new SecretVault({ api_key: 'k-123456' });
    const t = compiled({
      devices: TWO,
      steps: [
        remember('code', 'id:pair_code', 'alice'),
        act('Type ${memory.code} into the pairing field', 'bob'),
        check({ text_equals: { target: 'id:entered', value: '${memory.code}' } }, 'bob'),
      ],
      teardown: [act('Log out', 'alice')],
      memory: ['code'],
    });
    const typeIt = reply({ ...base, decision: { status: 'act', action: { type: 'input_text', text: CODE } } });
    const doneSaying = (why: string) => reply({ ...base, decision: { status: 'done', reason: why } });
    const h = harness([typeIt, doneSaying(`typed ${CODE}`), doneSaying(`logged out, ${CODE} was shown`)], t);
    h.alice.screen = [node({ id: 'pair_code', text: ` ${CODE} ` })];
    // bob shows the code in a hint and a wrong value in the field: the assertion fails with a diff.
    h.bob.screen = [node({ id: 'hint', text: `Enter ${CODE}` }), node({ id: 'entered', text: '5555-00' })];
    const r = await runTest(h.input(withVault ? { vault } : {}));
    assert.equal(r.status, 'failed', r.message);
    assert.match(r.message, /step 3/);
    assert.equal(r.steps[2]!.assertion?.diff?.expected, 'text "${memory.code}"');
    assert.equal(r.teardown?.status, 'passed');
    assert.ok(promptText(h.calls[0]!).includes(`Type ${CODE} into the pairing field`), 'the model still sees the value');
    const reported = JSON.stringify({ r, events: h.events, finished: h.finished });
    assert.ok(!reported.includes(CODE), `withVault=${withVault}: ${reported.match(/.{60}4821-77.{20}/)?.[0]}`);
    assert.ok(reported.includes('5555-00'), 'other screen text is still shown');
    assert.ok(reported.includes('typed ${memory.code}'), 'reasons keep a placeholder');
    assert.ok(h.events.some((e) => e.type === 'agent' && e.event.type === 'observe'), 'observe events were checked');
  }
});

test('a value on screen before its remember step reads it is masked in the final result; ids, hashes and models are not garbled', async () => {
  const CODE = 'XK-123$';
  const t = compiled({
    steps: [act('Open the pairing screen'), remember('code', 'id:pair_code'), check({ visible: 'text:${memory.code} again' })],
    memory: ['code'],
  });
  const h = harness([tap(), reply({ ...base, decision: { status: 'done', reason: `pairing code ${CODE} is shown` } })], t);
  h.alice.screen = [node({ id: 'pair_code', text: CODE })];
  const r = await runTest(h.input({ devices: undefined }));
  assert.equal(r.status, 'failed', r.message);
  const reported = JSON.stringify({ r, finished: h.finished });
  assert.ok(!reported.includes(CODE), reported.match(/.{40}XK-123.{20}/)?.[0]);
  assert.equal(r.steps[0]!.result?.reason, 'pairing code ${memory.code} is shown', 'masked after the fact');
  assert.match(r.steps[2]!.message, /\$\{memory\.code\} again/);
  // Events sent before the read keep what was on screen then (documented); from the read on they are masked.
  const readAt = h.events.findIndex((e) => e.type === 'step-start' && e.kind === 'remember');
  assert.ok(readAt > 0);
  assert.ok(JSON.stringify(h.events.slice(0, readAt)).includes(CODE), 'the earlier step\'s events were sent before the value was known');
  assert.ok(!JSON.stringify(h.events.slice(readAt)).includes(CODE), 'later events are masked');

  // A short value that is part of the model id ('ake' in 'fake-planner') leaves model ids (and hashes) alone.
  const t2 = compiled({ steps: [remember('n', 'id:n'), act('Tap ${memory.n}')], memory: ['n'] });
  const h2 = harness([tap(), done()], t2);
  h2.alice.screen = [node({ id: 'n', text: 'ake' })];
  const r2 = await runTest(h2.input({ devices: undefined }));
  assert.equal(r2.status, 'passed', r2.message);
  const plan = h2.events.find((e) => e.type === 'agent' && e.event.type === 'plan');
  assert.ok(plan && plan.type === 'agent' && plan.event.type === 'plan' && plan.event.modelId.includes('fake-planner'), 'modelId kept');
  const reported2 = JSON.stringify({ r2, events: h2.events });
  assert.ok(reported2.includes('${memory.n}'), 'the value is masked where it is text');
  assert.ok(!/"(hash|before|after|modelId)":"[^"]*\$\{memory/.test(reported2), 'hashes and model ids kept');
});

test('a remember whose selector is the value it reads: step-end and the record mask it', async () => {
  const t = compiled({ steps: [remember('v', 'text:Pair 4821')], memory: ['v'] });
  const h = harness([], t);
  h.alice.screen = [node({ text: 'Pair 4821' })];
  const r = await runTest(h.input({ devices: undefined }));
  assert.equal(r.status, 'passed', r.message);
  assert.equal(r.steps[0]!.text, 'remember v: text of text:${memory.v}');
  const end = h.events.find((e) => e.type === 'step-end');
  assert.ok(end && !JSON.stringify(end).includes('Pair 4821'));
});

// ---- Saved events: values shown before their remember step (appolo-gqi.6) ----

type Line = { type: string; index?: number; event?: { type: string; observation?: { screenshot: { file?: string; omitted?: string; bytes?: number } } }; memoryMasked?: boolean | string[] };

async function savedEvents(dir: string): Promise<{ raw: string; lines: Line[]; observes: Line[] }> {
  const raw = await readFile(path.join(dir, EVENTS_FILE), 'utf8');
  const lines = raw.trim().split('\n').map((l) => JSON.parse(l) as Line);
  return { raw, lines, observes: lines.filter((l) => l.type === 'agent' && l.event?.type === 'observe') };
}

async function tempDir(t: { after(fn: () => Promise<void>): void }): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-saved-events-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('saved events: a value shown in step 1 and remembered in step 2 is gone from events.jsonl after finish; that screen\'s screenshots are withheld', async (t) => {
  const dir = await tempDir(t);
  const CODE = '482913';
  const tc = compiled({ steps: [act('Open the pairing screen'), remember('code', 'id:pair_code'), act('Type ${memory.code} into the field')], memory: ['code'] });
  const h = harness([tap(), reply({ ...base, decision: { status: 'done', reason: `the code ${CODE} is shown` } }), tap(), done()], tc);
  h.alice.screen = [node({ id: 'pair_code', text: CODE }), node({ index: 2, id: 'next', text: 'Next' })];
  const warnings: string[] = [];
  const sink = jsonlSink(dir, { warn: (m) => warnings.push(m) });
  const r = await runTest(h.input({ devices: undefined, sink }));
  assert.equal(r.status, 'passed', r.message);
  assert.deepEqual(warnings, []);

  const { raw, lines, observes } = await savedEvents(dir);
  assert.ok(!raw.includes(CODE), raw.match(/.{60}482913.{20}/)?.[0]);
  assert.ok(raw.includes('the code ${memory.code} is shown'), 'the model\'s reasoning before the read is masked');
  assert.equal(lines.at(-1)?.type, 'result');
  assert.deepEqual(lines.at(-1)?.memoryMasked, ['code'], 'masked for its one key, named, never its value');
  // Step 1's screens showed the value as text: their screenshots are withheld. Step 3's hierarchy
  // was already masked when it was sent: kept, as before.
  const before = observes.filter((o) => o.index === 0).map((o) => o.event!.observation!.screenshot);
  const after = observes.filter((o) => o.index === 2).map((o) => o.event!.observation!.screenshot);
  assert.ok(before.length > 0 && after.length > 0);
  assert.ok(before.every((s) => s.omitted === 'memory' && s.bytes === 5 && s.file === undefined), JSON.stringify(before));
  assert.ok(after.every((s) => typeof s.file === 'string'), JSON.stringify(after));
  const onDisk = (await readdir(dir)).filter((n) => n.startsWith('screenshot-')).sort();
  assert.deepEqual(onDisk, after.map((s) => s.file).sort(), 'the withheld files are deleted');
  assert.deepEqual(sink.artifacts!().filter((f) => f.includes('screenshot-')).map((f) => path.basename(f)).sort(), onDisk, 'and not listed');
  assert.ok(!(await readdir(dir)).some((n) => n.endsWith('.part')), 'no temp file is left');
  // Ids, hashes and file names are kept: the file still parses as it did.
  assert.ok(lines.every((l) => typeof l.type === 'string' && !l.type.includes('${')));
});

test('saved events, multi-device: a value bob showed before alice remembered it is masked in every line, on both devices', async (t) => {
  const dir = await tempDir(t);
  const CODE = 'PAIR-7731';
  const tc = compiled({
    devices: TWO,
    steps: [act('Show the pairing code', 'bob'), act('Open the pairing screen', 'alice'), remember('code', 'id:pair_code', 'alice'), act('Type ${memory.code}', 'bob')],
    memory: ['code'],
  });
  const h = harness([done(), done(), tap(), done()], tc);
  h.bob.screen = [node({ id: 'shown', text: `Code: ${CODE}` })];
  h.alice.screen = [node({ id: 'pair_code', text: CODE })];
  const sink = jsonlSink(dir);
  const r = await runTest(h.input({ sink }));
  assert.equal(r.status, 'passed', r.message);
  const { raw, observes } = await savedEvents(dir);
  assert.ok(!raw.includes(CODE), raw.match(/.{60}PAIR-7731.{20}/)?.[0]);
  const shotsOf = (index: number) => observes.filter((o) => o.index === index).map((o) => o.event!.observation!.screenshot);
  for (const index of [0, 1]) assert.ok(shotsOf(index).length > 0 && shotsOf(index).every((s) => s.omitted === 'memory'), `step ${index}: ${JSON.stringify(shotsOf(index))}`);
  assert.ok(shotsOf(3).every((s) => typeof s.file === 'string'), 'bob\'s screens after the read are kept');
  assert.ok(raw.includes('Code: ${memory.code}'));
});

test('saved events: no memory, no rewrite; a crash before finish leaves the old file; a failed rewrite is a warning that keeps it', async (t) => {
  const dir = await tempDir(t);
  const CODE = '482913';
  const observe = (n: number): TestEvent => ({
    type: 'agent', index: 0,
    event: { type: 'observe', hash: 'h', observation: { screenshot: shot(n), hierarchy: [node({ text: CODE })], foregroundApp: 'com.example.app', takenAt: 0 } },
  });
  const result = { testId: 't', status: 'passed' } as unknown as TestResult;
  const redactMemory = (text: string): string => text.replaceAll(CODE, '${memory.code}');

  // No memory: finish stays synchronous and the file is as written.
  const plain = jsonlSink(path.join(dir, 'plain'));
  plain.onEvent!(observe(1));
  assert.equal(plain.finish(result), undefined);
  assert.ok((await readFile(path.join(dir, 'plain', EVENTS_FILE), 'utf8')).includes(CODE));

  // A process that exits before finish (or while rewriting) leaves events.jsonl as it was written:
  // the documented residual. A half-written copy is deleted when a sink is next created there.
  const crashed = path.join(dir, 'crashed');
  jsonlSink(crashed).onEvent!(observe(1));
  assert.ok((await readFile(path.join(crashed, EVENTS_FILE), 'utf8')).includes(CODE));
  await writeFile(path.join(crashed, '.events.jsonl.part'), 'half');
  jsonlSink(crashed);
  assert.equal(existsSync(path.join(crashed, '.events.jsonl.part')), false);

  // A rewrite that cannot be written is a warning; the file and its screenshot stay as they were.
  const failing = path.join(dir, 'failing');
  const warnings: string[] = [];
  const sink = jsonlSink(failing, { warn: (m) => warnings.push(m) });
  sink.onEvent!(observe(1));
  await mkdir(path.join(failing, '.events.jsonl.part'));
  await sink.finish(result, { redactMemory });
  // (The directory in the way of the copy cannot be deleted either: a second warning.)
  assert.ok(warnings.some((w) => /events\.jsonl could not be rewritten with the remembered values masked/.test(w)), JSON.stringify(warnings));
  const kept = await readFile(path.join(failing, EVENTS_FILE), 'utf8');
  assert.ok(kept.includes(CODE) && kept.includes('"file":"screenshot-0001.png"'));
  assert.equal(existsSync(path.join(failing, 'screenshot-0001.png')), true);

  // The same events with a working rewrite: masked, the screenshot withheld.
  const ok = path.join(dir, 'ok');
  const fine = jsonlSink(ok);
  fine.onEvent!(observe(1));
  fine.onEvent!({ type: 'agent', index: 1, event: { type: 'observe', hash: 'h', observation: { screenshot: shot(2), hierarchy: [node({ text: 'Next' })], foregroundApp: 'com.example.app', takenAt: 0 } } });
  await fine.finish(result, { redactMemory });
  const { raw, observes } = await savedEvents(ok);
  assert.ok(!raw.includes(CODE));
  assert.deepEqual(observes.map((o) => o.event!.observation!.screenshot), [{ omitted: 'memory', bytes: 5 }, { file: 'screenshot-0002.png', bytes: 5 }]);
  assert.deepEqual((await readdir(ok)).sort(), [EVENTS_FILE, 'screenshot-0002.png']);
});

test('a remember selector may name a secret, as an assert selector may', async () => {
  const vault = new SecretVault({ who: 'alice@example.com' });
  const t = compiled({
    steps: [remember('name', '${secrets.who}'), act('Open the profile')],
    memory: ['name'],
    secrets: ['who'],
  });
  const h = harness([done()], t);
  h.alice.screen = [node({ text: 'alice@example.com' })];
  const r = await runTest(h.input({ devices: undefined, vault }));
  assert.equal(r.status, 'passed', r.message);
  assert.match(r.steps[0]!.message, /remembered name \(17 characters\) from "\$\{secrets\.who\}"/);
  const seen = JSON.stringify({ result: r, events: h.events });
  assert.ok(!seen.includes('alice@example.com'), 'the secret value stays out of the records and events');
});
