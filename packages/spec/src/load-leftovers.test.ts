/**
 * Flow calls that do nothing, roles that make `not_visible` pass, the literal escape and the
 * unclosed alias.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { compileTestFile, type CompiledTest } from './compile.js';
import { loadEnvFile } from './env.js';
import { SpecError } from './errors.js';
import { listWorkspaceTests } from './list.js';
import { substitute } from './placeholders.js';
import { makeTree, yaml } from './test-helpers.js';
import { workspaceAt } from './workspace.js';

const ENV = yaml(
  'app: { android: com.example.app, ios: com.example.app }',
  String.raw`variables: { user: ann, shell: 'echo \${env.HOME}' }`,
  'secrets: { password: "${APOLLO_PASSWORD}" }',
);

async function workspace(lines: string[], extra: Record<string, string> = {}): Promise<string> {
  return makeTree({ '.apollo/tests/t.yaml': yaml(...lines), '.apollo/env/dev.yaml': ENV, ...extra });
}

async function compile(lines: string[], extra: Record<string, string> = {}): Promise<CompiledTest[]> {
  const root = await workspace(lines, extra);
  const env = await loadEnvFile(path.join(root, '.apollo/env/dev.yaml'), { processEnv: {} });
  return compileTestFile(path.join(root, '.apollo/tests/t.yaml'), { workspace: workspaceAt(root), env });
}

async function rejected(lines: string[], extra: Record<string, string> = {}): Promise<string> {
  const err = await compile(lines, extra).then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof SpecError, `expected a SpecError for ${lines.join(' | ')}, got ${String(err)}`);
  return err.message;
}

const warnings = async (lines: string[], extra: Record<string, string> = {}): Promise<string[]> =>
  ((await compile(lines, extra))[0]!.warnings ?? []).map((w) => `${w.source.file}:${w.source.line}: ${w.message}`);

const flow = (...steps: string[]): Record<string, string> => ({ '.apollo/flows/f.yaml': yaml('name: F', 'steps:', ...steps.map((s) => `  - ${s}`)) });
const IOS_ASSERT = '{ assert: { visible: "Face ID" }, platform: ios }';
const ANDROID_ASSERT = '{ assert: { visible: "Fingerprint" }, platform: android }';
const calls = (platforms: string | undefined, call: string): string[] =>
  ['name: T', ...(platforms ? [`platforms: ${platforms}`] : []), 'steps:', '  - Tap Buy', `  - ${call}`];

test('a platform: flow call that keeps no step fails the load', async () => {
  const message = await rejected(calls(undefined, '{ flow: f, platform: android }'), flow(IOS_ASSERT));
  assert.match(message, /t\.yaml:4.*limited to android.*does nothing/s);
  // A flow that does not load says why, and only that.
  assert.doesNotMatch(await rejected(calls(undefined, '{ flow: missing, platform: android }')), /does nothing/);
});

test('a flow call that does nothing, or checks nothing on a platform, is warned about', async () => {
  const nothing = await warnings(calls('[android]', '{ flow: f }'), flow(IOS_ASSERT));
  assert.equal(nothing.length, 1, nothing.join('; '));
  assert.match(nothing[0]!, /t\.yaml:5: flow "f" does nothing in this test/);

  const android = await warnings(calls('[android]', '{ flow: f }'), flow('Tap Scan', IOS_ASSERT));
  assert.equal(android.length, 1, android.join('; '));
  assert.match(android[0]!, /flow "f" checks nothing on android/);

  const both = await warnings(calls(undefined, '{ flow: f }'), flow('Tap Scan', IOS_ASSERT));
  assert.match(both.join(';'), /flow "f" checks nothing on android/);
  // The assert is inside a flow that the flow calls.
  const nested = { '.apollo/flows/f.yaml': yaml('name: F', 'steps:', '  - Tap Scan', '  - { flow: g }'), '.apollo/flows/g.yaml': yaml('name: G', 'steps:', `  - ${IOS_ASSERT}`) };
  assert.match((await warnings(calls('[android]', '{ flow: f }'), nested)).join(';'), /flow "f" checks nothing on android/);
});

test('a flow with a check for every platform it runs on is not warned about', async () => {
  for (const [platforms, call, steps] of [
    [undefined, '{ flow: f }', [IOS_ASSERT, ANDROID_ASSERT]],
    [undefined, '{ flow: f }', ['{ assert: { visible: "Home" } }', IOS_ASSERT]],
    [undefined, '{ flow: f, platform: ios }', [IOS_ASSERT]],
    ['[ios]', '{ flow: f }', [IOS_ASSERT]],
    ['[android]', '{ flow: f }', ['Tap Scan', '{ do: "Allow", platform: ios }']],
  ] as const) {
    assert.deepEqual(await warnings(calls(platforms, call), flow(...steps)), [], `${platforms} ${call} ${steps.join(' ')}`);
  }
});

test('a not_visible role no control has on a platform it runs on is warned about', async () => {
  const step = (platforms: string | undefined, selector: string): string[] =>
    ['name: T', ...(platforms ? [`platforms: ${platforms}`] : []), 'steps:', '  - Tap', `  - { assert: { not_visible: '${selector}' } }`];
  for (const role of ['password', 'input', 'btn', 'material_chip']) {
    const [warning, ...rest] = await warnings(step(undefined, `role:${role}`));
    assert.match(warning!, new RegExp(`no control is known to have the role "${role}"`), role);
    assert.deepEqual(rest, []);
  }
  assert.match((await warnings(step(undefined, 'role:image_button'))).join(';'), /on ios no control has the role "image_button"/);
  assert.match((await warnings(step('[android]', 'role:navigation_bar'))).join(';'), /on android no control has the role "navigation_bar"/);
  // Both spellings of every control the assertions README lists for the two platforms.
  for (const role of ['checkbox', 'check_box', 'radio', 'radio_button', 'text', 'text_view', 'image', 'image_view', 'slider', 'seek_bar', 'progress', 'progress_bar', 'text_field', 'edit_text', 'toggle', 'toggle_button', 'button', 'switch']) {
    assert.deepEqual(await warnings(step(undefined, `role:${role}`)), [], role);
  }
  for (const [platforms, selector] of [
    [undefined, 'role:button'], [undefined, 'role:checkbox'], [undefined, 'role:radio'], [undefined, 'role:secure_text_field'],
    [undefined, 'role:switch "Wi-Fi"'], ['[android]', 'role:image_button'], ['[ios]', 'role:navigation_bar'], [undefined, 'id:password'],
  ] as const) {
    assert.deepEqual(await warnings(step(platforms, selector)), [], `${platforms} ${selector}`);
  }
  // Any other assert with a wrong role fails when it runs.
  assert.deepEqual(await warnings(['name: T', 'steps:', `  - { assert: { visible: 'role:password' } }`]), []);
});

test('list gives the warnings of the tests it lists, once each', async () => {
  const root = await workspace(
    ['name: T ${params.n}', 'params: [{ n: 1 }, { n: 2 }]', 'platforms: [android]', 'steps:', '  - Tap', `  - { assert: { not_visible: 'role:password' } }`],
  );
  const listing = await listWorkspaceTests(workspaceAt(root), {});
  assert.deepEqual(listing.problems, []);
  assert.equal(listing.warnings.length, 1, JSON.stringify(listing.warnings));
  assert.match(listing.warnings[0]!.message, /role "password"/);
});

test('a backslash keeps reference-like text as written', async () => {
  const written = String.raw`\${env.HOME} \$vars.user \{secrets.x} \${variables.user} \${secret.password \{secret.password`;
  const [tc] = await compile(['name: T', 'steps:', `  - 'Type ${written}'`, String.raw`  - { assert: { visible: '\$secrets.x' } }`]);
  assert.equal((tc!.steps[0] as { text: string }).text, 'Type ${env.HOME} $vars.user {secrets.x} ${variables.user} ${secret.password {secret.password');
  assert.deepEqual((tc!.steps[1] as { assert: unknown }).assert, { visible: '$secrets.x' });
  assert.deepEqual(tc!.secrets, []);
});

test('a backslash that is not needed stays, and one in a description is left as written', async () => {
  for (const text of [String.raw`C:\Users\ann`, String.raw`\${HOME}`, String.raw`\$5`, String.raw`a \{b} c`, String.raw`run(\{secret.password)`]) {
    assert.deepEqual(substitute(text, {}), { text, problems: [], secrets: [], memory: [] }, text);
  }
  const description = String.raw`Write \${env.HOME}, \${variables.user} and \${secrets.password} in docs`;
  const [tc] = await compile(['name: T', `description: '${description}'`, 'steps: [Tap]']);
  assert.equal(tc!.description, description);
  assert.deepEqual(tc!.secrets, []);
});

test('a secret or memory reference cannot be written literally, nor joined by an escape', async () => {
  for (const written of [String.raw`\${secrets.password}`, String.raw`\${memory.a}`]) {
    const { problems } = substitute(written, { secrets: new Set(['password']), memory: true });
    assert.equal(problems.length, 1, `${written}: ${problems.join('; ')}`);
    assert.match(problems[0]!, /cannot be written literally/);
  }
  for (const written of [String.raw`$\{secrets.password}`, String.raw`$\{env.a}`, String.raw`${'${params.p}'}\{secrets.password}`]) {
    const { problems, secrets } = substitute(written, { secrets: new Set(['password']), params: { p: '$' } });
    assert.deepEqual(secrets, [], written);
    if (written.includes('env')) continue;
    assert.match(problems.join('; '), /formed by joining/, written);
  }
});

test('an env variable and a params row can hold escaped text', async () => {
  const [tc] = await compile(['name: T', 'params: [{ cmd: \'\\${env.PATH}\' }]', 'steps:', "  - 'Run ${variables.shell} and ${params.cmd}'"]);
  assert.equal((tc!.steps[0] as { text: string }).text, 'Run echo ${env.HOME} and ${env.PATH}');
});

test('a value carries an escaped variables or params reference to the step as written', async () => {
  const [tc] = await compile(
    ['name: T ${params.cmd}', "params: [{ cmd: '\\${params.x} of ${variables.tpl}' }]", 'steps:', "  - 'Type ${params.cmd}'", "  - { flow: f, with: { a: '${params.cmd}' } }"],
    {
      '.apollo/env/dev.yaml': yaml('app: { android: com.example.app }', String.raw`variables: { tpl: '\${variables.tpl}' }`),
      '.apollo/flows/f.yaml': yaml('name: F', String.raw`params: { a: , b: '\${params.a}' }`, 'steps:', "  - 'Type ${params.a} then ${params.b}'"),
    },
  );
  const literal = '${params.x} of ${variables.tpl}';
  assert.deepEqual(tc!.steps.map((s) => (s as { text: string }).text), [`Type ${literal}`, `Type ${literal} then \${params.a}`]);
  assert.equal(tc!.name, `T ${literal}`);
  assert.deepEqual(tc!.params, { cmd: literal });
});

test('a value cannot carry an escaped secret', async () => {
  for (const lines of [
    ['name: T', String.raw`params: [{ cmd: '\${secrets.password}' }]`, 'steps:', "  - 'Type ${params.cmd}'"],
    ['name: T', 'steps:', String.raw`  - { flow: f, with: { a: '\${secrets.password}' } }`],
  ]) {
    assert.match(await rejected(lines, { '.apollo/flows/f.yaml': yaml('name: F', 'params: [a]', 'steps:', "  - 'Type ${params.a}'") }), /cannot be written literally/);
  }
  await assert.rejects(compile(['name: T', 'steps: [Tap]'], { '.apollo/env/dev.yaml': yaml(String.raw`variables: { a: '\${secrets.password}' }`) }), /cannot reference \$\{secrets\.password\}/);
});

test('a test whose every step a flow call\'s platform: leaves out does not load', async () => {
  const nested = {
    '.apollo/flows/f.yaml': yaml('name: F', 'steps:', '  - { flow: g, platform: ios }'),
    '.apollo/flows/g.yaml': yaml('name: G', 'steps:', '  - { do: Tap, platform: android }'),
  };
  assert.match(await rejected(['name: T', 'steps:', '  - { flow: f }'], nested), /no step left to run/);
});

test('a secret only a step no run reaches reads is not required', async () => {
  const flows = flow(
    `{ do: 'Type \${secrets.password}', platform: ios }`,
    `{ device: { otp: { totp: password, save_as: code } }, platform: ios }`,
    'Tap Scan',
  );
  const steps = ['name: T', 'platforms: [android]', 'steps:', '  - { flow: f }'];
  const [android] = await compile(steps, flows);
  assert.deepEqual(android!.secrets, []);
  assert.equal(android!.deviceSecrets, undefined);
  const [both] = await compile(['name: T', 'steps:', '  - { flow: f }'], flows);
  assert.ok(both!.secrets.includes('password'));
  assert.deepEqual(both!.deviceSecrets, ['password']);
  // A secret a step that runs reads too stays required.
  const [used] = await compile([...steps, "  - 'Type ${secrets.password}'"], flows);
  assert.deepEqual(used!.secrets, ['password']);
});

test('a value remembered on each platform of a role is there for every role', async () => {
  const lines = [
    'name: T',
    'devices: { alice: {}, bob: {} }',
    'steps:',
    '  - { remember: { as: code, text_of: id:code }, on: alice, platform: android }',
    '  - { remember: { as: code, text_of: id:code }, on: alice, platform: ios }',
    "  - { do: 'Type ${memory.code}', on: bob }",
  ];
  assert.equal((await compile(lines))[0]!.memory?.[0], 'code');
  // One platform of the role is not every run.
  assert.match(await rejected(lines.filter((l) => !l.includes('platform: ios'))), /memory\.code\} is used before/);
  // Nor are two roles with one platform each.
  assert.match(await rejected(lines.map((l) => l.replace('on: alice, platform: ios', 'on: bob, platform: ios'))), /memory\.code\} is used before/);
});

test('an unclosed alias that ends the text is a near miss, one followed by more text is not', () => {
  for (const written of ['{secret.password', '{vars.user', '{secrts.password  ', 'x {env.user']) {
    const { problems } = substitute(written, {});
    assert.equal(problems.length, 1, `${written}: ${problems.join('; ')}`);
    assert.match(problems[0]!, /is not a reference/);
  }
  for (const text of ['run({env.prod && x)', '{env.prod.name', '{user.name']) {
    assert.deepEqual(substitute(text, {}).problems, [], text);
  }
});

test('the near-miss message says how to keep the text as it is', () => {
  assert.match(substitute('${env.HOME}', {}).problems[0]!, /backslash/);
});

test('a flow call limited away from its own role keeps the secrets of steps on another role', async () => {
  const flows = flow(
    `{ on: other, do: 'Type \${secrets.password}' }`,
    '{ on: other, device: { otp: { totp: password, save_as: code } } }',
  );
  for (const other of ['{ platform: ios }', '{}']) {
    const [tc] = await compile(['name: T', `devices: { droid: { platform: android }, other: ${other} }`, 'steps:', '  - Tap', '  - { flow: f, platform: ios }'], flows);
    assert.deepEqual(tc!.secrets, ['code', 'password'], other);
    assert.deepEqual(tc!.deviceSecrets, ['password'], other);
  }
  // A call nothing in can run still needs none, those passed in with: included.
  const dead = {
    '.apollo/flows/f.yaml': yaml('name: F', 'steps:', '  - Tap', "  - { flow: g, platform: ios, with: { p: '${secrets.password}' } }"),
    '.apollo/flows/g.yaml': yaml('name: G', 'params: [p]', 'steps:', "  - 'Type ${params.p}'"),
  };
  const [tc] = await compile(['name: T', 'platforms: [android]', 'steps:', '  - { flow: f }'], dead);
  assert.deepEqual(tc!.secrets, []);
});

test('a backslash inside a word stays, and the reference after it is filled in', async () => {
  const [tc] = await compile([
    'name: T',
    String.raw`params: [{ who: 'CORP\${variables.user}' }]`,
    'steps:',
    String.raw`  - 'Enter CORP\${variables.user} into C:\${variables.user}\${variables.user}'`,
    "  - 'Open .\\${variables.user} a_\\${variables.user} C$\\${variables.user} )\\${variables.user} C:\\\\${variables.user}'",
    "  - 'Type ${params.who}'",
    "  - { flow: f, with: { a: '${params.who}' } }",
    String.raw`  - { assert: { not_visible: 'CORP\${variables.user}' } }`,
  ], { '.apollo/flows/f.yaml': yaml('name: F', 'params: [a]', 'steps:', String.raw`  - 'Then ${'${params.a}'} and D\${params.a}'`) });
  assert.deepEqual(tc!.steps.slice(0, 4).map((s) => (s as { text: string }).text), [
    String.raw`Enter CORP\ann into C:\ann\ann`,
    String.raw`Open .\ann a_\ann C$\ann )\ann C:\\ann`,
    String.raw`Type CORP\ann`,
    String.raw`Then CORP\ann and D\CORP\ann`,
  ]);
  assert.deepEqual((tc!.steps[4] as { assert: unknown }).assert, { not_visible: String.raw`CORP\ann` });
  // A secret or memory reference there is filled in by the run, as before.
  const [withSecret] = await compile(['name: T', 'steps:', String.raw`  - 'Enter CORP\${secrets.password}'`]);
  assert.equal((withSecret!.steps[0] as { text: string }).text, String.raw`Enter CORP\${secrets.password}`);
  assert.deepEqual(withSecret!.secrets, ['password']);
  // Where a word starts, the backslash still keeps the reference as written.
  for (const before of ['', ' ', '"', "'", '`', '‘', '“', '„', '«', '(', '[', '<', '=']) {
    const { text, problems } = substitute(`${before}\\\${variables.user}`, { variables: { user: 'ann' } });
    assert.deepEqual([text, problems], [`${before}\${variables.user}`, []], JSON.stringify(before));
  }
  // An env value cannot hold a reference there either.
  await assert.rejects(compile(['name: T', 'steps: [Tap]'], { '.apollo/env/dev.yaml': yaml(String.raw`variables: { p: 'C:\${variables.x}' }`) }), /cannot reference \$\{variables\.x\}/);
});
