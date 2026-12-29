/**
 * Putting together an iOS view tree read in pieces (drivers/ios/apollo-ios-test/DeepTree.swift):
 * XCTest cannot read one much deeper than 60 views at once. The rule is free of XCTest, so the
 * host's Swift compiler builds it here; the reads around it need a simulator.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testTempDir } from './helpers.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const rule = join(root, 'drivers/ios/apollo-ios-test/DeepTree.swift');
const front = join(root, 'drivers/ios/unit-tests/deep-tree/main.swift');

/** [what, levels a read returns (negative: further reads fail), reads allowed, chain length, fork depth, leaves, "<nodes> <depth> <reads> <complete>"] */
const CASES: readonly (readonly [string, number, number, number, number, number, string])[] = [
  ['a shallow tree is read once', 50, 200, 49, 0, 0, '49 49 0 true'],
  ['a view at the last level may be a leaf: one more read finds out', 50, 200, 50, 0, 0, '50 50 1 true'],
  ['however many views end at the last level, their branch is read once', 50, 200, 50, 0, 300, '350 50 1 true'],
  ['what was under the last level is put there', 50, 200, 70, 0, 0, '70 70 1 true'],
  ['and what was under that, as far down as it goes', 50, 200, 157, 0, 0, '157 157 5 true'],
  ['every branch that reaches the last level is read', 50, 200, 70, 20, 0, '121 70 2 true'],
  ['only so many pieces are read, and the tree says it is not all', 50, 2, 200, 0, 0, '100 100 2 false'],
  ['a piece that cannot be read ends its branch, and the tree says so', -50, 200, 70, 0, 0, '50 50 1 false'],
];

/** The built front end, or why it cannot be built on this machine. */
function build(t: TestContext): string | undefined {
  const version = spawnSync('swiftc', ['--version'], { encoding: 'utf8', timeout: 60_000 });
  if (version.error || version.status !== 0) {
    t.skip('no usable swiftc on this machine');
    return undefined;
  }
  const dir = testTempDir('apollo-swift-deep-');
  const binary = join(dir, 'deep-tree');
  const built = spawnSync('swiftc', [rule, front, '-module-cache-path', join(dir, 'module-cache'), '-o', binary], { encoding: 'utf8', timeout: 300_000, cwd: dir });
  assert.equal(built.status, 0, `swiftc failed: ${built.error?.message ?? built.stderr}`);
  return binary;
}

test('iOS deep tree: what a read cut off is read and put in its place', (t) => {
  const binary = build(t);
  if (!binary) return;
  const args = CASES.flatMap(([, levels, reads, length, fork, leaves]) => [levels, reads, length, fork, leaves].map(String));
  const r = spawnSync(binary, args, { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  const got = r.stdout.split('\n');
  CASES.forEach(([what, , , , , , want], i) => assert.equal(got[i], want, what));
});
