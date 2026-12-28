import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// The rule that places a touch in an app drawn turned (ScreenPoint.swift), built with the host's swiftc.
const driver = resolve(import.meta.dirname, '../../../../drivers/ios');
const sources = [join(driver, 'apollo-ios-test/ScreenPoint.swift'), join(driver, 'unit-tests/screen-point/main.swift')];

function hasSwiftc(): boolean {
  try { execFileSync('swiftc', ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}

// An iPhone of 402 x 874: the point near the app's top left corner, in each way it can be drawn.
const CASES: Array<[name: string, args: number[], expected: string]> = [
  ['upright', [1, 402, 874, 10, 20], '10 20'],
  ['unknown', [0, 402, 874, 10, 20], '10 20'],
  ['upside down', [2, 402, 874, 10, 20], '392 854'],
  ['landscape right: the top is on the right of the screen', [3, 874, 402, 10, 20], '382 10'],
  ['landscape left: the top is on the left of the screen', [4, 874, 402, 10, 20], '20 864'],
  ['landscape right, far corner', [3, 874, 402, 873, 401], '1 873'],
  ['landscape left, far corner', [4, 874, 402, 873, 401], '401 1'],
];

test('iOS: a point of an app drawn turned is touched where the screen has it', { skip: !hasSwiftc() }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'apollo-screen-point-'));
  try {
    const bin = join(dir, 'screen-point');
    execFileSync('swiftc', [...sources, '-o', bin], { stdio: 'pipe' });
    const printed = execFileSync(bin, CASES.flatMap(([, args]) => args.map(String))).toString().trim().split('\n');
    CASES.forEach(([name, , expected], index) => assert.equal(printed[index], expected, name));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
