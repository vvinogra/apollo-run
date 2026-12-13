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

test('CI runs the pinned openspec devDependency, never an unpinned npx download', () => {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { devDependencies: Record<string, string>; scripts: Record<string, string> };
  assert.match(pkg.devDependencies['@fission-ai/openspec'] ?? '', /^\d+\.\d+\.\d+$/, 'openspec must be an exact version');
  assert.match(pkg.scripts['spec:validate'] ?? '', /^openspec validate/);
  const ci = readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.doesNotMatch(ci, /npx\s+(-y|--yes)/);
  assert.match(ci, /npm run spec:validate/);
  assert.match(ci, /npm run check:actions/);
});
