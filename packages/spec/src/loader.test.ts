import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { compileTestFile } from './compile.js';
import { SpecError } from './errors.js';
import { TestCase } from './schema.js';
import { makeTree, yaml } from './test-helpers.js';
import { YamlSource } from './yamlSource.js';

async function loadError(content: string): Promise<SpecError> {
  const root = await makeTree({ 't.yaml': content });
  const err = await compileTestFile(path.join(root, 't.yaml')).then(
    () => assert.fail('expected a SpecError'),
    (e: unknown) => e,
  );
  assert.ok(err instanceof SpecError, String(err));
  return err;
}

test('retries: -1 is rejected with the field and its line', async () => {
  const err = await loadError(yaml('name: Bad retries', 'steps:', '  - Tap "OK"', 'retries: -1'));
  const issue = err.issues.find((i) => i.field === 'retries');
  assert.ok(issue, err.message);
  assert.equal(issue.line, 4);
  assert.match(issue.file, /t\.yaml$/);
  assert.match(err.message, /t\.yaml:4:\d+: retries: /);
});

test('retries above 10 are rejected with a clear message; 10 is accepted', async () => {
  const err = await loadError(yaml('name: Many retries', 'steps:', '  - Tap "OK"', 'retries: 11'));
  const issue = err.issues.find((i) => i.field === 'retries');
  assert.ok(issue, err.message);
  assert.equal(issue.line, 4);
  assert.match(issue.message, /retries must be at most 10/);
  const root = await makeTree({ 't.yaml': yaml('name: Ten', 'steps:', '  - Tap "OK"', 'retries: 10') });
  const [t] = await compileTestFile(path.join(root, 't.yaml'));
  assert.equal(t!.retries, 10);
});

test('a "#" in a test file path is a SpecError: the runner reserves it in test ids', async () => {
  const root = await makeTree({ 'auth/a#2.yaml': yaml('name: Hash', 'steps:', '  - Tap "OK"'), 'b#c/x.yaml': yaml('name: Dir', 'steps:', '  - Tap "OK"') });
  for (const rel of ['auth/a#2.yaml', 'b#c/x.yaml']) {
    const err = await compileTestFile(path.join(root, rel), { testsDir: root }).then(() => assert.fail('expected a SpecError'), (e: unknown) => e);
    assert.ok(err instanceof SpecError, String(err));
    assert.match(err.message, /must not contain "#"/);
    assert.ok(err.issues[0]!.file.endsWith(rel.split('/').join(path.sep)));
  }
});

test('max_actions must be a positive integer', async () => {
  for (const bad of ['0', '2.5', '-1']) {
    const err = await loadError(yaml('name: Bad actions', 'steps:', '  - Tap "OK"', `max_actions: ${bad}`));
    assert.ok(err.issues.some((i) => i.field === 'max_actions' && i.line === 4), err.message);
  }
});

test('stay_in_app is a boolean; the compiled test has it only when true', async () => {
  const err = await loadError(yaml('name: Bad stay', 'steps:', '  - Tap "OK"', 'stay_in_app: sometimes'));
  assert.ok(err.issues.some((i) => i.field === 'stay_in_app' && i.line === 4), err.message);
  for (const [value, expected] of [['true', true], ['false', undefined]] as const) {
    const root = await makeTree({ 't.yaml': yaml('name: Stay', 'steps:', '  - Tap "OK"', `stay_in_app: ${value}`) });
    const [tc] = await compileTestFile(path.join(root, 't.yaml'));
    assert.equal(tc!.stay_in_app, expected);
  }
});

test('unknown top-level field names the key and its line', async () => {
  const err = await loadError(yaml('name: Typo', 'retry: 2', 'steps:', '  - Tap'));
  assert.equal(err.issues.length, 1);
  assert.equal(err.issues[0]!.field, 'retry');
  assert.equal(err.issues[0]!.line, 2);
  assert.match(err.issues[0]!.message, /unknown field/);
});

test('a typo inside an assert points at the nested field', async () => {
  const err = await loadError(yaml('name: Assert typo', 'steps:', '  - Tap', '  - assert:', '      visble: Home'));
  const issue = err.issues[0]!;
  assert.equal(issue.field, 'steps[1].assert');
  assert.equal(issue.line, 5);
  assert.match(issue.message, /assert must be one of/);
});

test('a wrong value inside text_equals names the deepest field', async () => {
  const err = await loadError(
    yaml('name: Bad text_equals', 'steps:', '  - assert:', '      text_equals:', '        target: Title', '        value: 3'),
  );
  assert.equal(err.issues[0]!.field, 'steps[0].assert.text_equals.value');
  assert.equal(err.issues[0]!.line, 6);
});

test('a step that is neither text, assert nor flow gets a clear message', async () => {
  const err = await loadError(yaml('name: Bad step', 'steps:', '  - tap: OK'));
  assert.equal(err.issues[0]!.field, 'steps[0]');
  assert.equal(err.issues[0]!.line, 3);
  assert.match(err.issues[0]!.message, /a step must be text/);
});

test('missing steps and empty name are both reported', async () => {
  const err = await loadError(yaml('name: ""'));
  const fields = err.issues.map((i) => i.field).sort();
  assert.deepEqual(fields, ['name', 'steps']);
});

test('invalid YAML reports line and column', async () => {
  const err = await loadError(yaml('name: x', 'steps:', '  - a', ' - b: [unclosed'));
  assert.ok(err.issues[0]!.line && err.issues[0]!.line >= 3, err.message);
  assert.match(err.message, /invalid YAML/);
});

test('duplicate keys are rejected', async () => {
  const err = await loadError(yaml('name: a', 'name: b', 'steps: [x]'));
  assert.equal(err.issues[0]!.line, 2);
});

test('a missing file is a SpecError naming the file', async () => {
  const err = await compileTestFile('/nonexistent/apollo/t.yaml').catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.match(err.message, /t\.yaml: file not found/);
});

test('defaults: tags, retries, setup, teardown, expected_state', () => {
  const tc = YamlSource.parse(yaml('name: Minimal', 'steps: [Open the app]'), 'm.yaml').validate(TestCase);
  assert.deepEqual(tc.tags, []);
  assert.equal(tc.retries, 0);
  assert.deepEqual(tc.setup, []);
  assert.deepEqual(tc.teardown, []);
  assert.deepEqual(tc.expected_state, []);
});

test('compiled steps carry source lines and kinds', async () => {
  const root = await makeTree({
    'auth/login.yaml': yaml(
      'name: Login',
      'tags: [smoke]',
      'platforms: [android]',
      'timeout_s: 60',
      'max_cost_usd: 0.5',
      'max_actions: 40',
      'retries: 2',
      'setup: [Launch the app]',
      'steps:',
      '  - Tap "Sign in"',
      '  - assert: { visible: Home }',
      'expected_state:',
      '  - Home is shown',
      'teardown: [Log out]',
    ),
  });
  const [tc] = await compileTestFile(path.join(root, 'auth/login.yaml'), { testsDir: root });
  assert.ok(tc);
  assert.equal(tc.id, 'auth/login');
  assert.equal(tc.relativePath, 'auth/login.yaml');
  assert.deepEqual(tc.platforms, ['android']);
  assert.equal(tc.retries, 2);
  assert.equal(tc.timeout_s, 60);
  assert.equal(tc.max_cost_usd, 0.5);
  assert.equal(tc.max_actions, 40);
  assert.deepEqual(tc.steps.map((s) => [s.kind, s.source.line]), [['action', 10], ['assert', 11]]);
  assert.deepEqual(tc.steps[1], { kind: 'assert', assert: { visible: 'Home' }, source: tc.steps[1]!.source });
  assert.equal(tc.setup[0]!.kind === 'action' && tc.setup[0]!.text, 'Launch the app');
  assert.equal(tc.expected_state.length, 1);
  assert.equal(tc.teardown.length, 1);
});
