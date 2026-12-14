import assert from 'node:assert/strict';
import { symlink } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { CompiledTest } from './compile.js';
import { SpecError } from './errors.js';
import { selectTestFiles } from './selection.js';
import { filterTests, loadSuite, planRun } from './suite.js';
import { makeTree, yaml } from './test-helpers.js';
import { findWorkspace, workspaceAt } from './workspace.js';

const fake = (name: string, tags: string[], platforms?: ('android' | 'ios')[]): CompiledTest => ({
  id: name, name, file: `${name}.yaml`, relativePath: `${name}.yaml`, tags, platforms, retries: 0,
  setup: [], steps: [], expected_state: [], teardown: [], secrets: [],
});

test('an iOS-only test on Android is skipped with a reason', () => {
  const r = filterTests([fake('ios-only', [], ['ios']), fake('both', [])], { platform: 'android' });
  assert.deepEqual(r.selected.map((t) => t.name), ['both']);
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0]!.test.name, 'ios-only');
  assert.match(r.skipped[0]!.reason, /runs on ios only; the device is android/);
  assert.deepEqual(filterTests([fake('ios-only', [], ['ios'])], { platform: 'ios' }).skipped, []);
});

test('--tag selects any matching tag; --exclude-tag wins', () => {
  const tests = [fake('a', ['smoke']), fake('b', ['smoke', 'slow']), fake('c', ['auth']), fake('d', [])];
  const names = (r: ReturnType<typeof filterTests>) => r.selected.map((t) => t.name);
  assert.deepEqual(names(filterTests(tests, { tags: ['smoke'] })), ['a', 'b']);
  assert.deepEqual(names(filterTests(tests, { tags: ['smoke', 'auth'] })), ['a', 'b', 'c']);
  assert.deepEqual(names(filterTests(tests, { tags: ['smoke'], excludeTags: ['slow'] })), ['a']);
  assert.deepEqual(names(filterTests(tests, { excludeTags: ['slow'] })), ['a', 'c', 'd']);
  assert.deepEqual(filterTests(tests, { tags: ['smoke'] }).excluded.map((t) => t.name), ['c', 'd']);
});

test('tag filters apply before the platform filter (excluded tests are not reported as skipped)', () => {
  const r = filterTests([fake('x', ['slow'], ['ios'])], { excludeTags: ['slow'], platform: 'android' });
  assert.deepEqual(r.skipped, []);
  assert.equal(r.excluded.length, 1);
});

const tree = {
  '.appolo/tests/auth/login.yaml': yaml('name: Login', 'tags: [smoke, auth]', 'steps: [Log in]'),
  '.appolo/tests/auth/logout.yaml': yaml('name: Logout', 'tags: [auth]', 'platforms: [ios]', 'steps: [Log out]'),
  '.appolo/tests/cart/add.yaml': yaml('name: Add', 'tags: [smoke, slow]', 'params: [{ item: a }, { item: b }]', 'steps: ["Add ${params.item}"]'),
  '.appolo/suites/smoke.yaml': yaml('name: Smoke', 'tests: ["**/*.yaml"]', 'tags: [smoke]', 'exclude_tags: [slow]'),
};

test('selectTestFiles: files, extensionless names, directories, globs, prefixes, commas', async () => {
  const root = await makeTree(tree);
  const ws = workspaceAt(root);
  const rel = (files: string[]) => files.map((f) => path.relative(ws.testsDir, f));
  assert.deepEqual(rel(await selectTestFiles(ws)), ['auth/login.yaml', 'auth/logout.yaml', 'cart/add.yaml']);
  assert.deepEqual(rel(await selectTestFiles(ws, ['auth/login'])), ['auth/login.yaml']);
  assert.deepEqual(rel(await selectTestFiles(ws, ['auth'])), ['auth/login.yaml', 'auth/logout.yaml']);
  assert.deepEqual(rel(await selectTestFiles(ws, ['**/log*.yaml'])), ['auth/login.yaml', 'auth/logout.yaml']);
  assert.deepEqual(rel(await selectTestFiles(ws, ['.appolo/tests/cart/add.yaml,auth/login.yaml'])), ['cart/add.yaml', 'auth/login.yaml']);
  assert.deepEqual(rel(await selectTestFiles(ws, ['auth/login.yaml', 'auth/*.yaml'])), ['auth/login.yaml', 'auth/logout.yaml']);
});

test('selectTestFiles: errors for no match, typos and escapes', async () => {
  const ws = workspaceAt(await makeTree(tree));
  await assert.rejects(selectTestFiles(ws, ['nope/*.yaml']), /no tests matched/);
  await assert.rejects(selectTestFiles(ws, ['auth/logn.yaml']), /test not found: auth\/logn\.yaml\nDid you mean\?\n {2}- auth\/login\.yaml/);
  await assert.rejects(selectTestFiles(ws, ['../../etc/passwd']), /must stay inside/);
  await assert.rejects(selectTestFiles(ws, ['/etc/passwd']), /must stay inside/);
  await assert.rejects(selectTestFiles(workspaceAt(await makeTree({ 'x.txt': '' }))), /no YAML tests found/);
});

test('loadSuite reads .appolo/suites/<name>.yaml and rejects unsafe names', async () => {
  const ws = workspaceAt(await makeTree(tree));
  const suite = await loadSuite(ws, 'smoke');
  assert.equal(suite.name, 'Smoke');
  assert.deepEqual(suite.exclude_tags, ['slow']);
  await assert.rejects(loadSuite(ws, '..'), /invalid suite name/);
  await assert.rejects(loadSuite(ws, 'missing'), SpecError);
});

test('loadSuite: a suite name refuses a symlink out of the workspace, as .yaml and as the .yml fallback', async () => {
  const outside = await makeTree({ 'evil.yaml': yaml('name: Evil', 'tests: ["**/*.yaml"]') });
  const root = await makeTree({ '.appolo/suites/plain.yml': yaml('name: Plain', 'tests: [a.yaml]') });
  const ws = workspaceAt(root);
  assert.equal((await loadSuite(ws, 'plain')).name, 'Plain', 'a .yml suite inside the workspace loads');
  await symlink(path.join(outside, 'evil.yaml'), path.join(ws.suitesDir, 'evil.yml'));
  await symlink(path.join(outside, 'evil.yaml'), path.join(ws.suitesDir, 'bad.yaml'));
  await assert.rejects(loadSuite(ws, 'evil'), /suite file must stay inside .* symlink to a path outside/);
  await assert.rejects(loadSuite(ws, 'bad'), /suite file must stay inside .* symlink to a path outside/);
});

test('planRun: suite globs and tags, CLI tags, platform skips, params cases', async () => {
  const ws = workspaceAt(await makeTree(tree));
  const smoke = await planRun({ workspace: ws, suite: 'smoke', platform: 'android' });
  assert.deepEqual(smoke.selected.map((t) => t.name), ['Login']);
  assert.equal(smoke.env.name, 'none');

  const all = await planRun({ workspace: ws, platform: 'android' });
  assert.deepEqual(all.selected.map((t) => t.name), ['Login', 'Add [item=a]', 'Add [item=b]']);
  assert.deepEqual(all.skipped.map((s) => s.test.name), ['Logout']);

  const auth = await planRun({ workspace: ws, selectors: ['auth'], tags: ['auth'], excludeTags: ['smoke'] });
  assert.deepEqual(auth.selected.map((t) => t.name), ['Logout']);
});

test('planRun reports every invalid file in one error', async () => {
  const ws = workspaceAt(
    await makeTree({ '.appolo/tests/a.yaml': yaml('name: a', 'retries: -1', 'steps: [x]'), '.appolo/tests/b.yaml': yaml('name: b') }),
  );
  const err = await planRun({ workspace: ws }).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.deepEqual(err.issues.map((i) => `${path.basename(i.file)}:${i.field}`), ['a.yaml:retries', 'b.yaml:steps']);
});

test('the examples workspace loads: env, flows, params and suites', async () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const ws = await findWorkspace(path.resolve(here, '../../../examples'));
  const plan = await planRun({
    workspace: ws,
    env: 'dev',
    platform: 'android',
    processEnv: { APP_TEST_EMAIL: 'qa@example.com', APP_TEST_PASSWORD: 'hunter2!' },
  });
  assert.ok(plan.selected.length >= 3, plan.selected.map((t) => t.name).join(', '));
  assert.ok(plan.selected.some((t) => t.params), 'an example uses params');
  assert.ok(plan.selected.some((t) => t.steps.some((s) => s.source.flows.length > 0)), 'an example uses a flow');
  assert.doesNotMatch(JSON.stringify(plan.selected), /hunter2|qa@example\.com/);
  const smoke = await planRun({ workspace: ws, suite: 'smoke', env: plan.env });
  assert.ok(smoke.selected.length >= 1);
});
