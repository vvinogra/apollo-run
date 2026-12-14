import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { compileTestFile, type CompiledTest, type ResolvedStep } from './compile.js';
import { emptyEnv } from './env.js';
import { SpecError } from './errors.js';
import { memoryNames, substitute } from './placeholders.js';
import { makeTree, yaml } from './test-helpers.js';
import { workspaceAt } from './workspace.js';

const show = (s: ResolvedStep): string =>
  `${s.device ?? '-'}: ${s.kind === 'action' ? s.text : s.kind === 'assert' ? JSON.stringify(s.assert) : s.kind === 'remember' ? `remember ${s.as} = ${s.selector}` : `device ${JSON.stringify(s.action)}`}`;

async function compile(files: Record<string, string>): Promise<CompiledTest[]> {
  const root = await makeTree(files);
  const env = { ...emptyEnv(), variables: { label: 'Code' } };
  return compileTestFile(path.join(root, '.appolo/tests/t.yaml'), { workspace: workspaceAt(root), env });
}

async function compileError(files: Record<string, string>): Promise<string> {
  const err = await compile(files).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError, String(err));
  return err.message;
}

const t = (...lines: string[]) => ({ '.appolo/tests/t.yaml': yaml(...lines) });

test('remember stores a value that later steps, asserts and other devices use as a placeholder', async () => {
  const [tc] = await compile(t(
    'name: Pair',
    'devices: { alice: {}, bob: {} }',
    'steps:',
    '  - Open pairing',
    '  - { on: alice, remember: { as: code, text_of: "id:pair_code" } }',
    '  - { on: bob, do: "Type ${memory.code} into the pairing field" }',
    '  - { on: bob, assert: { text_equals: { target: "id:entered", value: "${memory.code}" } } }',
    'expected_state:',
    '  - Paired with ${memory.code}',
    '  - { on: alice, assert: { visible: "Paired ${memory.code}" } }',
    'teardown: [{ on: bob, do: "Forget ${memory.code}" }]',
  ));
  assert.deepEqual(tc!.steps.map(show), [
    'alice: Open pairing',
    'alice: remember code = id:pair_code',
    'bob: Type ${memory.code} into the pairing field',
    'bob: {"text_equals":{"target":"id:entered","value":"${memory.code}"}}',
  ]);
  assert.deepEqual(tc!.expected_state.map(show), ['alice: Paired with ${memory.code}', 'alice: {"visible":"Paired ${memory.code}"}']);
  assert.deepEqual(tc!.memory, ['code']);
});

test('a one-device test can remember too; a test without remember has no memory field', async () => {
  const [tc] = await compile(t('name: One', 'steps:', '  - remember: { as: n, text_of: "text:Order" }', '  - Search ${memory.n}'));
  assert.deepEqual(tc!.steps.map(show), ['-: remember n = text:Order', '-: Search ${memory.n}']);
  assert.deepEqual(tc!.memory, ['n']);
  const [plain] = await compile(t('name: Plain', 'steps: [Tap]'));
  assert.equal('memory' in plain!, false);
});

test('a use before the value is stored is an error, also through a flow and in teardown of an unknown name', async () => {
  assert.match(
    await compileError(t('name: X', 'steps:', '  - Type ${memory.code}', '  - remember: { as: code, text_of: "id:c" }')),
    /t\.yaml:3.*\$\{memory\.code\} is used before any remember step stores "code"/,
  );
  assert.match(
    await compileError({
      '.appolo/flows/enter.yaml': yaml('params: [field]', 'steps: ["Type ${memory.otp} into ${params.field}"]'),
      ...t('name: X', 'steps:', '  - flow: enter', '    with: { field: OTP }'),
    }),
    /enter\.yaml:2.*\$\{memory\.otp\} is used before any remember step stores "otp" \(in flow "enter"\)/,
  );
  assert.match(
    await compileError(t('name: X', 'steps: [{ remember: { as: a, text_of: "id:a" } }]', 'teardown: ["Clear ${memory.b}"]')),
    /\$\{memory\.b\} is used in teardown before any remember step stores "b" \(stored so far: a\)/,
  );
});

test('setup can store values for steps; remember in a flow stores for the caller', async () => {
  const [tc] = await compile({
    '.appolo/flows/grab.yaml': yaml('steps: [{ remember: { as: user, text_of: "id:user" } }]'),
    ...t('name: X', 'setup: [{ flow: grab }]', 'steps: ["Greet ${memory.user}"]'),
  });
  assert.deepEqual(tc!.memory, ['user']);
});

test('expected_state text is judged with the last action step: a value remembered after it is not there yet', async () => {
  assert.match(
    await compileError(t('name: X', 'steps:', '  - Tap Done', '  - remember: { as: code, text_of: "id:c" }', 'expected_state: ["Shows ${memory.code}"]')),
    /\$\{memory\.code\} is used in expected_state text \(judged with the last action step\) before any remember step stores "code"/,
  );
  // Remembered before the last action: fine. An expected_state assert runs after all steps: fine.
  await compile(t('name: X', 'steps:', '  - remember: { as: code, text_of: "id:c" }', '  - Tap Done', 'expected_state: ["Shows ${memory.code}"]'));
  await compile(t('name: X', 'steps:', '  - Tap Done', '  - remember: { as: code, text_of: "id:c" }', 'expected_state: [{ assert: { visible: "${memory.code}" } }]'));
  // No action step in steps: the check runs after all steps.
  await compile(t('name: X', 'steps:', '  - remember: { as: code, text_of: "id:c" }', 'expected_state: ["Shows ${memory.code}"]'));
});

test('remember is not allowed in teardown or expected_state', async () => {
  assert.match(
    await compileError(t('name: X', 'steps: [Tap]', 'teardown: [{ remember: { as: a, text_of: "id:a" } }]')),
    /remember is not allowed in teardown/,
  );
  assert.match(await compileError(t('name: X', 'steps: [Tap]', 'expected_state: [{ remember: { as: a, text_of: "id:a" } }]')), /expected_state entries/);
});

test('memory where nothing fills it in is an error: name, description, flow names, flow defaults', async () => {
  const msg = (m: string) => new RegExp(`\\$\\{memory\\.a\\}${m}.*cannot be used here`);
  assert.match(await compileError(t('name: X ${memory.a}', 'steps: [{ remember: { as: a, text_of: "id:a" } }]')), msg(''));
  assert.match(await compileError(t('name: X', 'description: "d ${memory.a}"', 'steps: [{ remember: { as: a, text_of: "id:a" } }]')), msg(''));
  assert.match(await compileError(t('name: X', 'steps: [{ remember: { as: a, text_of: "id:a" } }, { flow: "${memory.a}" }]')), msg(''));
  assert.match(
    await compileError({
      '.appolo/flows/f.yaml': yaml('params: { p: "${memory.a}" }', 'steps: ["Use ${params.p}"]'),
      ...t('name: X', 'steps: [{ remember: { as: a, text_of: "id:a" } }, { flow: f }]'),
    }),
    msg(''),
  );
  // Through a params row used in the name.
  assert.match(
    await compileError(t('name: X ${params.p}', 'params: [{ p: "${memory.a}" }]', 'steps: [{ remember: { as: a, text_of: "id:a" } }]')),
    msg(' \\(inside the value of \\$\\{params\\.p\\}\\)'),
  );
});

test('memory in with: values and params rows stays a placeholder and is checked where it lands', async () => {
  const [tc] = await compile({
    '.appolo/flows/type.yaml': yaml('params: [v]', 'steps: ["Type ${params.v}"]'),
    ...t('name: X', 'params: [{ p: "${memory.a}!" }]', 'steps:', '  - remember: { as: a, text_of: "id:a" }', '  - flow: type', '    with: { v: "${memory.a}" }', '  - "Say ${params.p}"'),
  });
  assert.deepEqual(tc!.steps.map(show), ['-: remember a = id:a', '-: Type ${memory.a}', '-: Say ${memory.a}!']);
  assert.match(
    await compileError(t('name: X', 'params: [{ p: "${memory.zz}" }]', 'steps: ["Say ${params.p}", { remember: { as: a, text_of: "id:a" } }]')),
    /\$\{memory\.zz\} is used before any remember step stores "zz"/,
  );
});

test('a remember selector may use variables and earlier memory; names and selectors are validated', async () => {
  const [tc] = await compile(t('name: X', 'steps:', '  - remember: { as: a, text_of: "text:${variables.label}" }', '  - remember: { as: b, text_of: "text:${memory.a}" }'));
  assert.deepEqual(tc!.steps.map(show), ['-: remember a = text:Code', '-: remember b = text:${memory.a}']);
  assert.match(await compileError(t('name: X', 'steps: [{ remember: { as: "a b", text_of: "id:a" } }]')), /memory names use letters/);
  assert.match(await compileError(t('name: X', 'steps: [{ remember: { as: a } }]')), /text_of/);
  assert.match(await compileError(t('name: X', 'steps: [{ remember: { as: a, text_of: "id:a", from: x } }]')), /from/);
});

test('a joined value never forms a memory reference; memoryNames lists names once', () => {
  const r = substitute('${params.p}{memory.a}', { params: { p: '$' }, memory: true });
  assert.ok(r.problems.some((p) => /formed by joining/.test(p)), r.problems.join('; '));
  assert.deepEqual(memoryNames('${memory.a} ${memory.b} ${memory.a}'), ['a', 'b']);
  assert.deepEqual(substitute('x ${memory.a}', { memory: true }), { text: 'x ${memory.a}', problems: [], secrets: [], memory: ['a'] });
  assert.match(substitute('${memory.a}', {}).problems[0]!, /cannot be used here/);
});

test('no action step in steps: expected_state text is checked after all steps, even with setup steps', async () => {
  await compile(t('name: X', 'setup: [Tap]', 'steps: [{ remember: { as: a, text_of: "id:a" } }]', 'expected_state: ["Shows ${memory.a}"]'));
  await compile(t('name: X', 'setup: [{ remember: { as: a, text_of: "id:a" } }]', 'steps: [{ assert: { visible: x } }]', 'expected_state: ["Shows ${memory.a}"]'));
});

test('remembering a name twice is allowed (the last read wins)', async () => {
  const [tc] = await compile(t('name: X', 'steps:', '  - remember: { as: a, text_of: "id:a" }', '  - remember: { as: a, text_of: "id:b" }', '  - Use ${memory.a}'));
  assert.deepEqual(tc!.memory, ['a']);
});
