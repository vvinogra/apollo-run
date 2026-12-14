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
  const dir = mkdtempSync(path.join(tmpdir(), 'appolo-actions-'));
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
    'packages/a/package.json': pkg('@appolo/a', { private: true }),
    'packages/b/package.json': pkg('@appolo/b', { private: true }),
    'packages/notes/README.md': 'not a package',
    'tools/one/package.json': pkg('one', { private: true }),
  });
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /4 packages private/);
  const bad = await check({
    'package.json': pkg('root', { private: true, workspaces: ['packages/*', 'tools/one'] }),
    'packages/a/package.json': pkg('@appolo/a', { private: true }),
    'packages/b/package.json': pkg('@appolo/b', { private: 'true' }),
    'tools/one/package.json': pkg('one'),
  });
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /packages\/b\/package\.json: set "private": true \(@appolo\/b must never be published/);
  assert.match(bad.out, /tools\/one\/package\.json: set "private": true/);
  assert.doesNotMatch(bad.out, /packages\/a\//);
  const root = await check({ 'package.json': pkg('root', { workspaces: { packages: [] } }) });
  assert.equal(root.code, 1);
  assert.match(root.out, /^package\.json: set "private": true/m);
});

test('this repository: every workspace package is private', async () => {
  const r = await run(process.execPath, [script, repoRoot]);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\d+ packages private/);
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
