import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { compileTestFile, type CompiledTest, type ResolvedStep } from './compile.js';
import { emptyEnv } from './env.js';
import { SpecError } from './errors.js';
import { filterTests, planRun } from './suite.js';
import { makeTree, yaml } from './test-helpers.js';
import { workspaceAt } from './workspace.js';

const show = (s: ResolvedStep): string => `${s.device ?? '-'}: ${s.kind === 'action' ? s.text : s.kind === 'assert' ? JSON.stringify(s.assert) : s.kind === 'remember' ? `remember ${s.as} = ${s.selector}` : `device ${JSON.stringify(s.action)}`}`;

async function compile(files: Record<string, string>): Promise<CompiledTest[]> {
  const root = await makeTree(files);
  return compileTestFile(path.join(root, '.appolo/tests/t.yaml'), { workspace: workspaceAt(root), env: emptyEnv() });
}

async function compileError(files: Record<string, string>): Promise<string> {
  const err = await compile(files).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError, String(err));
  return err.message;
}

const TWO = ['devices:', '  alice: { platform: android }', '  bob: {}'];

test('devices: steps without on: run on the first role; on: picks a role', async () => {
  const [tc] = await compile({
    '.appolo/tests/t.yaml': yaml(
      'name: Chat',
      ...TWO,
      'setup: [Open the app]',
      'steps:',
      '  - Send "hi" to Bob',
      '  - { on: bob, do: Open the chat with Alice }',
      '  - { on: bob, assert: { visible: hi } }',
      '  - { do: Close the chat }',
      'expected_state:',
      '  - Bob sees hi',
      '  - { on: bob, assert: { visible: hi } }',
      'teardown: [{ on: bob, do: Log out }]',
    ),
  });
  assert.deepEqual(tc!.devices, [{ role: 'alice', platform: 'android' }, { role: 'bob' }]);
  assert.deepEqual(tc!.setup.map(show), ['alice: Open the app']);
  assert.deepEqual(tc!.steps.map(show), [
    'alice: Send "hi" to Bob',
    'bob: Open the chat with Alice',
    'bob: {"visible":"hi"}',
    'alice: Close the chat',
  ]);
  assert.deepEqual(tc!.expected_state.map(show), ['alice: Bob sees hi', 'bob: {"visible":"hi"}']);
  assert.deepEqual(tc!.teardown.map(show), ['bob: Log out']);
});

test('a one-device test compiles as before: no devices, no device on steps; {do} is a plain step', async () => {
  const [tc] = await compile({ '.appolo/tests/t.yaml': yaml('name: One', 'steps: [Tap A, { do: Tap B }, { assert: { visible: B } }]') });
  assert.equal(tc!.devices, undefined);
  assert.equal('devices' in tc!, false);
  assert.deepEqual(tc!.steps.map(show), ['-: Tap A', '-: Tap B', '-: {"visible":"B"}']);
  assert.ok(tc!.steps.every((s) => !('device' in s)));
});

test('a flow called on: a role runs there; a step inside with its own on: keeps it; nested flows inherit', async () => {
  const [tc] = await compile({
    '.appolo/flows/login.yaml': yaml('steps:', '  - Type the user', '  - { on: alice, do: Approve on Alice }', '  - flow: submit'),
    '.appolo/flows/submit.yaml': yaml('steps: [Tap Submit]'),
    '.appolo/tests/t.yaml': yaml('name: Pair', ...TWO, 'steps:', '  - { on: bob, flow: login }', '  - flow: submit'),
  });
  assert.deepEqual(tc!.steps.map(show), ['bob: Type the user', 'alice: Approve on Alice', 'bob: Tap Submit', 'alice: Tap Submit']);
});

test('on: in a one-device test is an error, also inside a flow', async () => {
  const msg = await compileError({ '.appolo/tests/t.yaml': yaml('name: One', 'steps: [{ on: bob, do: Tap }]') });
  assert.match(msg, /on: bob needs the test to declare devices:/);
  const inFlow = await compileError({
    '.appolo/flows/f.yaml': yaml('steps: [{ on: bob, assert: { visible: x } }]'),
    '.appolo/tests/t.yaml': yaml('name: One', 'steps: [{ flow: f }]'),
  });
  assert.match(inFlow, /on: bob needs the test to declare devices:.*flow "f" called at/);
});

test('an unknown role is an error naming the declared roles', async () => {
  const msg = await compileError({ '.appolo/tests/t.yaml': yaml('name: Two', ...TWO, 'steps: [{ on: carol, do: Tap }]') });
  assert.match(msg, /unknown device role "carol"; the test declares alice, bob/);
  const viaFlow = await compileError({ '.appolo/tests/t.yaml': yaml('name: Two', ...TWO, 'steps: [{ on: carol, flow: f }]'), '.appolo/flows/f.yaml': yaml('steps: [Tap]') });
  assert.match(viaFlow, /unknown device role "carol"/);
});

test('schema: role names, empty devices, unknown keys, on: on a text expectation', async () => {
  assert.match(await compileError({ '.appolo/tests/t.yaml': yaml('name: X', 'devices: { Alice: {} }', 'steps: [Tap]') }), /role names start with a lowercase letter/);
  assert.match(await compileError({ '.appolo/tests/t.yaml': yaml('name: X', 'devices: {}', 'steps: [Tap]') }), /at least one role/);
  assert.match(await compileError({ '.appolo/tests/t.yaml': yaml('name: X', 'devices: { a: { model: pixel } }', 'steps: [Tap]') }), /model/);
  assert.match(await compileError({ '.appolo/tests/t.yaml': yaml('name: X', 'devices: { a: {} }', 'steps: [{ on: a, do: "" }]') }), /steps\[0\]\.do: Too small/);
  assert.match(await compileError({ '.appolo/tests/t.yaml': yaml('name: X', 'devices: { a: {} }', 'steps: [Tap]', 'expected_state: [{ on: a, do: Done }]') }), /expected_state entries/);
});

test('role platforms must fit the test platforms; several platforms need a platform per role', async () => {
  assert.match(
    await compileError({ '.appolo/tests/t.yaml': yaml('name: X', 'platforms: [android]', 'devices: { a: {}, b: { platform: ios } }', 'steps: [Tap]') }),
    /role "b" runs on ios, which is not in the test's platforms \(android\)/,
  );
  assert.match(
    await compileError({ '.appolo/tests/t.yaml': yaml('name: X', 'platforms: [android, ios]', 'devices: { a: { platform: ios }, b: {} }', 'steps: [Tap]') }),
    /role "b" must name its platform, since the test runs on android and ios/,
  );
  const [ok] = await compile({ '.appolo/tests/t.yaml': yaml('name: X', 'platforms: [android, ios]', 'devices: { a: { platform: ios }, b: { platform: android } }', 'steps: [Tap]') });
  assert.equal(ok!.devices!.length, 2);
  const [single] = await compile({ '.appolo/tests/t.yaml': yaml('name: X', 'platforms: [android]', 'devices: { a: {}, b: {} }', 'steps: [Tap]') });
  assert.deepEqual(single!.devices, [{ role: 'a' }, { role: 'b' }]);
});

test('params rows: every case carries the roles', async () => {
  const cases = await compile({ '.appolo/tests/t.yaml': yaml('name: X ${params.n}', 'params: [{ n: 1 }, { n: 2 }]', ...TWO, 'steps: [{ on: bob, do: "Tap ${params.n}" }]') });
  assert.deepEqual(cases.map((c) => c.steps.map(show)), [['bob: Tap 1'], ['bob: Tap 2']]);
  assert.ok(cases.every((c) => c.devices?.length === 2));
});

test('filterTests and planRun skip a test with a role pinned to another platform', async () => {
  const base = { file: 'x', relativePath: 'x', tags: [], retries: 0, setup: [], steps: [], expected_state: [], teardown: [], secrets: [] };
  const pinned: CompiledTest = { ...base, id: 'pinned', name: 'pinned', devices: [{ role: 'alice' }, { role: 'bob', platform: 'ios' }] };
  const open: CompiledTest = { ...base, id: 'open', name: 'open', devices: [{ role: 'alice' }, { role: 'bob' }] };
  const r = filterTests([pinned, open], { platform: 'android' });
  assert.deepEqual(r.selected.map((t) => t.id), ['open']);
  assert.deepEqual(r.skipped.map((s) => s.reason), ['device role "bob" runs on ios; the run is limited to android']);
  assert.equal(filterTests([pinned], {}).selected.length, 1);
  assert.equal(filterTests([pinned], { platform: 'ios' }).selected.length, 1);

  const root = await makeTree({
    '.appolo/tests/pinned.yaml': yaml('name: Pinned', 'devices: { a: {}, b: { platform: ios } }', 'steps: [Tap]'),
    // Does not compile (unknown role), but is skipped first, so the run does not fail.
    '.appolo/tests/broken.yaml': yaml('name: Broken', 'devices: { a: { platform: ios } }', 'steps: [{ on: zed, do: Tap }]'),
    '.appolo/tests/plain.yaml': yaml('name: Plain', 'steps: [Tap]'),
  });
  const plan = await planRun({ workspace: workspaceAt(root), platform: 'android', processEnv: {} });
  assert.deepEqual(plan.selected.map((t) => t.id), ['plain']);
  assert.deepEqual(plan.skipped.map((s) => [s.test.id, s.reason]).sort(), [
    ['broken', 'device role "a" runs on ios; the run is limited to android'],
    ['pinned', 'device role "b" runs on ios; the run is limited to android'],
  ]);
  assert.deepEqual(plan.skipped.find((s) => s.test.id === 'broken')!.test.devices, [{ role: 'a', platform: 'ios' }]);
});

test('an unknown role inside a flow called on: a role names the call site and the roles', async () => {
  const msg = await compileError({
    '.appolo/flows/f.yaml': yaml('steps: [{ on: carol, do: Tap }]'),
    '.appolo/tests/t.yaml': yaml('name: Two', ...TWO, 'steps: [{ on: bob, flow: f }]'),
  });
  assert.match(msg, /unknown device role "carol"; the test declares alice, bob \(in flow "f" called at .*t\.yaml:\d+\)/);
});

test('planRun: a role without a platform does not skip; a malformed devices: still lets platforms: skip', async () => {
  const root = await makeTree({
    '.appolo/tests/open.yaml': yaml('name: Open', 'devices: { a: {}, b: { platform: android } }', 'steps: [Tap]'),
    '.appolo/tests/bad.yaml': yaml('name: Bad', 'platforms: [ios]', 'devices: { Alice: {} }', 'steps: [Tap]'),
  });
  const plan = await planRun({ workspace: workspaceAt(root), platform: 'android', processEnv: {} });
  assert.deepEqual(plan.selected.map((t) => t.id), ['open']);
  assert.deepEqual(plan.skipped.map((s) => s.test.id), ['bad']);
});
