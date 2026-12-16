import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDevicePool, type Driver } from '@apollo-run/devices';
import { CostMeter, LlmClient } from '@apollo-run/providers';
import { fakeFactory, type FakeStep } from '@apollo-run/providers/testing';
import { YamlSource, compileTestSource } from '@apollo-run/spec';
import { RunBudget } from './budget.js';
import { runTest, type ArtifactSink, type RoleDevice, type TestEvent } from './run-test.js';

/**
 * On-device multi-device test (appolo-ins.4). Skipped unless two Android devices are named:
 *   APOLLO_MULTI_ANDROID=emulator-5554,emulator-5556 npm test -w @apollo-run/runner
 * Naming the devices is consent to install the driver helpers on them (see the devices smoke test).
 *
 * The real device pool leases both emulators at once, and the lockstep runner drives each role's
 * device with the real Android driver. The planner is scripted (no model in CI), so the test
 * checks the runner and drivers, not a model: a launch on one role must not reach the other, text
 * read on alice's screen is asserted on bob's through `${memory.entry}`, and teardown checks both.
 * Both emulators show the same Settings entry, so this proves the read, the substitution and the
 * cross-device assertion, not that the value differs per device (unit tests cover that with fakes).
 * A step cannot pass outside the app under test, so closing Settings is the test's own cleanup.
 */
const serials = (process.env['APOLLO_MULTI_ANDROID'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const SETTINGS = 'com.android.settings';

const PLANNER = 'anthropic/fake-planner';
const GROUNDER = 'google/fake-grounder';
const reply = (decision: unknown): FakeStep => ({ text: JSON.stringify({ plan: '[→ step]', think: 'scripted', decision }) });
const act = (action: unknown) => reply({ status: 'act', action });
const done = () => reply({ status: 'done', reason: 'scripted' });

const YAML = `
name: two emulators share what one of them shows
devices:
  alice: {platform: android}
  bob: {platform: android}
steps:
  - {on: alice, do: "Open Settings"}
  - {on: alice, assert: {app_in_foreground: ${SETTINGS}}}
  - {on: bob, assert: {not_visible: "text:Network & internet"}}
  - {on: alice, remember: {as: entry, text_of: "text:Network & internet"}}
  - {on: bob, do: "Open Settings"}
  - {on: bob, assert: {visible: "\${memory.entry}"}}
teardown:
  - {on: alice, assert: {app_in_foreground: ${SETTINGS}}}
  - {on: bob, assert: {app_in_foreground: ${SETTINGS}}}
`;

test('multi-device: lockstep run with shared memory on two Android emulators', {
  skip: serials.length < 2 && 'set APOLLO_MULTI_ANDROID=<serial>,<serial>',
  timeout: 600_000,
}, async () => {
  const [compiled] = await compileTestSource(YamlSource.parse(YAML, 'tests/multi.yaml'), { testsDir: 'tests' });
  assert.ok(compiled?.devices, 'compiled as a multi-device test');

  const pool = createDevicePool({ helperInstall: { consent: true } });
  const listed = (await pool.list()).filter((d) => d.platform === 'android').map((d) => d.id);
  for (const s of serials.slice(0, 2)) assert.ok(listed.includes(s), `${s} is connected (listed: ${listed.join(', ')})`);

  let releaseFailures: unknown[] = [];
  // One named emulator per role, in role order, so a third connected device is never leased.
  const drivers = await pool.acquireMany(compiled.devices.map((d, i) => ({ platform: d.platform, id: serials[i] })));
  try {
    assert.equal(drivers.length, 2);
    const [alice, bob] = drivers as [Driver, Driver];
    assert.deepEqual(drivers.map((d) => d.device.id), serials.slice(0, 2), 'one named device per role');
    // Both start without Settings in the foreground, so each launch is visible on its own device.
    // (No Home press: on a freshly booted emulator UiAutomator's pressHome can report failure.)
    for (const d of drivers) await d.perform({ type: 'kill_app', appId: SETTINGS });
    // Warm-up: right after boot UiAutomation can return no screenshot for a while. Wait until each
    // device gives a stable frame, so a cold emulator is not mistaken for a runner failure.
    for (const d of drivers) {
      const until = Date.now() + 90_000;
      for (;;) {
        try {
          await d.waitForStable({ capMs: 5_000 });
          break;
        } catch (err) {
          if (Date.now() > until) throw err;
          await new Promise((r) => setTimeout(r, 2_000));
        }
      }
    }

    // Lockstep: steps run in file order, so the scripted replies follow it too.
    const launch = act({ type: 'launch_app', appId: SETTINGS });
    const fake = fakeFactory({ [PLANNER]: [launch, done(), launch, done()], [GROUNDER]: [] });
    const llm = (meter: CostMeter) => new LlmClient({
      config: { default: PLANNER, roles: { grounder: { model: GROUNDER } }, pricing: { [PLANNER]: { input: 0, output: 0 } } },
      env: {},
      meter,
      modelFactory: fake.factory,
      runtime: { sleep: async () => {}, random: () => 0.5, warn: () => {} },
    });
    const events: TestEvent[] = [];
    const sink: ArtifactSink = { onEvent: (e) => events.push(e), finish: () => {} };
    const role = (driver: Driver): RoleDevice => ({ driver, platform: 'android', appIds: [SETTINGS] });

    const budget = new RunBudget().startTest(compiled);
    const result = await runTest({
      test: compiled,
      driver: alice,
      devices: { alice: role(alice), bob: role(bob) },
      llm,
      budget,
      sink,
      platform: 'android',
      appIds: [SETTINGS],
      assertionTimeoutMs: 20_000,
    });

    assert.equal(result.status, 'passed', `${result.message}\n${JSON.stringify(result.steps.map((s) => [s.device, s.status, s.message]))}`);
    assert.deepEqual(result.steps.map((s) => s.device), ['alice', 'alice', 'bob', 'alice', 'bob', 'bob']);
    // The selector names the value itself, so reports mask it like the value (appolo-ins.5).
    assert.equal(result.steps[3]!.message, 'remembered entry (18 characters) from "text:${memory.entry}"');
    // Events sent before the read keep it: alice's Settings screen in step 1, and the remember
    // step's own step-start, whose selector is the test's text. Every event after that is masked.
    const readAt = events.findIndex((e) => e.type === 'step-start' && e.kind === 'remember');
    assert.ok(readAt > 0);
    const later = events.slice(readAt + 1);
    assert.ok(later.some((e) => e.type === 'agent' && e.event.type === 'observe'), 'bob\'s screens were observed after the read');
    const leaked = later.filter((e) => JSON.stringify(e).includes('Network & internet')).map((e) => e.type === 'agent' ? `agent:${e.event.type}` : e.type);
    assert.deepEqual(leaked, [], 'later events are masked');
    assert.ok(!JSON.stringify(result).includes('Network & internet'), 'the result is masked');
    assert.equal(result.teardown?.status, 'passed', result.teardown?.message);
    assert.ok(result.deviceSettled);
    const starts = events.filter((e) => e.type === 'step-start').map((e) => (e as { device?: string }).device);
    assert.deepEqual(starts.slice(0, 6), ['alice', 'alice', 'bob', 'alice', 'bob', 'bob']);
    assert.equal(fake.calls.length, 4, 'one planner turn per launch and per done');
  } finally {
    for (const d of drivers) await d.perform({ type: 'kill_app', appId: SETTINGS }).catch(() => {});
    const released = await Promise.allSettled(drivers.map((d) => pool.release(d)));
    releaseFailures = released.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
  }
  assert.deepEqual(releaseFailures, [], 'both leases release cleanly');
});
