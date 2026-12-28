/**
 * What loading a workspace rejects or warns about, so a mistake shows up in `list` and `run
 * --dry-run` instead of at the step that meets it.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { compileTestFile, type CompiledTest } from './compile.js';
import { loadEnvFile } from './env.js';
import { SpecError } from './errors.js';
import { listWorkspaceTests } from './list.js';
import { substitute } from './placeholders.js';
import { selectTestFiles } from './selection.js';
import { planRun } from './suite.js';
import { makeTree, yaml } from './test-helpers.js';
import { findWorkspace, workspaceAt } from './workspace.js';

const ENV = yaml(
  'app: { android: com.example.app, ios: com.example.app }',
  'variables: { user: ann }',
  'secrets: { password: "${APOLLO_PASSWORD}", mail_key: "${APOLLO_MAIL_KEY}" }',
);

async function compile(lines: string[], extra: Record<string, string> = {}): Promise<CompiledTest[]> {
  const root = await makeTree({ '.apollo/tests/t.yaml': yaml(...lines), '.apollo/env/dev.yaml': ENV, ...extra });
  const env = await loadEnvFile(path.join(root, '.apollo/env/dev.yaml'), { processEnv: {} });
  return compileTestFile(path.join(root, '.apollo/tests/t.yaml'), { workspace: workspaceAt(root), env });
}

async function rejected(lines: string[], extra: Record<string, string> = {}): Promise<string> {
  const err = await compile(lines, extra).then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof SpecError, `expected a SpecError for ${lines.join(' | ')}, got ${String(err)}`);
  return err.message;
}

const steps = (...list: string[]): string[] => ['name: T', 'steps:', ...list.map((s) => `  - ${s}`)];
const onPlatforms = (platforms: string, ...list: string[]): string[] => ['name: T', `platforms: ${platforms}`, 'steps:', ...list.map((s) => `  - ${s}`)];

test('a near miss of a reference fails the load and names the one meant', async () => {
  const cases: [written: string, meant: string][] = [
    ['${secret.password}', '${secrets.password}'],
    ['${variable.user}', '${variables.user}'],
    ['${var.user}', '${variables.user}'],
    ['${env.user}', '${variables.user}'],
    ['${param.zip}', '${params.zip}'],
    ['${secrts.password}', '${secrets.password}'],
    ['${Secrets.password}', '${secrets.password}'],
    ['${ secrets.password }', '${secrets.password}'],
    ['${secrets:password}', '${secrets.password}'],
    ["${secrets['password']}", '${secrets.password}'],
    ['${secrets.password', '${secrets.password}'],
    ['${secrets}', '${secrets.<name>}'],
    ['{secrets.password}', '${secrets.password}'],
    ['$secrets.password', '${secrets.password}'],
  ];
  for (const [written, meant] of cases) {
    const { problems } = substitute(`Type ${written} now`, { secrets: new Set(['password']), variables: { user: 'ann' } });
    assert.equal(problems.length, 1, `${written}: ${problems.join('; ')}`);
    assert.match(problems[0]!, /is not a reference/, written);
    assert.ok(problems[0]!.includes(meant), `${written}: ${problems[0]}`);
  }
  assert.match(await rejected(steps('Type ${secret.password} into Password')), /t\.yaml:3.*did you mean \$\{secrets\.password\}/s);
  assert.match(await rejected(steps('{ assert: { visible: "Hi ${variable.user}" } }')), /did you mean \$\{variables\.user\}/);
  await assert.rejects(
    loadEnvFile(path.join(await makeTree({ 'e.yaml': yaml('variables: { greeting: "hi ${variable.user}" }') }), 'e.yaml'), { processEnv: {} }),
    /did you mean \$\{variables\.user\}/,
  );
});

test('a near miss right before or after a reference, or with an alias in any shape, is found', () => {
  const bindings = { secrets: new Set(['password', 'pin']), variables: { domain: 'd', user: 'ann' }, params: { f: '1', g: '2' } };
  const cases: [written: string, meant: string][] = [
    ['${variable.user}${variables.domain}', '${variables.user}'],
    ['${secret.password}${secrets.pin}', '${secrets.password}'],
    ['${param.f}${params.g}', '${params.f}'],
    ['${secret.password${secrets.pin}', '${secrets.password}'],
    ['${variables.domain}{secret.password}', '${secrets.password}'],
    ['${variables.domain}{secrets.password}', '${secrets.password}'],
    ['{secret.password}', '${secrets.password}'],
    ['{variable.user}', '${variables.user}'],
    ['{Secrts.password}', '${secrets.password}'],
    ['$secret.password', '${secrets.password}'],
    ['$vars.user', '${variables.user}'],
  ];
  for (const [written, meant] of cases) {
    const { problems } = substitute(`Type ${written} now`, bindings);
    assert.equal(problems.length, 1, `${written}: ${problems.join('; ')}`);
    assert.match(problems[0]!, /is not a reference/, written);
    assert.ok(problems[0]!.includes(`did you mean ${meant}?`), `${written}: ${problems[0]}`);
  }
});

test('a reference built around one that is not joined into a reference is a near miss', () => {
  const bindings = { secrets: new Set(['password']), variables: { user: 'ann' }, params: { f: 'a b' }, memory: true };
  for (const written of ['${secrets.${memory.a}}', '${variables.${secrets.password}}', '${variables.${params.f}}', '${secret.${memory.a}}']) {
    const { problems } = substitute(written, bindings);
    assert.equal(problems.length, 1, `${written}: ${problems.join('; ')}`);
    assert.match(problems[0]!, /is not a reference/, written);
  }
});

test('a reference built around another suggests no part of a name', () => {
  const bindings = { secrets: new Set(['otp_1']), variables: { user_1: 'ann' }, params: { p: 'a b' }, memory: true };
  for (const written of [
    '${secrets.otp_${memory.a}}', '${variables.user_${memory.n}}', '${secrets.otp_${secrets.otp_1}}', '${secrets.otp_${params.p}}',
    '${secrets.otp_${memory.a}_x}', '{secrets.otp_${memory.a}}', '$secrets.otp_${memory.a}',
  ]) {
    const { problems } = substitute(`Type ${written}`, bindings);
    assert.equal(problems.length, 1, `${written}: ${problems.join('; ')}`);
    assert.match(problems[0]!, /a reference cannot be built around another/, written);
    assert.doesNotMatch(problems[0]!, /did you mean/, written);
  }
  // Next to a reference is not around it.
  assert.match(substitute('$secrets.otp_1${memory.a}', bindings).problems.join(), /did you mean \$\{secrets\.otp_1\}\?/);
});

test('a part of a name before a brace, or before a reference that lacks the outer one, is not suggested', () => {
  const bindings = { secrets: new Set(['password', 'otp_1']), variables: { n: '1' }, memory: true };
  const problemsOf = (written: string): string => substitute(written, bindings).problems.join(' | ');
  for (const inner of ['${memry.a}', '${mem.a}', '${env.n}', '${n}', '{{n}}']) {
    for (const written of [`\${secrets.otp_${inner}}`, `{secrets.otp_${inner}}`, `$secrets.otp_${inner}`]) {
      assert.match(problemsOf(written), /a reference cannot be built around another/, written);
      assert.doesNotMatch(problemsOf(written), /did you mean \$\{secrets\./, written);
    }
  }
  // The near miss inside is reported too.
  assert.match(problemsOf('${secrets.otp_${memry.a}}'), /did you mean \$\{memory\.a\}\?/);
  for (const written of ['${secrets.otp_${memory.a}', '{secrets.otp_${memory.a}', '{secrets. ${memory.a}']) {
    assert.match(problemsOf(written), /a reference cannot be built around another/, written);
    assert.doesNotMatch(problemsOf(written), /did you mean/, written);
  }
  // A closed reference is judged by itself, whatever follows it.
  for (const written of ['${secrets}${x}', '${memory}${']) assert.match(problemsOf(written), /is not a reference/, written);
  // A whole name followed by another reference is still a suggestion.
  assert.match(problemsOf('${secret.password${secrets.password}'), /did you mean \$\{secrets\.password\}\?/);
});

test('a reference that is the whole name of a braceless or $-less one is a near miss', () => {
  const bindings = { secrets: new Set(['password']), variables: { user: 'ann' }, params: { f: 'a b' }, memory: true };
  for (const written of [
    '{secrets.${memory.a}}', '$secrets.${memory.a}', '{secrets.${memory.a}_otp}', '{variables.${memory.a}}', '$params.${memory.a}',
    '{memory.${secrets.password}}', '{secret.${memory.a}}',
  ]) {
    const { problems } = substitute(`Type ${written}`, bindings);
    assert.equal(problems.length, 1, `${written}: ${problems.join('; ')}`);
    assert.match(problems[0]!, /a reference cannot be built around another/, written);
  }
  // Without a reference to build around, an empty name is left as written; next to one is not around it.
  for (const text of ['Costs $env.', '$vars.${HOME}', '{env.${HOME}}', '{secrets.}', '{env.prod && ${memory.a}}', '${params${x}}', '{secrets.}${memory.a}']) {
    assert.deepEqual(substitute(text, bindings).problems, [], text);
  }
});

test('a reference built around another is reported once, as joined', () => {
  for (const written of ['${variables.x_${params.f}}', '${secrets.${params.f}}']) {
    const { problems } = substitute(written, { params: { f: '1' }, variables: { x_1: 'v' }, secrets: new Set(['1']) });
    assert.equal(problems.length, 1, `${written}: ${problems.join('; ')}`);
    assert.match(problems[0]!, /formed by joining/, written);
  }
});

test('text that only looks a little like a reference is left as written, and so is a description', async () => {
  const texts = ['${user.name}', '${HOME}', '${memory_size}', '${env}', '$5.00', '$${variables.user}', '{ "params": 1 }', 'a ${x}{y} b',
    // An alias counts only in a complete shape: an unclosed brace or a full stop is not one.
    'run({env.prod && x)', 'set $vars. Then', '{user.name}', '$me.com', '${variables.user}{user.name}'];
  for (const text of texts) assert.deepEqual(substitute(text, { variables: { user: 'ann' } }).problems, [], text);
  const [tc] = await compile(['name: T', 'description: "Write ${secret.x} in docs"', 'steps: [Tap]']);
  assert.equal(tc!.description, 'Write ${secret.x} in docs');
});

test('an empty or malformed selector fails the load, naming the step', async () => {
  const bad: [step: string, message: RegExp][] = [
    ['{ assert: { visible: "" } }', /assert visible: empty selector/],
    ['{ assert: { not_visible: "  " } }', /assert not_visible: empty selector/],
    ['{ assert: { visible: "id:" } }', /empty value in "id:"/],
    ['{ assert: { checked: "role:button \\"\\"" } }', /empty text/],
    ['{ assert: { text_equals: { target: "contains:", value: x } } }', /assert text_equals: empty value/],
    ['{ assert: { enabled: "role:" } }', /assert enabled: bad role selector "role:"/],
    ['{ remember: { as: n, text_of: "id:" } }', /remember text_of: empty value/],
    ['{ assert: { app_in_foreground: "" } }', /app id is empty/],
  ];
  for (const [step, message] of bad) assert.match(await rejected(steps('Tap', step)), message, step);
  assert.match(await rejected(steps('Tap', '{ assert: { visible: "" } }')), /t\.yaml:4/);
});

test('push content the drivers refuse fails the load', async () => {
  const push = (body: string): string[] => steps(`{ device: { push: { ${body} } } }`);
  assert.match(await rejected(push('title: "", body: b')), /device push: title must be one line/);
  assert.match(await rejected(push('title: t, body: "a\\nb"')), /body must be one line/);
  assert.match(await rejected(push('title: t, body: b, android_action: OPEN')), /invalid Android broadcast action "OPEN"/);
  assert.match(await rejected(push('title: t, body: b, data: { "bad key": v }')), /invalid data key "bad key"/);
  assert.match(await rejected(push('title: t, body: b, data: { aps: v }')), /invalid data key "aps"/);
  await compile(push('title: "${variables.user}", body: "${secrets.password}", android_action: com.example.OPEN, data: { id: "1" }'));
  // A run-time placeholder's own length says nothing about the value's.
  await compile(push(`title: t, body: "${'x'.repeat(1010)}\${secrets.password}"`));
  const big = [1, 2, 3, 4].map((n) => `k${n}: "${'x'.repeat(990)}\${secrets.password}"`).join(', ');
  await compile(onPlatforms('[ios]', `{ device: { push: { title: t, body: b, data: { ${big} } } } }`));
});

test('a device step the only platform of the step cannot run fails the load', async () => {
  const push = (extra: string): string => `{ device: { push: { title: t, body: b${extra} } } }`;
  const bad: [platforms: string, step: string, message: RegExp][] = [
    ['[ios]', '{ device: { network: offline } }', /iOS devices cannot change the network/],
    ['[ios]', '{ device: { image: { file: qr.png, to: camera } } }', /iOS has no camera/],
    ['[ios]', push(', android_action: com.example.OPEN'), /android_action applies to Android only/],
    ['[ios]', push(`, data: { a: "${'x'.repeat(1000)}", b: "${'x'.repeat(1000)}", c: "${'x'.repeat(1000)}", d: "${'x'.repeat(1000)}", e: "${'x'.repeat(200)}" }`), /APNs allows 4096/],
    ['[android]', push(', data: { id: "1" }'), /data needs android_action/],
    ['[android]', '{ device: { push: { title: "-5%", body: b } } }', /cannot start with "-"/],
  ];
  const png = { '.apollo/tests/qr.png': 'x' };
  for (const [platforms, step, message] of bad) {
    assert.match(await rejected(onPlatforms(platforms, step), png), message, step);
    // The same step loads when the test can run on either platform.
    await compile(onPlatforms('[android, ios]', step), png);
    await compile(steps(step), png);
    // A teardown failure never changes the verdict.
    await compile(['name: T', `platforms: ${platforms}`, 'steps: [Tap]', 'teardown:', `  - ${step}`], png);
  }
  // A role's platform counts like the test's.
  assert.match(
    await rejected(['name: T', 'devices: { phone: { platform: ios } }', 'steps:', '  - { on: phone, device: { network: offline } }']),
    /iOS devices cannot change the network/,
  );
});

test('app_in_foreground takes an app id per platform, and needs one for every platform the step runs on', async () => {
  const both = '{ assert: { app_in_foreground: { android: com.example.app, ios: com.example.App } } }';
  const [tc] = await compile(steps(both));
  assert.deepEqual(tc!.steps[0], { ...tc!.steps[0], assert: { app_in_foreground: { android: 'com.example.app', ios: 'com.example.App' } } });
  const one = '{ assert: { app_in_foreground: { android: com.example.app } } }';
  await compile(onPlatforms('[android]', one));
  assert.match(await rejected(steps(one)), /no app id for ios/);
  assert.match(await rejected(onPlatforms('[ios]', one)), /no app id for ios/);
  await rejected(steps('{ assert: { app_in_foreground: {} } }'));
});

test('unchecked, enabled and disabled are asserts', async () => {
  const [tc] = await compile(steps('{ assert: { unchecked: "id:a" } }', '{ assert: { enabled: Pay } }', '{ assert: { disabled: Pay } }'));
  assert.deepEqual(tc!.steps.map((s) => (s.kind === 'assert' ? Object.keys(s.assert)[0] : s.kind)), ['unchecked', 'enabled', 'disabled']);
});

const inboxEnv = (inbox: string) => ({
  '.apollo/env/dev.yaml': yaml('secrets: { mail_key: "${APOLLO_MAIL_KEY}" }', 'inboxes:', `  mail: ${inbox}`),
});
const otpTest = steps('{ device: { otp: { email: { inbox: mail }, save_as: code } } }');

test('an inbox a test reads must be complete; one no test reads is left alone', async () => {
  const bad: [inbox: string, message: RegExp][] = [
    ['{ provider: mailpit, url: "http://localhost:8025", api_key: "${secrets.mail_key}" }', /inbox "mail": server and api_key are Mailosaur settings/],
    ['{ provider: mailpit }', /mailpit needs url/],
    ['{ provider: mailosaur, api_key: "${secrets.mail_key}" }', /mailosaur needs server/],
    ['{ provider: mailosaur, server: abc }', /api_key is required/],
    ['{ provider: mailpit, url: "http://localhost:8025", password: "${secrets.mail_key}" }', /username and password must be given together/],
    ['{ provider: mailpit, url: "http://localhost:8025", username: "${variables.who}", password: "${secrets.mail_key}" }', /username must be literal text/],
    ['{ provider: mailosaur, server: "${MAILOSAUR_SERVER_ID}", api_key: "${secrets.mail_key}" }', /server is used as written/],
  ];
  for (const [inbox, message] of bad) {
    const error = await rejected(otpTest, inboxEnv(inbox));
    assert.match(error, message, inbox);
    assert.match(error, /dev\.yaml:3/, inbox);
    assert.match(error, /read by \.apollo\/tests\/t\.yaml:3/, inbox);
    await compile(steps('Tap'), inboxEnv(inbox));
  }
  await compile(otpTest, inboxEnv('{ provider: mailpit, url: "http://localhost:8025" }'));
  await compile(otpTest, inboxEnv('{ provider: mailosaur, server: abc123, api_key: "${secrets.mail_key}" }'));
});

test('a file with two YAML documents says to keep one per file', async () => {
  const message = await rejected(['name: A', 'steps: [Tap]', '---', 'name: B', 'steps: [Tap]']);
  assert.match(message, /a file holds one YAML document/);
  assert.doesNotMatch(message, /parseAllDocuments/);
});

test('unknown sections and limits in apollo.config.yaml are warnings, not errors', async () => {
  const root = await makeTree({
    'apollo.config.yaml': yaml('path: { tests: e2e }', 'models: { default: x }', 'tests: e2e', 'limits: { max_run_cost_usd: 1 }', 'allow: []', 'extra: 1'),
  });
  const warnings = (await findWorkspace(root, { home: '/nonexistent' })).configWarnings;
  assert.equal(warnings.length, 4, warnings.join('\n'));
  assert.match(warnings[0]!, /apollo\.config\.yaml:1: unknown section path: is ignored \(did you mean paths:\?\)/);
  assert.match(warnings[1]!, /:3: unknown section tests: is ignored; to move that directory write paths: \{ tests: <dir> \}/);
  assert.match(warnings[2]!, /:4: limits: is ignored here.*~\/\.config\/apollo\/config\.yaml/);
  assert.match(warnings[3]!, /:6: unknown section extra: is ignored; apollo reads paths, models, allow, limits/);
  const clean = await makeTree({ 'apollo.config.yaml': yaml('paths: { tests: e2e }', 'models: { default: x }') });
  assert.deepEqual((await findWorkspace(clean, { home: '/nonexistent' })).configWarnings, []);
});

test('a warning or problem never carries control characters from the file it quotes', async () => {
  const root = await makeTree({ 'apollo.config.yaml': yaml('"x\\n::stop-commands::t\\u001b[2J": 1') });
  const [warning] = (await findWorkspace(root, { home: '/nonexistent' })).configWarnings;
  assert.match(warning!, /unknown section x\?::stop-commands::t\?\[2J: is ignored/);
  const [problem] = substitute('${secret.\u001b[2J}', {}).problems;
  assert.match(problem!, /^"\$\{secret\.\?\[2J\}" is not a reference/);
});

const folders = {
  '.apollo/tests/auth/a.yaml': yaml('name: A', 'steps: [Tap]'),
  '.apollo/tests/pay/b.yaml': yaml('name: B', 'steps: [Tap]'),
  '.apollo/tests/rows.yaml': yaml('name: R ${params.n}', 'params: [{ n: 1 }, { n: 2 }, { n: 3 }]', 'steps: [Tap]'),
  '.apollo/suites/some.yaml': yaml('name: some', 'tests: ["{auth,pay}/*", "rows[0]", "rows[1]"]'),
};

test('a brace group or a character class is not split at its commas', async () => {
  const ws = workspaceAt(await makeTree(folders));
  const names = async (...selectors: string[]): Promise<string[]> =>
    (await selectTestFiles(ws, selectors)).map((f) => path.relative(ws.testsDir, f)).sort();
  assert.deepEqual(await names('{auth,pay}/*'), ['auth/a.yaml', 'pay/b.yaml']);
  assert.deepEqual(await names('{auth,pay}/*,rows'), ['auth/a.yaml', 'pay/b.yaml', 'rows.yaml']);
  assert.deepEqual(await names('auth/[a,b].yaml'), ['auth/a.yaml']);
  assert.deepEqual(await names('auth/a,pay/b'), ['auth/a.yaml', 'pay/b.yaml']);
});

test('a test id with a params row selects that row, in list, a run and a suite', async () => {
  const ws = workspaceAt(await makeTree(folders));
  const run = async (selectors: string[], suite?: string): Promise<string[]> =>
    (await planRun({ workspace: ws, selectors, ...(suite ? { suite } : {}), processEnv: {} })).selected.map((t) => t.id).sort();
  assert.deepEqual(await run(['rows[1]']), ['rows[1]']);
  assert.deepEqual(await run(['.apollo/tests/rows.yaml[2]', 'rows[0]']), ['rows[0]', 'rows[2]']);
  assert.deepEqual(await run(['rows[1]', 'rows']), ['rows[0]', 'rows[1]', 'rows[2]']);
  assert.deepEqual((await listWorkspaceTests(ws, { tests: ['rows[1]'] })).tests.map((t) => t.id), ['rows[1]']);
  assert.deepEqual(await run([], 'some'), ['auth/a', 'pay/b', 'rows[0]', 'rows[1]']);
  assert.deepEqual(await run(['rows'], 'some'), ['rows[0]', 'rows[1]']);
  assert.deepEqual(await run(['rows[1]'], 'some'), ['rows[1]']);
  await assert.rejects(run(['rows[2]'], 'some'), /no test of suite "some" matches rows\[2\]/);
  await assert.rejects(run(['rows[3]']), /no tests matched "rows\[3\]": rows\.yaml has rows \[0\] to \[2\]/);
  await assert.rejects(run(['auth/a[0]']), /no tests matched "auth\/a\[0\]": auth\/a\.yaml has no params/);
  await assert.rejects(run(['nope[0]']), /no tests matched/);
});
