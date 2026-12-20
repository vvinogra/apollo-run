// The published package `apollo-run`, as a user gets it: scripts/pack-npm.mjs assembles it, `npm pack`
// makes the tarball and `npm install` puts it in an empty project. Checks that nothing installs
// `@apollo-run/*` (that scope on the registry is not ours), that the bins run, and that the runtime
// assets sit where the bundled code looks for them (proto, prompts, report viewer, skills).
// Run with `npm run test:npm-package` (after `npm run build`); it needs the npm registry for the
// third-party dependencies. CI runs it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VERSION = '0.0.0-smoke.1';

test('the npm package installs without @apollo-run/* and its CLI finds its assets', { timeout: 600_000 }, async (t) => {
  const work = await mkdtemp(path.join(tmpdir(), 'apollo-npm-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const out = path.join(work, 'package');
  await run(process.execPath, [path.join(root, 'scripts/pack-npm.mjs'), '--version', VERSION, '--out', out]);

  const manifest = JSON.parse(await readFile(path.join(out, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'apollo-run');
  assert.equal(manifest.private, undefined);
  assert.deepEqual(Object.keys(manifest.dependencies).filter((d) => d.startsWith('@apollo-run/')), []);

  const { stdout: packed } = await run('npm', ['pack', '--json', '--pack-destination', work], { cwd: out });
  const tarball = path.join(work, JSON.parse(packed)[0].filename);

  const project = path.join(work, 'project');
  await run('mkdir', [project]);
  await writeFile(path.join(project, 'package.json'), '{"name":"smoke","private":true}\n');
  await run('npm', ['install', '--no-audit', '--no-fund', tarball], { cwd: project, maxBuffer: 16 * 1024 * 1024 });

  assert.equal(existsSync(path.join(project, 'node_modules/@apollo-run')), false, 'no @apollo-run/* package may be installed');
  const pkg = path.join(project, 'node_modules/apollo-run');
  for (const asset of ['dist/bin.js', 'dist/app/main.js', 'static/index.html', 'prompts/planner.md', 'proto/apollo/driver.proto', 'addons/apollo_host.py', 'schemas/summary.v2.schema.json', 'NOTICE', 'LICENSE']) {
    assert.ok(existsSync(path.join(pkg, asset)), `${asset} is in the package`);
  }

  const bin = (name) => path.join(project, 'node_modules/.bin', name);
  const { stdout: version } = await run(bin('apollo-run'), ['--version']);
  assert.equal(version.trim(), VERSION);
  // One command only: `apollo-run` (the MCP server is its `mcp serve` subcommand).
  assert.deepEqual(manifest.bin, { 'apollo-run': 'dist/bin.js' });
  assert.equal(existsSync(bin('apollo')), false, 'no `apollo` bin is installed');
  const { stdout: help } = await run(bin('apollo-run'), ['--help']);
  assert.match(help, /apollo-run <command>/);
  assert.match(help, /mcp serve/);

  // `apollo-run mcp install --with-skills` copies the skills shipped next to dist/ and points the entry at this bin.
  const home = path.join(work, 'home');
  await run('mkdir', [home]);
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config') };
  await run(bin('apollo-run'), ['mcp', 'install', '--client', 'claude-code', '--with-skills'], { cwd: project, env });
  const skills = readdirSync(path.join(home, '.claude/skills')).sort();
  assert.deepEqual(skills, readdirSync(path.join(root, 'skills')).sort());
  const config = await readFile(path.join(home, '.claude.json'), 'utf8');
  assert.match(config, /apollo-run[\\/]+dist[\\/]+bin\.js/);
});
