// `--choose-workspace`: the agent names the project with set_workspace. The server starts outside
// the project (as a plugin's folder is), and nothing is looked for there.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { serverInstructions } from './server.js';
import { TOOL_GROUPS } from './tools/groups.js';
import { BUILTIN_TOOLS } from './tools/index.js';
import { acquire, call, refused, world } from './test-support/host-world.js';

const TEST_FILE = { '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Open the app\n' };
const NOT_SET = /^refused: no project is set: call set_workspace /;

test('set_workspace is exposed, first, only by a server that lets the agent choose', async (t) => {
  const plain = await world(t, TEST_FILE);
  assert.deepEqual((await plain.client.listTools()).tools.map((x) => x.name), BUILTIN_TOOLS.map((x) => x.name));
  assert.doesNotMatch(plain.client.getInstructions() ?? '', /set_workspace/);

  const w = await world(t, TEST_FILE, { chooseWorkspace: true });
  assert.deepEqual((await w.client.listTools()).tools.map((x) => x.name), ['set_workspace', ...BUILTIN_TOOLS.map((x) => x.name)]);
  assert.equal(w.client.getInstructions(), serverInstructions(TOOL_GROUPS, true));
  assert.match(w.client.getInstructions() ?? '', /First call `set_workspace` with the absolute path/);
});

test('until the project is set, the tools that need it say to call set_workspace and lease nothing; then they work in it', async (t) => {
  const w = await world(t, TEST_FILE, { chooseWorkspace: true });
  const info = await call<{ workspace: unknown; workspaceProblem: string }>(w, 'get_server_info', {});
  assert.equal(info.out.workspace, null);
  assert.match(info.out.workspaceProblem, /call set_workspace/);
  for (const [name, args] of [['list_tests', {}], ['run_tests', {}], ['acquire_device', { app: 'com.example.shop' }], ['diagnose_setup', {}]] as const) {
    await refused(w, name, args, NOT_SET);
  }
  assert.equal(w.drivers.length, 0);

  const { out } = await call<{ workspace: { root: string } }>(w, 'set_workspace', { path: path.join(w.root, '.apollo', 'tests') });
  assert.equal(out.workspace.root, w.root, 'found upward from the path');
  const listed = await call<{ tests: { id: string }[] }>(w, 'list_tests', {});
  assert.deepEqual(listed.out.tests.map((x) => x.id), ['a']);
});

test('set_workspace refuses a relative path and one that is no directory, and keeps the project it had', async (t) => {
  const w = await world(t, TEST_FILE, { chooseWorkspace: true });
  await call(w, 'set_workspace', { path: w.root });
  await refused(w, 'set_workspace', { path: 'proj' }, /^invalid: path must be absolute/);
  await refused(w, 'set_workspace', { path: path.join(w.root, 'missing') }, /^not_found: .*missing is not a directory/);
  await refused(w, 'set_workspace', { path: path.join(w.root, '.apollo/tests/a.yaml') }, /^not_found: /);
  const info = await call<{ workspace: { root: string } }>(w, 'get_server_info', {});
  assert.equal(info.out.workspace.root, w.root);
});

test('set_workspace: a project with no workspace is set, and the result says how to start one', async (t) => {
  const w = await world(t, TEST_FILE, { chooseWorkspace: true });
  const { out } = await call<{ workspace: unknown; workspaceProblem: string }>(w, 'set_workspace', { path: w.home });
  assert.equal(out.workspace, null);
  assert.match(out.workspaceProblem, /No apollo workspace found from .*apollo-run init/);
});

test('set_workspace: the project cannot change under a host session; naming the same one again is fine', async (t) => {
  const w = await world(t, TEST_FILE, { chooseWorkspace: true });
  const other = path.join(path.dirname(w.root), 'other');
  await mkdir(path.join(other, '.apollo'), { recursive: true });
  await writeFile(path.join(other, 'apollo.config.yaml'), 'paths: {}\n');
  await call(w, 'set_workspace', { path: w.root });
  const session = await acquire(w);
  await refused(w, 'set_workspace', { path: other }, /^busy: host session .* call release_device first/);
  await call(w, 'set_workspace', { path: w.root });
  await call(w, 'release_device', { session });
  const { out } = await call<{ workspace: { root: string } }>(w, 'set_workspace', { path: other });
  assert.equal(out.workspace.root, other);
});
