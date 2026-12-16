import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { compileTestFile, type CompiledTest } from './compile.js';
import { emptyEnv, loadEnvFile } from './env.js';
import { SpecError } from './errors.js';
import { makeTree, yaml } from './test-helpers.js';
import { workspaceAt } from './workspace.js';

const ENV = yaml(
  'app:',
  '  android: com.example.app',
  'secrets:',
  '  login_seed: ${LOGIN_SEED}',
  '  mail_key: ${MAIL_KEY}',
  'inboxes:',
  '  qa:',
  '    provider: mailosaur',
  '    server: abc123',
  '    api_key: ${secrets.mail_key}',
  '  local:',
  '    provider: mailpit',
  '    url: http://127.0.0.1:8025',
);

async function compile(testYaml: string, extra: Record<string, string> = {}, opts: { noEnv?: boolean } = {}): Promise<CompiledTest[]> {
  const root = await makeTree({ '.apollo/env/dev.yaml': ENV, '.apollo/tests/t.yaml': testYaml, ...extra });
  const env = opts.noEnv ? undefined : await loadEnvFile(path.join(root, '.apollo/env/dev.yaml'), {
    processEnv: { LOGIN_SEED: 'JBSWY3DPEHPK3PXP', MAIL_KEY: 'mailosaur-key-123' },
  });
  return compileTestFile(path.join(root, '.apollo/tests/t.yaml'), { workspace: workspaceAt(root), ...(env ? { env } : {}) });
}

async function compileError(testYaml: string, extra: Record<string, string> = {}, opts: { noEnv?: boolean } = {}): Promise<string> {
  const err = await compile(testYaml, extra, opts).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError, String(err));
  return err.message;
}

const PNG = '\x89PNG\r\n\x1a\nxx';

test('device steps compile to device actions; save_as names become runtime secrets', async () => {
  const [tc] = await compile(yaml(
    'name: Device',
    'steps:',
    '  - device: { biometric: match }',
    '  - device: { network: offline }',
    '  - device: { network: { speed: edge, delay: umts } }',
    '  - device: { push: { title: "Sale", body: "50% off", data: { id: 42 }, android_action: com.example.app.PUSH } }',
    '  - device: { image: { file: ../fixtures/qr.png, to: camera } }',
    '  - device: { otp: { totp: login_seed, digits: 8, save_as: code } }',
    '  - device: { otp: { email: { inbox: qa, to: user@example.test, subject: Your code }, save_as: mail_code } }',
    '  - type ${secrets.code} and ${secrets.mail_code} into the code field',
  ), { '.apollo/fixtures/qr.png': PNG });
  const actions = tc!.steps.filter((s) => s.kind === 'device').map((s) => s.kind === 'device' && s.action);
  assert.deepEqual(actions.slice(0, 4), [
    { type: 'biometric', result: 'match' },
    { type: 'network', mode: 'offline' },
    { type: 'network', speed: 'edge', delay: 'umts' },
    { type: 'push', title: 'Sale', body: '50% off', data: { id: '42' }, androidAction: 'com.example.app.PUSH' },
  ]);
  const image = actions[4] as { type: string; file: string; to: string };
  assert.equal(image.type, 'image');
  assert.ok(path.isAbsolute(image.file) && image.file.endsWith(`${path.sep}qr.png`));
  assert.equal(image.file, realpathSync(image.file));
  assert.deepEqual(actions[5], { type: 'totp', secret: 'login_seed', digits: 8, saveAs: 'code' });
  assert.deepEqual(actions[6], { type: 'email_otp', inbox: 'qa', to: 'user@example.test', subject: 'Your code', saveAs: 'mail_code' });
  assert.deepEqual(tc!.runtimeSecrets, ['code', 'mail_code']);
  assert.deepEqual(tc!.secrets, ['code', 'mail_code'], 'seeds and inbox keys are not in the typing scope');
  assert.deepEqual(tc!.deviceSecrets, ['login_seed', 'mail_key']);
  assert.equal(tc!.steps.at(-1)!.kind === 'action' && tc!.steps.at(-1)!.kind, 'action');
});

test('a device step takes exactly one action; the error names the step line', async () => {
  const two = await compileError(yaml('name: T', 'steps:', '  - device: { biometric: match, network: offline }'));
  assert.match(two, /t\.yaml:3.*exactly one action, got biometric and network/);
  const none = await compileError(yaml('name: T', 'steps:', '  - device: {}'));
  assert.match(none, /device needs one of/);
  const bad = await compileError(yaml('name: T', 'steps:', '  - device: { network: { speed: warp } }'));
  assert.match(bad, /t\.yaml:3/);
});

test('a saved code is a secret only after the step that saves it', async () => {
  const early = await compileError(yaml(
    'name: T',
    'steps:',
    '  - type ${secrets.code}',
    '  - device: { otp: { totp: login_seed, save_as: code } }',
  ));
  assert.match(early, /t\.yaml:3.*unknown secret \$\{secrets\.code\}/);
});

test('otp needs known secrets, inboxes and names that do not shadow env secrets', async () => {
  assert.match(await compileError(yaml('name: T', 'steps:', '  - device: { otp: { totp: nope, save_as: c1 } }')), /unknown secret "nope"/);
  assert.match(await compileError(yaml('name: T', 'steps:', '  - device: { otp: { email: { inbox: other }, save_as: c1 } }')), /unknown inbox "other"; the env file declares qa, local/);
  assert.match(await compileError(yaml('name: T', 'steps:', '  - device: { otp: { totp: login_seed, save_as: mail_key } }')), /already a secret of the env file/);
  assert.match(await compileError(yaml('name: T', 'steps:', '  - device: { otp: { email: { inbox: qa, pattern: "(" }, save_as: c1 } }')), /invalid pattern/);
  assert.match(await compileError(yaml('name: T', 'steps:', '  - device: { otp: { totp: login_seed, save_as: c1 } }'), {}, { noEnv: true }), /otp needs an environment/);
  // Saving the same name twice is allowed: the later code replaces the earlier.
  const [tc] = await compile(yaml('name: T', 'steps:', '  - device: { otp: { totp: login_seed, save_as: c1 } }', '  - device: { otp: { totp: login_seed, save_as: c1 } }'));
  assert.deepEqual(tc!.runtimeSecrets, ['c1']);
});

test('image files must exist inside the project and be PNG or JPEG files', async () => {
  assert.match(await compileError(yaml('name: T', 'steps:', '  - device: { image: { file: missing.png, to: gallery } }')), /image missing\.png not found/);
  assert.match(await compileError(yaml('name: T', 'steps:', '  - device: { image: { file: notes.txt, to: gallery } }'), { '.apollo/tests/notes.txt': 'x' }), /must be a \.png/);
  const outside = await makeTree({ 'secret.png': PNG });
  assert.match(await compileError(yaml('name: T', 'steps:', `  - device: { image: { file: ${path.join(outside, 'secret.png')}, to: gallery } }`)), /must be inside the project/);
});

test('without an env, non-secret device steps still compile', async () => {
  const [tc] = await compile(yaml('name: T', 'steps:', '  - device: { biometric: no_match }'), {}, { noEnv: true });
  assert.equal(tc!.runtimeSecrets, undefined);
  assert.deepEqual(emptyEnv().inboxes, {});
});

test('env inboxes must reference declared secrets', async () => {
  const root = await makeTree({ 'dev.yaml': yaml('inboxes:', '  qa:', '    provider: mailosaur', '    server: s', '    api_key: ${secrets.missing}') });
  const err = await loadEnvFile(path.join(root, 'dev.yaml'), { processEnv: {} }).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.match(err.message, /unknown secret \$\{secrets\.missing\}/);
});

test('device steps in flows, on roles, with memory and params', async () => {
  const [a, b] = await compile(yaml(
    'name: Flows',
    'devices: { alice: {}, bob: {} }',
    'params: [{ who: a }, { who: b }]',
    'steps:',
    '  - remember: { as: title, text_of: the title }',
    '  - flow: otp',
    '  - on: bob',
    '    device: { push: { title: "${memory.title} ${params.who}", body: hi } }',
    '  - type ${secrets.c1}',
  ), { '.apollo/flows/otp.yaml': yaml('steps:', '  - device: { otp: { totp: login_seed, save_as: c1 } }', '  - device: { image: { file: qr.png, to: gallery } }'), '.apollo/flows/qr.png': PNG });
  for (const tc of [a!, b!]) assert.deepEqual(tc.runtimeSecrets, ['c1']);
  const push = b!.steps.find((s) => s.kind === 'device' && s.action.type === 'push');
  assert.ok(push && push.kind === 'device');
  assert.equal(push.device, 'bob');
  assert.deepEqual(push.action, { type: 'push', title: '${memory.title} b', body: 'hi' });
  const image = a!.steps.find((s) => s.kind === 'device' && s.action.type === 'image');
  assert.ok(image && image.kind === 'device' && image.action.type === 'image' && image.action.file.endsWith(`flows${path.sep}qr.png`), 'relative to the flow file');
});

test('a symlinked image pointing outside the project is refused', async () => {
  const { symlinkSync } = await import('node:fs');
  const outside = await makeTree({ 'x.png': PNG });
  const root = await makeTree({ '.apollo/env/dev.yaml': ENV, '.apollo/tests/t.yaml': yaml('name: T', 'steps:', '  - device: { image: { file: link.png, to: gallery } }') });
  symlinkSync(path.join(outside, 'x.png'), path.join(root, '.apollo/tests/link.png'));
  const err = await compileTestFile(path.join(root, '.apollo/tests/t.yaml'), { workspace: workspaceAt(root) }).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.match(err.message, /must be inside the project/);
});
