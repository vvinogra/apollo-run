/** The planner is offered only the actions the leased device can do (Driver.unsupportedActions). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation } from '@apollo-run/devices';
import { runFlashStep } from '../flash.js';
import { PlannerDecision, plannerMessage, plannerSchema, plannerSystemPrompt } from '../planner.js';
import { fakeLlm, node, observation, promptOf, reply, signal } from '../testing/support.js';

const screen = observation([node({ index: 1, text: 'Hi' })]);
const base = { plan: 'p', think: 't' };
// `then` is what a batching turn's schema adds; the single-action schema ignores it.
const act = (action: unknown) => ({ ...base, decision: { status: 'act', action, then: { second: null, third: null, fourth: null } } });
const offline = { type: 'set_network', mode: 'offline' };

class IosSimulator implements Driver {
  readonly device: DeviceInfo = { id: 'sim', platform: 'ios', kind: 'simulator', name: 'iPhone', osVersion: '18' };
  readonly unsupportedActions = ['set_network'] as const;
  async observe(): Promise<Observation> { return screen; }
  async waitForStable(): Promise<StableObservation> { return { ...screen, stable: true, waitedMs: 0, polls: 1 }; }
  async perform(_action: DriverAction): Promise<void> {}
  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}
}

test('an action the device cannot do is in neither the catalog nor the reply schema', () => {
  const system = plannerSystemPrompt('ios', 1, ['set_network', 'biometric']);
  // Nowhere: not in the catalog, and not in the prompt's own text.
  assert.doesNotMatch(system, /set_network|biometric\b/);
  assert.match(system, /^\* `tap`/m);
  assert.match(plannerSystemPrompt('ios'), /^\* `set_network`/m, 'a driver that lists nothing gets every action');
  for (const batch of [1, 4]) {
    const schema = plannerSchema(batch, ['set_network']);
    assert.equal(schema.safeParse(act(offline)).success, false);
    assert.ok(schema.safeParse(act({ type: 'back' })).success);
    assert.ok(plannerSchema(batch).safeParse(act(offline)).success);
  }
  assert.ok(PlannerDecision.safeParse(act(offline)).success);
});

test('the policy lines do not say yes to what the device cannot do', () => {
  const policy = { appIds: ['com.example'], allowSetPermissions: true, allowDeviceSettings: true, allowBiometrics: true };
  const text = JSON.stringify(plannerMessage({ goal: 'g', observation: screen, policy, unsupported: ['set_network', 'set_permissions', 'biometric'] }));
  assert.match(text, /launch_app \/ kill_app: com\.example/);
  assert.match(text, /device settings \(rotate, set_location, set_appearance, set_locale\): yes/);
  assert.doesNotMatch(text, /set_network|set_permissions|biometric/);
});

test('a step on such a device asks the planner with the reduced list', async () => {
  const { llm, calls } = fakeLlm({ planner: [reply({ ...base, decision: { status: 'done', reason: 'Done.' } })] });
  const res = await runFlashStep({ goal: 'Look', driver: new IosSimulator(), llm, platform: 'ios', allow: { allowDeviceSettings: true }, signal: signal(), maxActions: 3 });
  assert.equal(res.status, 'passed', res.reason);
  const sent = promptOf(calls[0]!);
  assert.doesNotMatch(sent, /\* `set_network`/);
  assert.match(sent, /device settings \(rotate, set_location, set_appearance, set_locale\): yes/);
});

test('a device reached over the network is told not to go offline by hand either', () => {
  const sent = (platform: 'android' | 'ios', unsupported: ('set_network' | 'biometric')[]) =>
    JSON.stringify(plannerMessage({ goal: 'g', observation: screen, policy: {}, platform, unsupported }));
  assert.match(sent('android', ['set_network']), /network: this device is reached over the network[^\\]*Settings app[^\\]*answer failed/);
  // An Android device over USB can be switched, and an iOS one refuses the switch for another reason.
  assert.doesNotMatch(sent('android', ['biometric']), /reached over the network/);
  assert.doesNotMatch(sent('ios', ['set_network']), /reached over the network/);
});
