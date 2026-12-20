import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { SpecError } from './errors.js';
import { makeTree, yaml } from './test-helpers.js';
import { assertWithin, findWorkspace, isWithin, listTestFiles, sanitizeId, workspaceAt } from './workspace.js';

test('findWorkspace walks up to the directory holding .apollo/', async () => {
  const root = await makeTree({ '.apollo/tests/a.yaml': 'x', 'src/deep/file.txt': '' });
  const ws = await findWorkspace(path.join(root, 'src/deep'));
  assert.equal(ws.root, root);
  assert.equal(ws.testsDir, path.join(root, '.apollo/tests'));
  assert.equal(ws.flowsDir, path.join(root, '.apollo/flows'));
  assert.equal(ws.envDir, path.join(root, '.apollo/env'));
  assert.equal(ws.suitesDir, path.join(root, '.apollo/suites'));
});

test('apollo.config.yaml marks the root and may relocate directories', async () => {
  const root = await makeTree({
    'apollo.config.yaml': yaml('models: { planner: x }', 'paths:', '  tests: e2e/tests', '  flows: e2e/flows'),
    'e2e/tests/a.yaml': 'x',
  });
  const ws = await findWorkspace(path.join(root, 'e2e'));
  assert.equal(ws.configPath, path.join(root, 'apollo.config.yaml'));
  assert.equal(ws.testsDir, path.join(root, 'e2e/tests'));
  assert.equal(ws.flowsDir, path.join(root, 'e2e/flows'));
  assert.equal(ws.envDir, path.join(root, '.apollo/env'));
});

test('a config without paths uses the default layout', async () => {
  const root = await makeTree({ 'apollo.config.yaml': '' });
  assert.equal((await findWorkspace(root)).testsDir, path.join(root, '.apollo/tests'));
});

test('bad config paths are errors with lines; paths cannot leave the root', async () => {
  const bad = await makeTree({ 'apollo.config.yaml': yaml('paths:', '  test: x') });
  const err = await findWorkspace(bad).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues[0]!.field, 'paths.test');
  assert.equal(err.issues[0]!.line, 2);

  const escape = await makeTree({ 'apollo.config.yaml': yaml('paths:', '  tests: ../elsewhere') });
  await assert.rejects(findWorkspace(escape), /must stay inside/);
});

test('findWorkspace fails clearly when there is no workspace', async () => {
  const root = await makeTree({ 'a/b.txt': '' });
  // The temp dir's ancestors could hold a workspace on a dev machine; only assert when they do not.
  const err = await findWorkspace(path.join(root, 'a')).catch((e: unknown) => e);
  if (err instanceof Error) assert.match(err.message, /^No apollo workspace found from .*: run "apollo-run init" in the project root to start one \(or create \.apollo\/ or apollo\.config\.yaml there yourself\)\.$/);
});

test('listTestFiles finds YAML recursively, sorted, skipping hidden dirs', async () => {
  const root = await makeTree({
    '.apollo/tests/b.yaml': '',
    '.apollo/tests/a/z.yml': '',
    '.apollo/tests/a/readme.md': '',
    '.apollo/tests/.drafts/x.yaml': '',
  });
  await mkdir(path.join(root, '.apollo/tests/empty'));
  const files = await listTestFiles(workspaceAt(root));
  assert.deepEqual(files.map((f) => path.relative(path.join(root, '.apollo/tests'), f)), ['a/z.yml', 'b.yaml']);
  assert.deepEqual(await listTestFiles(workspaceAt(path.join(root, 'nope'))), []);
});

test('sanitizeId and assertWithin', () => {
  assert.equal(sanitizeId('auth/login flow.yaml'), 'auth/login flow');
  assert.equal(sanitizeId('a.b/c.yml'), 'a.b/c');
  assert.doesNotThrow(() => assertWithin('/a/b', '/a/b/c', 'x'));
  assert.throws(() => assertWithin('/a/b', '/a/bc', 'x'), /x must stay inside/);
  assert.throws(() => assertWithin('/a/b', '/a/b/../c', 'x'), /must stay inside/);
});

test('isWithin treats `..` only as a whole path segment', () => {
  const root = path.resolve('/ws/root');
  assert.equal(isWithin(root, root), true, 'equal paths');
  assert.equal(isWithin(`${root}/`, root), true, 'trailing slash on root');
  assert.equal(isWithin(root, `${root}/`), true, 'trailing slash on candidate');
  assert.equal(isWithin(`${root}/`, `${root}/a/b/`), true, 'nested, trailing slashes');
  assert.equal(isWithin(root, path.join(root, '..')), false, '..');
  assert.equal(isWithin(root, path.join(root, '../x')), false, '../x');
  assert.equal(isWithin(root, path.resolve('/ws/rootx')), false, 'sibling sharing a prefix');
  assert.equal(isWithin(root, path.join(root, '..x')), true, '..x is a name inside the root');
  assert.equal(isWithin(root, path.join(root, '..models.yaml')), true, '..models.yaml');
  assert.equal(isWithin(root, path.join(root, 'a/../../x')), false, 'escapes after normalisation');
});
