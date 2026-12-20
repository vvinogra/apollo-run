import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { emptyEnv, listEnvNames, loadEnvFile, requireSecrets, resolveEnv } from './env.js';
import { SpecError } from './errors.js';
import { makeTree, yaml } from './test-helpers.js';
import { workspaceAt } from './workspace.js';

const devEnv = yaml(
  'app:',
  '  android: com.example.app',
  '  ios: com.example.App',
  'variables:',
  '  base_url: https://dev.example.com',
  '  retries: 3',
  'secrets:',
  '  email: ${APP_EMAIL}',
  '  password: ${APP_PASSWORD}',
);
const processEnv = { APP_EMAIL: 'qa@example.com', APP_PASSWORD: 'hunter2!' };

test('loads app ids, variables and secrets from the process env', async () => {
  const root = await makeTree({ '.apollo/env/dev.yaml': devEnv });
  const env = await loadEnvFile(path.join(root, '.apollo/env/dev.yaml'), { processEnv });
  assert.equal(env.name, 'dev');
  assert.deepEqual(env.app, { android: 'com.example.app', ios: 'com.example.App' });
  assert.deepEqual(env.variables, { base_url: 'https://dev.example.com', retries: '3' });
  assert.deepEqual(env.secretRefs, { email: 'APP_EMAIL', password: 'APP_PASSWORD' });
  assert.equal(env.vault.resolve('${secrets.password}'), 'hunter2!');
  assert.deepEqual(env.warnings, []);
});

test('app_file and symbols resolve per platform from the env file\'s directory', async () => {
  const root = await makeTree({
    '.apollo/env/rel.yaml': yaml('app:', '  android: com.example.app', 'app_file:', '  android: ../../build/app.apk', 'symbols:', '  android: ../../build/mapping.txt', '  ios: /abs/App.app.dSYM'),
  });
  const env = await loadEnvFile(path.join(root, '.apollo/env/rel.yaml'), { processEnv });
  assert.deepEqual(env.appFile, { android: path.join(root, 'build/app.apk') });
  assert.deepEqual(env.symbols, { android: path.join(root, 'build/mapping.txt'), ios: path.resolve('/abs/App.app.dSYM') });
  const bad = await makeTree({ 'dev.yaml': yaml('symbols:', '  windows: x') });
  await assert.rejects(loadEnvFile(path.join(bad, 'dev.yaml'), { processEnv }), SpecError);
});

test('a missing env var is a clear error with file, line, secret and variable (when required)', async () => {
  const root = await makeTree({ 'dev.yaml': devEnv });
  const env = await loadEnvFile(path.join(root, 'dev.yaml'), { processEnv: { APP_EMAIL: 'x@y.z' } });
  assert.deepEqual(Object.keys(env.missingSecrets), ['password']);
  assert.doesNotThrow(() => requireSecrets(env, ['email']));
  const err = (() => {
    try {
      requireSecrets(env, ['email', 'password']);
    } catch (e) {
      return e;
    }
  })();
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues.length, 1);
  assert.equal(err.issues[0]!.field, 'secrets.password');
  assert.equal(err.issues[0]!.line, 9);
  assert.match(err.message, /environment variable APP_PASSWORD is not set/);
});

test('every missing env var is reported at once; empty counts as missing', async () => {
  const root = await makeTree({ 'dev.yaml': devEnv });
  const env = await loadEnvFile(path.join(root, 'dev.yaml'), { processEnv: { APP_EMAIL: '' } });
  const err = (() => {
    try {
      requireSecrets(env, ['email', 'password']);
    } catch (e) {
      return e;
    }
  })();
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues.length, 2);
  assert.match(err.message, /APP_EMAIL is empty/);
});

test('secret values must be exactly ${ENV_VAR}', async () => {
  const root = await makeTree({ 'dev.yaml': yaml('secrets:', '  password: hunter2') });
  const err = await loadEnvFile(path.join(root, 'dev.yaml'), { processEnv }).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues[0]!.field, 'secrets.password');
  assert.equal(err.issues[0]!.line, 2);
  assert.match(err.message, /must be exactly \$\{ENV_VAR\}/);
});

test('unknown keys in env files are rejected', async () => {
  const root = await makeTree({ 'dev.yaml': yaml('apps: {}') });
  const err = await loadEnvFile(path.join(root, 'dev.yaml'), { processEnv }).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues[0]!.field, 'apps');
});

test('short secret values are an error unless explicitly allowed (then a warning)', async () => {
  const root = await makeTree({ 'dev.yaml': yaml('secrets:', '  pin: ${PIN}') });
  const err = await loadEnvFile(path.join(root, 'dev.yaml'), { processEnv: { PIN: '12' } }).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues[0]!.line, 2);
  assert.match(err.message, /shorter than 3 characters.*use a longer value/);
  const env = await loadEnvFile(path.join(root, 'dev.yaml'), { processEnv: { PIN: '12' }, allowShortSecrets: true });
  assert.match(env.warnings[0]!, /secret "pin" is shorter than 3/);
});

test('unset secrets do not fail loading; they fail only when used (scoped vault names the env var)', async () => {
  const root = await makeTree({ 'dev.yaml': devEnv });
  const env = await loadEnvFile(path.join(root, 'dev.yaml'), { processEnv: { APP_EMAIL: 'qa@example.com' } });
  assert.equal(env.vault.forTest(['email']).resolve('${secrets.email}'), 'qa@example.com');
  assert.throws(() => env.vault.forTest(['password']), /secret "password" has no value: environment variable APP_PASSWORD is not set/);
});

test('env variable values cannot hold placeholders; numbers keep their source text', async () => {
  const root = await makeTree({
    'bad.yaml': yaml('variables:', '  v: "${secrets.other}"', '  w: "x ${variables.v}"', '  m: "${memory.code}"', 'secrets:', '  other: ${OTHER}'),
    'ok.yaml': yaml('variables:', '  zip: 01234', '  big: 1234567890123456789', '  ratio: 1.50', '  flag: true'),
  });
  const err = await loadEnvFile(path.join(root, 'bad.yaml'), { processEnv: { OTHER: 'topsecret' } }).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.deepEqual(err.issues.map((i) => [i.field, i.line]), [['variables.v', 2], ['variables.w', 3], ['variables.m', 4]]);
  assert.match(err.message, /cannot reference \$\{secrets\.other\}/);
  assert.match(err.message, /cannot reference \$\{memory\.code\}/);
  const ok = await loadEnvFile(path.join(root, 'ok.yaml'), { processEnv: {} });
  assert.deepEqual(ok.variables, { zip: '01234', big: '1234567890123456789', ratio: '1.50', flag: 'true' });
});

test('resolveEnv: by name, by path, dev default, single default, none', async () => {
  const root = await makeTree({ '.apollo/env/dev.yaml': devEnv, '.apollo/env/staging.yml': yaml('variables: { a: b }') });
  const ws = workspaceAt(root);
  assert.equal((await resolveEnv(ws, 'staging', { processEnv })).variables.a, 'b');
  assert.equal((await resolveEnv(ws, undefined, { processEnv })).name, 'dev');
  const byPath = await resolveEnv(ws, '.apollo/env/staging.yml', { processEnv, cwd: root });
  assert.equal(byPath.name, 'staging');
  assert.deepEqual((await listEnvNames(ws)).map((e) => e.name), ['dev', 'staging']);

  const single = workspaceAt(await makeTree({ '.apollo/env/qa.yaml': yaml('variables: { a: 1 }') }));
  assert.equal((await resolveEnv(single)).name, 'qa');

  const none = workspaceAt(await makeTree({ '.apollo/tests/x.yaml': 'name: x' }));
  assert.deepEqual(await resolveEnv(none), emptyEnv());
});

test('resolveEnv: ambiguous default, unknown and unsafe names are errors', async () => {
  const ws = workspaceAt(await makeTree({ '.apollo/env/a.yaml': 'variables: {}', '.apollo/env/b.yaml': 'variables: {}' }));
  await assert.rejects(resolveEnv(ws), /several envs.*Available: a, b/);
  await assert.rejects(resolveEnv(ws, 'prod'), /env "prod" not found.*available: a, b/);
  await assert.rejects(resolveEnv(ws, '..'), /invalid env name/);
  await assert.rejects(resolveEnv(ws, '-rf'), /invalid env name/);
});
