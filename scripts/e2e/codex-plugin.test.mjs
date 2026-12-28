// The plugin ZIP for OpenAI's directory (scripts/pack-plugin.mjs), unpacked where nothing else is
// installed: it holds the Codex manifest and no other, its .mcp.json starts the server the way Codex
// does (in the plugin's folder), and the server works on the project the agent names.
// Run with `npm run test:npm-package` (after `npm run build`). Needs `zip` and `unzip`. CI runs it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VERSION = '0.0.0-smoke.2';

test('the Codex plugin ZIP runs its own server, with no dependency to install, on the project the agent names', { timeout: 120_000 }, async (t) => {
  const work = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-plugin-test-')));
  t.after(() => rm(work, { recursive: true, force: true }));
  const pkg = path.join(work, 'package');
  const zip = path.join(work, 'plugin.zip');
  await run(process.execPath, [path.join(root, 'scripts/pack-npm.mjs'), '--version', VERSION, '--out', pkg]);
  // Without the drivers it is no plugin to ship: only on request.
  await assert.rejects(run(process.execPath, [path.join(root, 'scripts/pack-plugin.mjs'), '--package', pkg, '--out', zip]), /app-debug\.apk is not in the package/);
  assert.equal(existsSync(zip), false);
  await run(process.execPath, [path.join(root, 'scripts/pack-plugin.mjs'), '--package', pkg, '--out', zip, '--without-drivers']);
  const plugin = path.join(work, 'plugin');
  await run('unzip', ['-q', zip, '-d', plugin]);

  assert.deepEqual(readdirSync(plugin).sort(), ['.codex-plugin', '.mcp.json', 'LICENSE', 'README.md', 'assets', 'server', 'skills']);
  const json = async (file) => JSON.parse(await readFile(file, 'utf8'));
  const manifest = await json(path.join(plugin, '.codex-plugin/plugin.json'));
  assert.deepEqual(manifest, { ...(await json(path.join(root, 'plugins/apollo-run/.codex-plugin/plugin.json'))), version: VERSION });
  for (const file of [manifest.skills, manifest.mcpServers, manifest.interface.logo, manifest.interface.composerIcon]) assert.ok(existsSync(path.join(plugin, file)), file);
  assert.deepEqual(readdirSync(path.join(plugin, 'skills')).sort(), readdirSync(path.join(root, 'skills')).sort());
  const licenses = await readFile(path.join(plugin, 'server/THIRD_PARTY_LICENSES'), 'utf8');
  for (const dep of Object.keys((await json(path.join(pkg, 'package.json'))).dependencies)) assert.ok(licenses.includes(`\n${dep}@`), `the license of ${dep}`);

  const project = path.join(work, 'project');
  await mkdir(path.join(project, '.apollo/tests'), { recursive: true });
  await writeFile(path.join(project, '.apollo/tests/opens.yaml'), 'name: Opens\nsteps:\n  - Open the app\n');
  const home = path.join(work, 'home');
  await mkdir(home);

  const { command, args, cwd } = (await json(path.join(plugin, '.mcp.json'))).mcpServers.apollo;
  assert.equal(command, 'node');
  const server = spawn(process.execPath, args, { cwd: path.resolve(plugin, cwd), env: { PATH: process.env.PATH, HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => server.on('exit', resolve));
  t.after(() => server.kill());
  let stderr = '';
  server.stderr.on('data', (chunk) => { stderr += chunk; });
  const waiting = new Map();
  createInterface({ input: server.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    waiting.get(message.id)?.(message);
  });
  let id = 0;
  const request = (method, params) => new Promise((resolve, reject) => {
    const n = ++id;
    waiting.set(n, (message) => (message.error ? reject(new Error(JSON.stringify(message.error))) : resolve(message.result)));
    void exited.then((code) => reject(new Error(`the server exited ${code}: ${stderr}`)));
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: n, method, params })}\n`);
  });
  const call = (name, input = {}) => request('tools/call', { name, arguments: input });

  const hello = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
  assert.equal(hello.serverInfo.version, VERSION);
  server.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  assert.equal((await request('tools/list', {})).tools[0].name, 'set_workspace');

  const early = await call('list_tests');
  assert.equal(early.isError, true);
  assert.match(early.content[0].text, /^refused: .*set_workspace/);
  const chosen = await call('set_workspace', { path: project });
  assert.equal(chosen.structuredContent.workspace.root, project);
  assert.deepEqual((await call('list_tests')).structuredContent.tests.map((x) => x.id), ['opens']);
  // Loads the dependencies a listing does not: the drivers' gRPC client and the providers.
  const checks = (await call('diagnose_setup')).structuredContent.checks;
  assert.equal(checks.find((c) => c.id === 'workspace')?.status, 'ok');

  server.stdin.end();
  assert.equal(await exited, 0, stderr);
});
