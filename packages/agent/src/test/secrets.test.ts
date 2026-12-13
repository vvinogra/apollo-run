import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SecretVault } from '@appolo/spec';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation } from '@appolo/devices';
import { runFlashStep, SecretRedactor, type FlashEvent } from '../flash.js';
import { scrubEvents, secretsForStep } from '../secrets.js';
import { fakeLlm, node, observation, reply } from './support.js';

const PIN = '482913';
const OTHER = 'tok-other-999';
const vault = () => new SecretVault({ pin: PIN, other: OTHER });

/** A Driver whose screens come from a list (the last one repeats) and that records every action. */
class FakeDriver implements Driver {
  readonly device: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14' };
  readonly performed: DriverAction[] = [];
  private i = 0;
  constructor(private readonly screens: Observation[]) {}
  async observe(): Promise<Observation> { return this.screens[Math.min(this.i, this.screens.length - 1)]!; }
  async waitForStable(): Promise<StableObservation> { return { ...(await this.observe()), stable: true, waitedMs: 0, polls: 1 }; }
  async perform(action: DriverAction): Promise<void> { this.performed.push(action); this.i++; }
  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}
}

const base = { plan: '[→ step]', think: 'thinking' };
const act = (action: unknown) => reply({ ...base, decision: { status: 'act', action } });
const done = (reason: string) => reply({ ...base, decision: { status: 'done', reason } });

const pinField = () => node({ index: 7, role: 'android.widget.EditText', hint: 'PIN', editable: true, bounds: { x: 0, y: 400, width: 1080, height: 120 } });
const login = (): Observation => observation([pinField()]);
/** The field shows the typed PIN, and the app echoes it in a label, a hint, an id and the foreground app name. */
const typed = (): Observation => ({
  ...observation([
    node({ index: 7, role: 'android.widget.EditText', text: PIN, hint: `PIN ${PIN}`, editable: true, bounds: { x: 0, y: 400, width: 1080, height: 120 } }),
    node({ index: 8, role: 'android.widget.TextView', label: `Your PIN is ${PIN}`, id: `pin_${PIN}`, text: `other ${OTHER}`, bounds: { x: 0, y: 600, width: 1080, height: 100 } }),
  ]),
  foregroundApp: `com.example.app/${PIN}`,
});

test('secretsForStep resolves only the declared secrets and scrubs every vault value', () => {
  const { resolve, scrub } = secretsForStep(vault(), ['pin']);
  assert.equal(resolve('pin=${secrets.pin}'), `pin=${PIN}`);
  assert.throws(() => resolve('${secrets.other}'), /not referenced by this test/);
  assert.equal(scrub(`a ${PIN} b ${OTHER} c \${secrets.pin}`), 'a ${secrets.pin} b ${secrets.other} c ${secrets.pin}');
  assert.throws(() => secretsForStep(vault(), ['missing']), /unknown secret "missing"/);
});

test('the redactor keeps placeholder tokens whole', () => {
  const r = new SecretRedactor();
  r.note('${secrets.pin}', 'pin');
  assert.equal(r.redact('typed ${secrets.pin}: pin'), 'typed ${secrets.pin}: ***');
});

test('scrubEvents deep-scrubs a copy and leaves the original event and screenshot alone', () => {
  const obs = typed();
  const event: FlashEvent = { type: 'observe', observation: obs, hash: 'h' };
  const before = structuredClone(event);
  const got: FlashEvent[] = [];
  scrubEvents((e) => got.push(e), secretsForStep(vault(), ['pin']).scrub)!(event);
  assert.deepEqual(event, before, 'the original event was changed');
  const out = got[0]!;
  assert.ok(out.type === 'observe');
  assert.equal(out.observation.screenshot, obs.screenshot, 'the screenshot is passed through');
  assert.equal(out.observation.hierarchy[0]!.text, '${secrets.pin}');
  assert.equal(out.observation.foregroundApp, 'com.example.app/${secrets.pin}');
  assert.ok(!JSON.stringify(out).includes(PIN) && !JSON.stringify(out).includes(OTHER));

  const dropped: FlashEvent[] = [];
  scrubEvents((e) => dropped.push(e), (t) => t, { dropScreenshots: true })!(event);
  assert.ok(dropped[0]!.type === 'observe' && dropped[0]!.observation.screenshot.length === 0);
  assert.equal(obs.screenshot.length > 0, true);
  assert.equal(scrubEvents(undefined, (t) => t), undefined);
});

for (const profile of ['flash', 'pro'] as const) {
  test(`${profile}: with secrets, the driver types the resolved value and no event carries a secret`, async () => {
    const { llm, calls } = fakeLlm({
      planner: [
        // No index: the grounder locates the field, so a ground event carries a raw node.
        act({ type: 'input_text', text: '${secrets.pin}', target: { description: 'the PIN field' } }),
        act({ type: 'tap', target: { description: 'the PIN label' } }),
        done(`PIN ${PIN} accepted`),
      ],
      grounder: [
        reply({ reason: 'the field', result: { status: 'index', index: 7 } }),
        reply({ reason: `shows ${PIN}`, result: { status: 'index', index: 8 } }),
      ],
      verifier: [reply({ evidence: `the field shows ${PIN}`, verdict: 'pass', reason: 'PIN entered' })],
    });
    const screens = [login(), typed(), typed(), typed()];
    const pristine = structuredClone(screens);
    const driver = new FakeDriver(screens);
    const events: FlashEvent[] = [];
    const res = await runFlashStep({
      goal: 'Enter the PIN', driver, llm, signal: new AbortController().signal, maxActions: 5, profile,
      secrets: { vault: vault(), testSecrets: ['pin'] },
      onEvent: (e) => events.push(e),
    });
    assert.equal(res.status, 'passed', res.reason);
    assert.deepEqual(driver.performed.slice(0, 2), [{ type: 'tap', target: { x: 540, y: 460 } }, { type: 'input_text', text: PIN }]);
    assert.ok(events.some((e) => e.type === 'observe' && e.observation.hierarchy.some((n) => n.text === '${secrets.pin}')), 'the typed PIN on screen was not seen');
    assert.ok(events.some((e) => e.type === 'ground'));
    if (profile === 'pro') assert.ok(events.some((e) => e.type === 'validate'));
    const kept = JSON.stringify([res, events, calls.map((c) => c.options.prompt)]);
    assert.ok(!kept.includes(PIN) && !kept.includes(OTHER), 'a secret value reached an event, the result or a prompt');
    // Placeholders are kept in events and results.
    assert.ok(events.some((e) => e.type === 'act' && e.action.type === 'input_text' && e.action.text === '${secrets.pin}'));
    assert.deepEqual(res.actions.find((a) => a.action.type === 'input_text')!.action, { type: 'input_text', text: '${secrets.pin}' });
    // The driver's observations, which the loop shares with the events, were not changed.
    assert.deepEqual(screens, pristine);
  });
}

test('with secrets, a secret the test did not declare is never typed', async () => {
  const { llm } = fakeLlm({
    planner: [act({ type: 'input_text', text: '${secrets.other}', target: null }), done('gave up')],
  });
  const driver = new FakeDriver([login()]);
  const events: FlashEvent[] = [];
  const res = await runFlashStep({
    goal: 'Enter the PIN', driver, llm, signal: new AbortController().signal, maxActions: 3,
    secrets: { vault: vault(), testSecrets: ['pin'] },
    onEvent: (e) => events.push(e),
  });
  assert.equal(driver.performed.length, 0, 'the undeclared secret reached the driver');
  const failed = events.find((e) => e.type === 'action-failed');
  assert.ok(failed && failed.type === 'action-failed');
  assert.match(failed.error, /secret "other" is not referenced by this test/);
  assert.ok(!JSON.stringify([res, events]).includes(OTHER));
});

test('with secrets, a declared secret without a value rejects before the step starts', async () => {
  const { llm } = fakeLlm({});
  const driver = new FakeDriver([login()]);
  await assert.rejects(
    runFlashStep({ goal: 'x', driver, llm, signal: new AbortController().signal, maxActions: 1, secrets: { vault: vault(), testSecrets: ['nope'] } }),
    /unknown secret "nope"/,
  );
});
