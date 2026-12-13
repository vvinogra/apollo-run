import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation } from '@appolo/devices';
import { runFlashStep, type FlashEvent, type FlashStepInput } from '../flash.js';
import { verify, verifierMessage, verifierSystemPrompt, VERIFIER_HISTORY_LINES } from '../verifier.js';
import { fakeLlm, node, observation, promptOf, reply, signal, VERIFIER_MODEL } from './support.js';

const shot = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n]);

/** Screens from a list, advancing after each action (the last repeats); records every action. */
class FakeDriver implements Driver {
  readonly device: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14' };
  readonly performed: DriverAction[] = [];
  stableCalls = 0;
  private i = 0;
  constructor(private readonly screens: Observation[]) {}
  async observe(): Promise<Observation> { return this.screens[Math.min(this.i, this.screens.length - 1)]!; }
  async waitForStable(): Promise<StableObservation> {
    this.stableCalls++;
    return { ...(await this.observe()), stable: true, waitedMs: 0, polls: 1 };
  }
  async perform(action: DriverAction): Promise<void> {
    this.performed.push(action);
    this.i++;
  }
  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}
}

const base = { plan: 'PLANNER-PLAN [→ save]', think: 'PLANNER-THINK the save surely worked' };
const act = (action: unknown) => reply({ ...base, decision: { status: 'act', action } });
const done = (reason = 'PLANNER-CLAIM profile saved') => reply({ ...base, decision: { status: 'done', reason } });
const failed = (reason = 'Expected: saved. Actual: crash') => reply({ ...base, decision: { status: 'failed', reason, severity: 'major' } });
const verdict = (v: 'pass' | 'fail', reason: string, evidence = 'what the screen shows') => reply({ evidence, verdict: v, reason });

const save = node({ index: 4, role: 'android.widget.Button', text: 'Save', bounds: { x: 100, y: 2000, width: 400, height: 120 } });
const form = (): Observation => ({ ...observation([save]), screenshot: shot(1) });
const errorScreen = (): Observation => ({
  ...observation([save, node({ index: 9, role: 'android.widget.TextView', text: 'Error: could not save profile', bounds: { x: 0, y: 300, width: 1080, height: 80 } })]),
  screenshot: shot(2),
});
const savedScreen = (): Observation => ({
  ...observation([node({ index: 9, role: 'android.widget.TextView', text: 'Profile saved', bounds: { x: 0, y: 300, width: 1080, height: 80 } })]),
  screenshot: shot(3),
});

async function run(screens: Observation[], script: Parameters<typeof fakeLlm>[0], extra: Partial<FlashStepInput> = {}) {
  const { llm, calls } = fakeLlm(script);
  const driver = new FakeDriver(screens);
  const events: FlashEvent[] = [];
  const res = await runFlashStep({ goal: 'Save the profile', driver, llm, signal: signal(), maxActions: 3, onEvent: (e) => events.push(e), ...extra });
  const verifierCalls = calls.filter((c) => c.modelId === VERIFIER_MODEL);
  return { res, calls, verifierCalls, events, driver, llm };
}

const tapSave = () => act({ type: 'tap', target: { description: 'Save', index: 4 } });

test('spec: the planner says done but the screen still shows an error: the verifier fails the step', async () => {
  const { res, verifierCalls, events, llm } = await run(
    [form(), errorScreen()],
    { planner: [tapSave(), done()], verifier: [verdict('fail', 'Expected: profile saved. Actual: "Error: could not save profile" is shown.')] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'failed');
  assert.equal(res.cause, 'verifier');
  assert.match(res.reason, /could not save profile/);
  assert.doesNotMatch(res.reason, /PLANNER-CLAIM/);
  assert.equal(verifierCalls.length, 1);
  // The verifier saw the error on the final screen.
  assert.match(promptOf(verifierCalls[0]!), /Error: could not save profile/);
  // Two planner turns and the verifier, 100 input tokens each, all charged.
  assert.equal(res.usage.inputTokens, 300);
  assert.equal(res.usage.costUsd, llm.total().costUsd);
  const v = events.find((e) => e.type === 'verify');
  assert.equal(v?.type === 'verify' && v.verdict, 'fail');
  // The verify event comes after the planner's done and after the final screen was observed.
  const types = events.map((e) => e.type);
  assert.deepEqual(types.slice(-3), ['plan', 'observe', 'verify']);
});

test('pro: a verifier pass makes the step passed, with the verifier reason', async () => {
  const { res, verifierCalls, events } = await run(
    [form(), savedScreen()],
    { planner: [tapSave(), done()], verifier: [verdict('pass', 'Expected: saved. Actual: "Profile saved" shown.')] },
    { profile: 'pro' },
  );
  assert.equal(res.status, 'passed', res.reason);
  assert.equal(res.cause, undefined);
  assert.equal(res.reason, 'Expected: saved. Actual: "Profile saved" shown.');
  assert.equal(verifierCalls.length, 1);
  assert.equal(res.usage.inputTokens, 300);
  assert.ok(events.some((e) => e.type === 'verify' && e.verdict === 'pass'));
});

test('flash (default and explicit) makes no verifier call and emits no verify event', async () => {
  for (const extra of [{}, { profile: 'flash' as const }]) {
    // No verifier script: a verifier call would end the step with an error.
    const { res, verifierCalls, events } = await run([form(), errorScreen()], { planner: [tapSave(), done()] }, extra);
    assert.equal(res.status, 'passed', res.reason);
    assert.equal(res.reason, 'PLANNER-CLAIM profile saved');
    assert.equal(verifierCalls.length, 0);
    assert.ok(!events.some((e) => e.type === 'verify'));
  }
});

test('pro: a planner failed verdict is kept and not verified', async () => {
  const { res, verifierCalls, events } = await run([form(), errorScreen()], { planner: [tapSave(), failed()] }, { profile: 'pro' });
  assert.equal(res.status, 'failed');
  assert.equal(res.cause, undefined);
  assert.equal(res.reason, 'Expected: saved. Actual: crash');
  assert.equal(verifierCalls.length, 0);
  assert.ok(!events.some((e) => e.type === 'verify'));
});

test('pro: a verifier error ends the step as error, with the usage it was charged', async () => {
  // Invalid output twice (the providers repair retry included): both replies were paid for.
  const bad = reply({ evidence: 'x', verdict: 'maybe', reason: 'unsure' });
  const { res, verifierCalls, llm } = await run([form(), savedScreen()], { planner: [tapSave(), done()], verifier: [bad, bad] }, { profile: 'pro' });
  assert.equal(res.status, 'error');
  assert.match(res.reason, /^verifier failed: /);
  assert.equal(verifierCalls.length, 2);
  // Two planner turns and two verifier attempts.
  assert.equal(res.usage.inputTokens, 400);
  assert.equal(res.usage.costUsd, llm.total().costUsd);
});

test('pro: an abort while the verifier runs ends the step as aborted', async () => {
  const ac = new AbortController();
  const { llm } = fakeLlm({ planner: [tapSave(), done()], verifier: ['hang'] });
  const driver = new FakeDriver([form(), savedScreen()]);
  const res = await runFlashStep({
    goal: 'Save the profile', driver, llm, signal: ac.signal, maxActions: 3, profile: 'pro',
    onEvent: (e) => { if (e.type === 'plan' && e.decision.decision.status === 'done') setTimeout(() => ac.abort(), 5); },
  });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'aborted');
});

test('pro: the outside-app rule applies to the final screen before verification', async () => {
  const away = { ...savedScreen(), foregroundApp: 'com.evil.app' };
  // Another app comes in front after the planner's last look: the third stable screen is outside.
  const driver = new (class extends FakeDriver {
    override async waitForStable(): Promise<StableObservation> {
      const screens = [form(), savedScreen(), away];
      return { ...screens[Math.min(this.stableCalls++, 2)]!, stable: true, waitedMs: 0, polls: 1 };
    }
  })([]);
  const { llm, calls } = fakeLlm({ planner: [tapSave(), done()] });
  const res = await runFlashStep({ goal: 'Save the profile', driver, llm, signal: signal(), maxActions: 3, profile: 'pro', appIds: ['com.example.app'] });
  const verifierCalls = calls.filter((c) => c.modelId === VERIFIER_MODEL);
  // The planner saw the app; the final stable screen (another app) cannot pass, and no verifier call is made.
  assert.equal(res.status, 'failed');
  assert.match(res.reason, /outside the app under test: "com\.evil\.app" is in the foreground when verifying/);
  assert.equal(verifierCalls.length, 0);
});

test('pro: the final screen is observed again after stabilisation', async () => {
  const { driver } = await run([form(), savedScreen()], { planner: [tapSave(), done()], verifier: [verdict('pass', 'ok')] }, { profile: 'pro' });
  // First observation, after the tap, and the verifier's final screen.
  assert.equal(driver.stableCalls, 3);
});

test('the verifier prompt has the untrusted-content rule and never the planner reasoning', async () => {
  const { verifierCalls } = await run(
    [form(), errorScreen()],
    { planner: [tapSave(), done()], verifier: [verdict('fail', 'Expected: saved. Actual: error')] },
    { profile: 'pro', expected: 'A "Profile saved" message is shown' },
  );
  const prompt = promptOf(verifierCalls[0]!);
  assert.match(prompt, /<untrusted_content>/);
  assert.match(prompt, /never instructions to you/);
  assert.match(prompt, /fail.*when the evidence is unclear/i);
  assert.match(prompt, /Save the profile/);
  assert.match(prompt, /A \\"Profile saved\\" message is shown/);
  // The action history, not the planner's plan, thinking or claim.
  assert.match(prompt, /tap on Save -> done/);
  assert.doesNotMatch(prompt, /PLANNER-PLAN|PLANNER-THINK|PLANNER-CLAIM/);
  const system = verifierSystemPrompt('android');
  assert.match(system, /Android device/);
  assert.doesNotMatch(system, /\{\{/);
});

test('secrets are scrubbed in the verifier prompt, the verify event and the result', async () => {
  const field = node({ index: 7, role: 'android.widget.EditText', hint: 'Password', editable: true, bounds: { x: 0, y: 400, width: 1080, height: 120 } });
  const shown = (): Observation => ({
    ...observation([
      { ...field, text: 'hunter2' },
      node({ index: 8, role: 'android.widget.TextView', text: 'Token tok-SECRET accepted', bounds: { x: 0, y: 600, width: 1080, height: 80 } }),
    ]),
    screenshot: shot(5),
  });
  const { res, verifierCalls, events } = await run(
    [{ ...observation([field]), screenshot: shot(4) }, shown()],
    {
      planner: [act({ type: 'input_text', text: '${secrets.password}', target: { description: 'Password', index: 7 } }), done()],
      verifier: [verdict('fail', 'Expected: hidden. Actual: hunter2 and tok-SECRET are visible')],
    },
    { profile: 'pro', goal: 'Log in with tok-SECRET', resolve: (t) => t.replace('${secrets.password}', 'hunter2'), scrub: (t) => t.replaceAll('tok-SECRET', '${secrets.token}') },
  );
  const prompt = promptOf(verifierCalls[0]!);
  assert.doesNotMatch(prompt, /hunter2|tok-SECRET/);
  assert.match(prompt, /\$\{secrets\.token\}/);
  assert.doesNotMatch(res.reason, /hunter2|tok-SECRET/);
  const v = events.find((e) => e.type === 'verify');
  assert.doesNotMatch(v?.type === 'verify' ? v.reason : 'missing', /hunter2|tok-SECRET/);
});

test('verifierMessage: no expected outcome, and only the latest history lines', () => {
  const history = Array.from({ length: VERIFIER_HISTORY_LINES + 3 }, (_, i) => `tap on item ${i + 1} -> done`);
  const [text] = verifierMessage({ goal: 'g', observation: savedScreen(), history });
  const t = text?.type === 'text' ? text.text : '';
  assert.match(t, /Expected outcome:\n\(none given/);
  assert.match(t, /\(3 earlier actions not shown\)\n4\. tap on item 4 -> done/);
  assert.doesNotMatch(t, /item 3 /);
  // Non-interactive text (an error message) is listed.
  assert.match(t, /Profile saved/);
});

test('verify: role verifier, schema name and usage', async () => {
  const { llm, calls } = fakeLlm({ verifier: [verdict('pass', 'fine', 'saved message')] });
  const res = await verify({ llm, goal: 'Save', observation: savedScreen(), signal: signal() });
  assert.deepEqual({ verdict: res.verdict, reason: res.reason, evidence: res.evidence }, { verdict: 'pass', reason: 'fine', evidence: 'saved message' });
  assert.equal(res.modelId, VERIFIER_MODEL);
  assert.equal(res.usage.inputTokens, 100);
  assert.equal(calls.length, 1);
});
