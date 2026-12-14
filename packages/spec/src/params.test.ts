import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { compileTestFile, type ResolvedStep } from './compile.js';
import { emptyEnv, type LoadedEnv } from './env.js';
import { SpecError } from './errors.js';
import { SecretVault } from './secrets.js';
import { makeTree, yaml } from './test-helpers.js';

const text = (s: ResolvedStep): string => (s.kind === 'action' ? s.text : s.kind === 'assert' ? JSON.stringify(s.assert) : s.kind === 'remember' ? `remember ${s.as} = ${s.selector}` : `device ${JSON.stringify(s.action)}`);

async function compile(content: string, env?: LoadedEnv) {
  const root = await makeTree({ 'search.yaml': content });
  return compileTestFile(path.join(root, 'search.yaml'), { env });
}

test('two params rows give two cases named with the row values', async () => {
  const cases = await compile(
    yaml(
      'name: Search',
      'params:',
      '  - { query: shoes, results: 12 }',
      '  - { query: hats, results: 3 }',
      'steps:',
      '  - Search for "${params.query}"',
      '  - assert: { visible: "${params.results} results" }',
    ),
  );
  assert.equal(cases.length, 2);
  assert.deepEqual(cases.map((c) => c.name), ['Search [query=shoes, results=12]', 'Search [query=hats, results=3]']);
  assert.deepEqual(cases.map((c) => c.id), ['search[0]', 'search[1]']);
  assert.deepEqual(cases.map((c) => c.paramsRow), [0, 1]);
  assert.deepEqual(cases[1]!.params, { query: 'hats', results: '3' });
  assert.deepEqual(cases[0]!.steps.map(text), ['Search for "shoes"', '{"visible":"12 results"}']);
  assert.deepEqual(cases[1]!.steps.map(text), ['Search for "hats"', '{"visible":"3 results"}']);
});

test('a name that uses params is substituted instead of suffixed; duplicates get a counter', async () => {
  const cases = await compile(
    yaml('name: Search ${params.q}', 'params: [{ q: a, n: 1 }, { q: a, n: 2 }]', 'steps: ["Search ${params.q}"]'),
  );
  assert.deepEqual(cases.map((c) => c.name), ['Search a [n=1]', 'Search a [n=2]']);
});

test('rows whose names collide get the distinguishing values; identical rows get a counter', async () => {
  const cases = await compile(
    yaml(
      'name: t ${params.user}',
      'params:',
      '  - { user: u1, zip: "1" }',
      '  - { user: u1, zip: "2" }',
      '  - { user: u2, zip: "1" }',
      '  - { user: u2, zip: "1" }',
      'steps: ["x"]',
    ),
  );
  assert.deepEqual(cases.map((c) => c.name), ['t u1 [zip=1]', 't u1 [zip=2]', 't u2', 't u2 #2']);
});

test('without params, one case with no suffix', async () => {
  const cases = await compile(yaml('name: Plain', 'steps: [Open]'));
  assert.equal(cases.length, 1);
  assert.equal(cases[0]!.name, 'Plain');
  assert.equal(cases[0]!.id, 'search');
  assert.equal(cases[0]!.params, undefined);
});

test('${params.x} in a test without params is an error with its line', async () => {
  const err = await compile(yaml('name: No params', 'steps:', '  - Open', '  - Search ${params.q}')).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues[0]!.field, 'steps[1]');
  assert.equal(err.issues[0]!.line, 4);
  assert.match(err.message, /\$\{params\.q\} is used but the test has no params/);
});

test('an unknown param names the row and the available params', async () => {
  const err = await compile(
    yaml('name: Typo', 'params: [{ q: a }, { q: b }]', 'steps: ["Search ${params.query}"]'),
  ).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues.length, 2, err.message); // one per row
  assert.match(err.message, /unknown param \$\{params\.query\} \(row 1 of params; available: q\)/);
});

test('rows must share the same keys', async () => {
  const err = await compile(
    yaml('name: Rows', 'params:', '  - { a: 1, b: 2 }', '  - { a: 1 }', 'steps: ["x ${params.a}"]'),
  ).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues[0]!.field, 'params[1]');
  assert.equal(err.issues[0]!.line, 4);
  assert.match(err.message, /missing b/);
});

test('params values may hold variables and secret placeholders', async () => {
  const env: LoadedEnv = {
    ...emptyEnv(),
    name: 'dev',
    variables: { host: 'dev.example.com' },
    vault: new SecretVault({ admin_pw: 'sup3rs3cret' }),
  };
  const [c] = await compile(
    yaml(
      'name: Login as',
      'params:',
      '  - { user: admin, pw: "${secrets.admin_pw}", url: "https://${variables.host}" }',
      'steps: ["Open ${params.url}", "Type ${params.pw}"]',
    ),
    env,
  );
  assert.deepEqual(c!.steps.map(text), ['Open https://dev.example.com', 'Type ${secrets.admin_pw}']);
  assert.deepEqual(c!.secrets, ['admin_pw']);
});
