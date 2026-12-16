import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { compileTestFile, type ResolvedStep } from './compile.js';
import { emptyEnv } from './env.js';
import { SpecError } from './errors.js';
import { FlowLibrary } from './flows.js';
import { makeTree, yaml } from './test-helpers.js';
import { workspaceAt } from './workspace.js';

const text = (s: ResolvedStep): string => (s.kind === 'action' ? s.text : s.kind === 'assert' ? JSON.stringify(s.assert) : s.kind === 'remember' ? `remember ${s.as} = ${s.selector}` : `device ${JSON.stringify(s.action)}`);

async function compileWith(files: Record<string, string>, testFile = '.apollo/tests/t.yaml') {
  const root = await makeTree(files);
  const workspace = workspaceAt(root);
  return compileTestFile(path.join(root, testFile), { workspace, env: { ...emptyEnv(), variables: { greeting: 'Hi' } } });
}

async function compileError(files: Record<string, string>): Promise<SpecError> {
  const err = await compileWith(files).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError, String(err));
  return err;
}

test('flow: inlines the flow file with its with: values', async () => {
  const [tc] = await compileWith({
    '.apollo/flows/login.yaml': yaml(
      'description: Sign in',
      'params: [user]',
      'steps:',
      '  - Tap "Sign in"',
      '  - Enter ${params.user} in the email field',
      '  - assert: { visible: "${variables.greeting} ${params.user}" }',
    ),
    '.apollo/tests/t.yaml': yaml('name: Uses login', 'steps:', '  - Open the app', '  - flow: login', '    with: { user: ann }', '  - Tap Profile'),
  });
  assert.deepEqual(tc!.steps.map(text), [
    'Open the app',
    'Tap "Sign in"',
    'Enter ann in the email field',
    '{"visible":"Hi ann"}',
    'Tap Profile',
  ]);
  const inlined = tc!.steps[2]!.source;
  assert.match(inlined.file, /flows\/login\.yaml$/);
  assert.equal(inlined.line, 5);
  assert.deepEqual(inlined.flows, ['login']);
  assert.deepEqual(tc!.steps[4]!.source.flows, []);
});

test('flows nest, pass values down, use defaults and live in sub-folders', async () => {
  const [tc] = await compileWith({
    '.apollo/flows/auth/login.yaml': yaml('params: { user: null, remember: false }', 'steps:', '  - flow: common/type', '    with: { field: email, value: "${params.user}" }', '  - Remember me ${params.remember}'),
    '.apollo/flows/common/type.yml': yaml('steps: ["Type ${params.value} into ${params.field}"]'),
    '.apollo/tests/t.yaml': yaml('name: Nested', 'params: [{ who: bob }]', 'setup:', '  - flow: auth/login', '    with: { user: "${params.who}" }', 'steps: [Done]'),
  });
  assert.deepEqual(tc!.setup.map(text), ['Type bob into email', 'Remember me false']);
  assert.deepEqual(tc!.setup[0]!.source.flows, ['auth/login', 'common/type']);
});

test('flow A calling B calling A fails with the cycle path', async () => {
  const err = await compileError({
    '.apollo/flows/a.yaml': yaml('steps:', '  - Step in A', '  - flow: b'),
    '.apollo/flows/b.yaml': yaml('steps:', '  - Step in B', '  - flow: a'),
    '.apollo/tests/t.yaml': yaml('name: Cycle', 'steps: [{ flow: a }]'),
  });
  assert.equal(err.issues.length, 1);
  assert.match(err.message, /flow cycle: a -> b -> a/);
  assert.match(err.issues[0]!.file, /flows\/b\.yaml$/);
  assert.equal(err.issues[0]!.line, 3);
});

test('a flow that calls itself is a cycle', async () => {
  const err = await compileError({
    '.apollo/flows/loop.yaml': yaml('steps: [{ flow: loop }]'),
    '.apollo/tests/t.yaml': yaml('name: Self', 'steps: [{ flow: loop }]'),
  });
  assert.match(err.message, /flow cycle: loop -> loop/);
});

test('calling the same flow twice in sequence is not a cycle', async () => {
  const [tc] = await compileWith({
    '.apollo/flows/tap.yaml': yaml('steps: ["Tap ${params.what}"]'),
    '.apollo/tests/t.yaml': yaml('name: Twice', 'steps:', '  - { flow: tap, with: { what: A } }', '  - { flow: tap, with: { what: B } }'),
  });
  assert.deepEqual(tc!.steps.map(text), ['Tap A', 'Tap B']);
});

test('missing and unknown flow params are errors at the call', async () => {
  const err = await compileError({
    '.apollo/flows/login.yaml': yaml('params: [user, password]', 'steps: [x]'),
    '.apollo/tests/t.yaml': yaml('name: Bad call', 'steps:', '  - flow: login', '    with: { user: a, pasword: b }'),
  });
  assert.match(err.message, /flow "login" has no param "pasword" \(declared: password, user\)/);
  assert.match(err.message, /flow "login" needs param "password"/);
  assert.ok(err.issues.every((i) => i.line === 3 && /t\.yaml$/.test(i.file)));
});

test('an unknown flow names the call line and the path it looked for', async () => {
  const err = await compileError({ '.apollo/tests/t.yaml': yaml('name: Missing', 'steps:', '  - Open', '  - flow: nope') });
  assert.equal(err.issues[0]!.field, 'steps[1].flow');
  assert.equal(err.issues[0]!.line, 4);
  assert.match(err.message, /flow "nope" not found \(looked for .*flows\/nope\.yaml\)/);
});

test('flow names cannot escape the flows directory', async () => {
  const err = await compileError({
    '.apollo/secret.yaml': yaml('steps: [leak]'),
    '.apollo/tests/t.yaml': yaml('name: Escape', 'steps: [{ flow: ../secret }]'),
  });
  assert.match(err.message, /invalid flow name/);
});

test('errors inside a flow file point at the flow file', async () => {
  const err = await compileError({
    '.apollo/flows/bad.yaml': yaml('steps:', '  - assert: { visble: x }'),
    '.apollo/tests/t.yaml': yaml('name: Bad flow', 'steps: [{ flow: bad }]'),
  });
  assert.match(err.issues[0]!.file, /flows\/bad\.yaml$/);
  assert.equal(err.issues[0]!.line, 2);
});

test('a FlowLibrary caches parsed flows', async () => {
  const root = await makeTree({ 'f/a.yaml': yaml('steps: [x]') });
  const lib = new FlowLibrary(path.join(root, 'f'));
  assert.equal(await lib.load('a'), await lib.load('a.yaml'));
});

test('flows without a workspace or flows dir are an error', async () => {
  const root = await makeTree({ 't.yaml': yaml('name: x', 'steps: [{ flow: a }]') });
  await assert.rejects(compileTestFile(path.join(root, 't.yaml')), /flows need a workspace/);
});

test('fan-out expansion is capped', async () => {
  const files: Record<string, string> = { '.apollo/tests/t.yaml': yaml('name: Big', 'steps: [{ flow: f0 }]') };
  for (let i = 0; i < 14; i++) files[`.apollo/flows/f${i}.yaml`] = yaml(`steps: [{ flow: f${i + 1} }, { flow: f${i + 1} }]`);
  files['.apollo/flows/f14.yaml'] = yaml('steps: [leaf]');
  const err = await compileError(files);
  assert.match(err.message, /expands to more than/);
});
