// The published package `apollo-run`, as a user gets it: scripts/pack-npm.mjs assembles it, `npm pack`
// makes the tarball and `npm install` puts it in an empty project. Checks that nothing installs
// `@apollo-run/*` (that scope on the registry is not ours), that the bins run, and that the runtime
// assets sit where the bundled code looks for them (proto, prompts, report viewer, skills). It also
// checks the start: `--version`, `--help` and a usage error answer from a copy of the package that has
// no dependency installed, so they load no third-party module.
// Run with `npm run test:npm-package` (after `npm run build`); it needs the npm registry for the
// third-party dependencies. CI runs it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { describeEager, eagerExternals } from '../bundle-graph.mjs';

const run = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const VERSION = '0.0.0-smoke.1';
const EXIT_USAGE = 2;

/** Runs a command to its end, whatever its exit code. */
function outcome(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { maxBuffer: 16 * 1024 * 1024, ...options }, (err, stdout, stderr) => {
      if (err && typeof err.code !== 'number') reject(err);
      else resolve({ code: err ? err.code : 0, stdout, stderr });
    });
  });
}

test('the npm package installs without @apollo-run/* and its CLI finds its assets', { timeout: 600_000 }, async (t) => {
  const work = await mkdtemp(path.join(tmpdir(), 'apollo-npm-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const out = path.join(work, 'package');
  await run(process.execPath, [path.join(root, 'scripts/pack-npm.mjs'), '--version', VERSION, '--out', out]);

  const manifest = JSON.parse(await readFile(path.join(out, 'package.json'), 'utf8'));
  assert.equal(manifest.name, 'apollo-run');
  assert.equal(manifest.private, undefined);
  assert.deepEqual(Object.keys(manifest.dependencies).filter((d) => d.startsWith('@apollo-run/')), []);
  // The MCP registry lists the package only when its mcpName names server.json's server.
  assert.equal(manifest.mcpName, JSON.parse(await readFile(path.join(root, 'server.json'), 'utf8')).name);

  const { stdout: packed } = await run('npm', ['pack', '--json', '--pack-destination', work], { cwd: out });
  // npm 10 prints a list with one entry; npm 12 an object keyed by the package name.
  const listed = JSON.parse(packed);
  const tarball = path.join(work, (Array.isArray(listed) ? listed[0] : Object.values(listed)[0]).filename);

  const project = path.join(work, 'project');
  await run('mkdir', [project]);
  await writeFile(path.join(project, 'package.json'), '{"name":"smoke","private":true}\n');
  await run('npm', ['install', '--no-audit', '--no-fund', tarball], { cwd: project, maxBuffer: 16 * 1024 * 1024 });

  assert.equal(existsSync(path.join(project, 'node_modules/@apollo-run')), false, 'no @apollo-run/* package may be installed');
  const pkg = path.join(project, 'node_modules/apollo-run');
  for (const asset of ['dist/bin.js', 'dist/app/main.js', 'static/index.html', 'prompts/planner.md', 'proto/apollo/driver.proto', 'addons/apollo_host.py', 'addons/apollo_capture.py', 'schemas/summary.v2.schema.json', 'schemas/run-result.v1.schema.json', 'schemas/run-plan.v1.schema.json', 'schemas/cli-error.v1.schema.json', 'NOTICE', 'LICENSE']) {
    assert.ok(existsSync(path.join(pkg, asset)), `${asset} is in the package`);
  }
  // The code is dist/bin.js and its chunks, all in dist/ itself: each finds the assets relative to its own file.
  const code = readdirSync(path.join(pkg, 'dist'), { withFileTypes: true }).filter((e) => e.name !== 'app');
  assert.ok(code.length > 1, 'the bundle is split into chunks');
  assert.deepEqual(code.filter((e) => !e.isFile() || !e.name.endsWith('.js')).map((e) => e.name), [], 'dist/ holds only bin.js, its chunks and app/');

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

  // Commands that need the dependencies load them: a workspace made by `init`, listed, and the machine checked.
  const workspace = path.join(work, 'workspace');
  await mkdir(workspace);
  await run(bin('apollo-run'), ['init', '--android', 'com.example.app'], { cwd: workspace, env });
  const { stdout: listing } = await run(bin('apollo-run'), ['list', '--json'], { cwd: workspace, env });
  assert.deepEqual(JSON.parse(listing).tests.map((t) => t.id), ['smoke/app-opens']);
  assert.equal(Object.keys(JSON.parse(listing))[0], 'schemaVersion');
  // A dry run prints the plan as one JSON document and writes nothing. Whether a run could start
  // depends on this machine (a model, a device): the document says so either way, with a code for
  // each problem, and the exit code is the document's.
  const schema = (file) => JSON.parse(readFileSync(path.join(pkg, 'schemas', file), 'utf8'));
  const dry = await outcome(bin('apollo-run'), ['run', '--dry-run', '--platform', 'android', '--json'], { cwd: workspace, env });
  const plan = JSON.parse(dry.stdout);
  assert.equal(plan.schemaVersion, schema('run-plan.v1.schema.json').properties.schemaVersion.const);
  assert.deepEqual([plan.dryRun, plan.exitCode, plan.ready], [true, dry.code, dry.code === 0], dry.stderr);
  for (const key of schema('run-plan.v1.schema.json').required) assert.ok(key in plan, `the plan has ${key}`);
  for (const problem of plan.problems) assert.match(problem.code, /^[a-z]+(_[a-z]+)*$/);
  assert.equal(existsSync(path.join(workspace, 'artifacts')), false, 'a dry run writes nothing');
  // doctor exits 1 on a machine that is not set up (this package ships no driver): its report is what counts.
  const doctor = await outcome(bin('apollo-run'), ['doctor', '--json'], { cwd: workspace, env });
  assert.ok(doctor.code === 0 || doctor.code === 1, `doctor --json exits 0 or 1, got ${doctor.code}: ${doctor.stderr}`);
  const checks = JSON.parse(doctor.stdout).checks;
  assert.equal(checks.find((c) => c.id === 'node')?.status, 'ok');
  assert.equal(checks.find((c) => c.id === 'workspace')?.status, 'ok');

  // The start loads no third-party module: in a copy of the package with no dependency installed
  // anywhere above it, the version, the help and the usage errors are the same.
  const bare = path.join(work, 'bare/apollo-run');
  await cp(pkg, bare, { recursive: true });
  const cli = (...args) => outcome(process.execPath, [path.join(bare, 'dist/bin.js'), ...args], { cwd: workspace, env });
  // The copy really has no dependencies: a command that needs one says so.
  const needsDeps = await cli('list');
  assert.notEqual(needsDeps.code, 0);
  assert.match(needsDeps.stderr, /Cannot find package '(yaml|zod)'/, 'the copy of the package must have no dependencies to load');

  assert.deepEqual(await cli('--version'), { code: 0, stdout: `${VERSION}\n`, stderr: '' });
  const bareHelp = await cli('--help');
  assert.deepEqual({ code: bareHelp.code, stdout: bareHelp.stdout, stderr: bareHelp.stderr }, { code: 0, stdout: help, stderr: '' });
  assert.deepEqual(await cli('run', '--help'), await outcome(bin('apollo-run'), ['run', '--help'], { cwd: workspace, env }));
  const unknownCommand = await cli('frobnicate');
  assert.equal(unknownCommand.code, EXIT_USAGE);
  assert.equal(unknownCommand.stdout, '');
  assert.match(unknownCommand.stderr, /^apollo-run: unknown command "frobnicate"\n/);
  const unknownFlag = await cli('run', '--bogus');
  assert.equal(unknownFlag.code, EXIT_USAGE);
  assert.equal(unknownFlag.stdout, '');
  assert.match(unknownFlag.stderr, /^apollo-run run: unknown option "--bogus"\n/);
  // With --json the usage error is also one JSON document on stdout, the error document, still
  // with nothing else loaded.
  const jsonUsage = await cli('run', '--bogus', '--json');
  assert.equal(jsonUsage.code, EXIT_USAGE);
  assert.equal(jsonUsage.stderr, unknownFlag.stderr);
  const errorDocument = JSON.parse(jsonUsage.stdout);
  assert.deepEqual(errorDocument, {
    schemaVersion: schema('cli-error.v1.schema.json').properties.schemaVersion.const,
    exitCode: EXIT_USAGE,
    error: { code: 'usage_error', message: 'unknown option "--bogus"', hint: 'Run "apollo-run run --help" for usage.', retryable: false },
  });
});

// scripts/pack-npm.mjs fails when `eagerExternals` finds anything for dist/bin.js. This is that check on a small bundle.
test('the start-up check finds a third-party package the entry loads statically, and how it got there', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-bundle-graph-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = {
    // The entry loads `command.js` only when asked: what that imports is not part of the start.
    'entry.js': `import { readFileSync } from 'node:fs';\nimport { help } from './help.js';\nimport { shared } from './shared.js';\nconsole.log(help, shared, typeof readFileSync);\nif (process.argv[2]) await import('./command.js');\n`,
    'help.js': `import { format } from './format.js';\nexport const help = format('help');\n`,
    'format.js': `import pad from 'eager-dep';\nexport const format = (s) => pad(s);\n`,
    // Used by the entry and by the command: esbuild moves it to a chunk of its own, which the entry imports statically.
    'shared.js': `import colors from 'shared-dep/colors';\nexport const shared = colors.name;\n`,
    'command.js': `import lazy from 'lazy-dep';\nimport { shared } from './shared.js';\nconsole.log(lazy, shared);\n`,
  };
  for (const [name, text] of Object.entries(files)) await writeFile(path.join(dir, name), text);
  const bundle = (entry) => build({
    absWorkingDir: dir, entryPoints: [entry], outdir: 'out', bundle: true, splitting: true, write: false,
    platform: 'node', format: 'esm', packages: 'external', metafile: true, logLevel: 'silent',
  });

  const { metafile } = await bundle('entry.js');
  const found = eagerExternals(metafile, 'out/entry.js').sort((a, b) => a.spec.localeCompare(b.spec));
  assert.deepEqual(found.map((f) => f.spec), ['eager-dep', 'shared-dep/colors']);
  const [eager, shared] = found;
  assert.deepEqual(eager.modules, ['entry.js', 'help.js', 'format.js']);
  assert.deepEqual(eager.chunks, ['out/entry.js']);
  assert.equal(describeEager(eager), '  eager-dep\n    source: entry.js -> help.js -> format.js -> eager-dep\n    bundle: out/entry.js -> eager-dep');
  assert.deepEqual(shared.modules, ['entry.js', 'shared.js']);
  assert.equal(shared.chunks.length, 2, 'out/entry.js, then the chunk the shared module went to');
  assert.match(shared.chunks[1], /^out\/chunk-[0-9A-Z]+\.js$/);

  // An entry whose static imports are Node's own modules, with the rest behind import(): nothing to report.
  await writeFile(path.join(dir, 'lazy-entry.js'), `import { readFileSync } from 'node:fs';\nimport path from 'path';\nconsole.log(typeof readFileSync, path.sep);\nif (process.argv[2]) await import('./command.js');\n`);
  const lazy = await bundle('lazy-entry.js');
  assert.deepEqual(eagerExternals(lazy.metafile, 'out/lazy-entry.js'), []);
  assert.throws(() => eagerExternals(lazy.metafile, 'out/missing.js'), /no output out\/missing\.js/);
});
