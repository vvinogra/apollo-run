// Pins the CI supply-chain checks: scripts/check-pinned-actions.mjs and the
// way CI gets the openspec CLI (artemis #164).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from './process.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const script = path.join(repoRoot, 'scripts', 'check-pinned-actions.mjs');
const SHA = 'a'.repeat(40);
const DIGEST = 'b'.repeat(64);

async function check(files: Record<string, string>): Promise<{ code: number; out: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-actions-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      writeFileSync(path.join(dir, rel), body);
    }
    const r = await run(process.execPath, [script, dir]);
    return { code: r.code, out: r.stdout + r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('check-pinned-actions: SHA-pinned actions and digest-pinned images pass', async () => {
  const r = await check({
    '.github/workflows/ci.yml': `steps:\n  - uses: actions/checkout@${SHA} # v4\n  - uses: ./.github/actions/setup\n  - uses: docker://alpine@sha256:${DIGEST}\n`,
    '.github/actions/setup/action.yml': `runs:\n  steps:\n    - uses: actions/setup-node@${SHA}\n`,
  });
  assert.equal(r.code, 0, r.out);
});

test('check-pinned-actions: docker:// needs an @sha256 digest', async () => {
  for (const ref of ['docker://alpine:3.20', 'docker://alpine', `docker://alpine:latest@sha256:${'c'.repeat(10)}`]) {
    const r = await check({ '.github/workflows/ci.yml': `steps:\n  - uses: ${ref}\n` });
    assert.equal(r.code, 1, ref);
    assert.match(r.out, /sha256/);
  }
});

test('check-pinned-actions: scans composite actions under .github/actions', async () => {
  const r = await check({
    '.github/workflows/ci.yml': `steps:\n  - uses: actions/checkout@${SHA}\n`,
    '.github/actions/deep/setup/action.yaml': 'runs:\n  steps:\n    - uses: actions/setup-node@v4\n',
  });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /\.github\/actions\/deep\/setup\/action\.yaml:3: pin actions\/setup-node@v4/);
});

test('check-pinned-actions: every workspace package (and the root) must be private', async () => {
  const pkg = (name: string, extra: object = {}): string => JSON.stringify({ name, version: '0.0.0', ...extra });
  const ok = await check({
    'package.json': pkg('root', { private: true, workspaces: ['packages/*', 'tools/one'] }),
    'packages/a/package.json': pkg('@apollo-run/a', { private: true }),
    'packages/b/package.json': pkg('@apollo-run/b', { private: true }),
    'packages/notes/README.md': 'not a package',
    'tools/one/package.json': pkg('one', { private: true }),
  });
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /4 packages private/);
  const bad = await check({
    'package.json': pkg('root', { private: true, workspaces: ['packages/*', 'tools/one'] }),
    'packages/a/package.json': pkg('@apollo-run/a', { private: true }),
    'packages/b/package.json': pkg('@apollo-run/b', { private: 'true' }),
    'tools/one/package.json': pkg('one'),
  });
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /packages\/b\/package\.json: set "private": true \(@apollo-run\/b must never be published/);
  assert.match(bad.out, /tools\/one\/package\.json: set "private": true/);
  assert.doesNotMatch(bad.out, /packages\/a\//);
  const root = await check({ 'package.json': pkg('root', { workspaces: { packages: [] } }) });
  assert.equal(root.code, 1);
  assert.match(root.out, /^package\.json: set "private": true/m);
});

test('check-pinned-actions: workspace patterns must match packages; dir/** is expanded, other globs are refused', async () => {
  const pkg = (name: string, extra: object = {}): string => JSON.stringify({ name, version: '0.0.0', private: true, ...extra });
  const deep = await check({
    'package.json': pkg('root', { workspaces: ['packages/**', './tools/one/'] }),
    'packages/a/package.json': pkg('@apollo-run/a'),
    'packages/group/b/package.json': pkg('@apollo-run/b'),
    'packages/group/b/node_modules/x/package.json': pkg('x', { private: false }),
    'tools/one/package.json': pkg('one'),
  });
  assert.equal(deep.code, 0, deep.out);
  assert.match(deep.out, /4 packages private/);
  const empty = await check({
    'package.json': pkg('root', { workspaces: ['packages/*', 'tools/missing', 'apps/**'] }),
    'packages/a/package.json': pkg('@apollo-run/a'),
    'tools/missing/README.md': 'no package here',
  });
  assert.equal(empty.code, 1, empty.out);
  assert.match(empty.out, /workspaces pattern "tools\/missing" matches no package/);
  assert.match(empty.out, /workspaces pattern "apps\/\*\*" matches no package/);
  assert.doesNotMatch(empty.out, /"packages\/\*"/);
  for (const pattern of ['packages/a*', 'packages/{a,b}', '!packages/x', 'packages/*/sub']) {
    const r = await check({ 'package.json': pkg('root', { workspaces: [pattern] }), 'packages/a/package.json': pkg('@apollo-run/a') });
    assert.equal(r.code, 1, pattern);
    assert.match(r.out, /is not one this check can expand \(use dir, dir\/\* or dir\/\*\*\)/, pattern);
  }
});

test('check-pinned-actions: @apollo-run/* dependencies must be satisfied from the workspace, and locked as links', async () => {
  const pkg = (name: string, extra: object = {}): string => JSON.stringify({ name, version: '1.2.3', private: true, ...extra });
  const files = (deps: Record<string, string>, lock?: object): Record<string, string> => ({
    'package.json': pkg('root', { workspaces: ['packages/*'] }),
    'packages/a/package.json': pkg('@apollo-run/a'),
    'packages/b/package.json': pkg('@apollo-run/b', { dependencies: deps }),
    ...(lock ? { 'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: lock }) } : {}),
  });
  const linked = { 'node_modules/@apollo-run/a': { resolved: 'packages/a', link: true }, 'node_modules/@apollo-run/b': { resolved: 'packages/b', link: true }, 'packages/a': { name: '@apollo-run/a', version: '1.2.3' } };
  for (const range of ['1.2.3', '*', 'workspace:*']) {
    const r = await check(files({ '@apollo-run/a': range, lodash: '^4.0.0' }, linked));
    assert.equal(r.code, 0, `${range}: ${r.out}`);
  }
  for (const range of ['^1.2.3', '1.2.4', 'latest', 'npm:@apollo-run/a@1.2.3']) {
    const r = await check(files({ '@apollo-run/a': range }));
    assert.equal(r.code, 1, range);
    assert.match(r.out, new RegExp(`packages/b/package\\.json: dependencies asks for @apollo-run/a@${range.replace(/[.*+^$]/g, '\\$&')}; use the workspace version 1\\.2\\.3`), range);
  }
  const unknown = await check({ ...files({}), 'packages/a/package.json': pkg('@apollo-run/a', { devDependencies: { '@apollo-run/other': '1.2.3' } }) });
  assert.equal(unknown.code, 1);
  assert.match(unknown.out, /packages\/a\/package\.json: devDependencies names @apollo-run\/other, which is no workspace package/);

  // The lockfile: a registry tarball, a link without a local path, or a nested copy are refused.
  const registry = await check(
    files({ '@apollo-run/a': '1.2.3' }, {
      ...linked,
      'node_modules/@apollo-run/a': { version: '1.2.3', resolved: 'https://registry.npmjs.org/@apollo-run/a/-/a-1.2.3.tgz', integrity: 'sha512-x' },
      'packages/b/node_modules/@apollo-run/c': { version: '9.0.0' },
    }),
  );
  assert.equal(registry.code, 1, registry.out);
  assert.match(registry.out, /package-lock\.json: node_modules\/@apollo-run\/a is not a link to a workspace folder \(resolved: https:\/\/registry\.npmjs\.org/);
  assert.match(registry.out, /package-lock\.json: packages\/b\/node_modules\/@apollo-run\/c is not a link to a workspace folder \(resolved: none\)/);
  assert.doesNotMatch(registry.out, /node_modules\/@apollo-run\/b /);
  const old = await check({ ...files({}), 'package-lock.json': JSON.stringify({ lockfileVersion: 1, dependencies: {} }) });
  assert.equal(old.code, 1);
  assert.match(old.out, /no "packages" section/);
});

test('this repository: every workspace package is private', async () => {
  const r = await run(process.execPath, [script, repoRoot]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\d+ packages private, @apollo-run\/\* linked from the workspace/);
});

test('CI runs the pinned openspec devDependency, never an unpinned npx download', () => {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { devDependencies: Record<string, string>; scripts: Record<string, string> };
  assert.match(pkg.devDependencies['@fission-ai/openspec'] ?? '', /^\d+\.\d+\.\d+$/, 'openspec must be an exact version');
  assert.match(pkg.scripts['spec:validate'] ?? '', /^openspec validate/);
  const ci = readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.doesNotMatch(ci, /npx\s+(-y|--yes)/);
  assert.match(ci, /npm run spec:validate/);
  assert.match(ci, /npm run check:actions/);
});
