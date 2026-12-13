import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { emptyEnv, listEnvNames, loadEnvFile, resolveEnv } from './env.js';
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
  const root = await makeTree({ '.appolo/env/dev.yaml': devEnv });
  const env = await loadEnvFile(path.join(root, '.appolo/env/dev.yaml'), { processEnv });
  assert.equal(env.name, 'dev');
  assert.deepEqual(env.app, { android: 'com.example.app', ios: 'com.example.App' });
  assert.deepEqual(env.variables, { base_url: 'https://dev.example.com', retries: '3' });
  assert.deepEqual(env.secretRefs, { email: 'APP_EMAIL', password: 'APP_PASSWORD' });
  assert.equal(env.vault.resolve('${secrets.password}'), 'hunter2!');
  assert.deepEqual(env.warnings, []);
});

test('a missing env var is a clear error with file, line, secret and variable', async () => {
  const root = await makeTree({ 'dev.yaml': devEnv });
  const err = await loadEnvFile(path.join(root, 'dev.yaml'), { processEnv: { APP_EMAIL: 'x@y.z' } }).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues.length, 1);
  assert.equal(err.issues[0]!.field, 'secrets.password');
  assert.equal(err.issues[0]!.line, 9);
  assert.match(err.message, /environment variable APP_PASSWORD is not set/);
});

test('every missing env var is reported at once; empty counts as missing', async () => {
  const root = await makeTree({ 'dev.yaml': devEnv });
  const err = await loadEnvFile(path.join(root, 'dev.yaml'), { processEnv: { APP_EMAIL: '' } }).catch((e: unknown) => e);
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

test('short secret values produce a warning', async () => {
  const root = await makeTree({ 'dev.yaml': yaml('secrets:', '  pin: ${PIN}') });
  const env = await loadEnvFile(path.join(root, 'dev.yaml'), { processEnv: { PIN: '12' } });
  assert.match(env.warnings[0]!, /secret "pin" is shorter than 3/);
});

test('resolveEnv: by name, by path, dev default, single default, none', async () => {
  const root = await makeTree({ '.appolo/env/dev.yaml': devEnv, '.appolo/env/staging.yml': yaml('variables: { a: b }') });
  const ws = workspaceAt(root);
  assert.equal((await resolveEnv(ws, 'staging', { processEnv })).variables.a, 'b');
  assert.equal((await resolveEnv(ws, undefined, { processEnv })).name, 'dev');
  const byPath = await resolveEnv(ws, '.appolo/env/staging.yml', { processEnv, cwd: root });
  assert.equal(byPath.name, 'staging');
  assert.deepEqual((await listEnvNames(ws)).map((e) => e.name), ['dev', 'staging']);

  const single = workspaceAt(await makeTree({ '.appolo/env/qa.yaml': yaml('variables: { a: 1 }') }));
  assert.equal((await resolveEnv(single)).name, 'qa');

  const none = workspaceAt(await makeTree({ '.appolo/tests/x.yaml': 'name: x' }));
  assert.deepEqual(await resolveEnv(none), emptyEnv());
});

test('resolveEnv: ambiguous default, unknown and unsafe names are errors', async () => {
  const ws = workspaceAt(await makeTree({ '.appolo/env/a.yaml': 'variables: {}', '.appolo/env/b.yaml': 'variables: {}' }));
  await assert.rejects(resolveEnv(ws), /several envs.*Available: a, b/);
  await assert.rejects(resolveEnv(ws, 'prod'), /env "prod" not found.*available: a, b/);
  await assert.rejects(resolveEnv(ws, '..'), /invalid env name/);
  await assert.rejects(resolveEnv(ws, '-rf'), /invalid env name/);
});
