/**
 * The size of the screenshots the iOS driver sends (drivers/ios/apollo-ios-test/ScreenshotScaling.swift).
 * The driver needs Xcode and a simulator to run, which this test run has not: its size rule is kept
 * free of UIKit, so the host's Swift compiler can build it here, and one table checks both the
 * Swift rule and the copy of it the on-device test uses (smoke.device.test.ts, in the devices workflow).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testTempDir } from './helpers.js';
import { IOS_SCREENSHOT_MAX_LONG_EDGE, iosScreenshotSize } from './image-size.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const rule = join(root, 'drivers/ios/apollo-ios-test/ScreenshotScaling.swift');
const front = join(root, 'drivers/ios/unit-tests/screenshot-size/main.swift');

/** A screen in pixels and what the driver sends for it. */
const SCREENS: readonly (readonly [what: string, native: string, sent: string])[] = [
  ['iPhone 16 (393 x 852 points at 3x)', '1179x2556', '723x1568'],
  ['what XCTest captures of that screen on the iOS 18 simulator: one column short', '1178x2556', '723x1568'],
  ['iPhone 16 Pro', '1206x2622', '721x1568'],
  ['iPhone 16 Pro Max', '1320x2868', '722x1568'],
  ['iPhone 16 Plus', '1290x2796', '723x1568'],
  ['iPhone 16 in landscape', '2556x1179', '1568x723'],
  ['iPhone 11 (2x): the short edge lands on a half and rounds up', '828x1792', '725x1568'],
  ['iPhone SE: already small, sent as it is', '750x1334', '750x1334'],
  ['iPad Pro 12.9"', '2048x2732', '1175x1568'],
  ['iPad Pro 12.9" in landscape', '2732x2048', '1568x1175'],
  ['long edge exactly at the limit', '720x1568', '720x1568'],
  ['long edge one pixel over the limit', '722x1569', '722x1568'],
  ['a square', '2000x2000', '1568x1568'],
  ['a sliver never gets an edge of 0', '1x5000', '1x1568'],
  ['no image', '0x0', '0x0'],
];

const parse = (size: string): { width: number; height: number } => {
  const [width, height] = size.split('x').map(Number);
  return { width: width!, height: height! };
};

test('iOS screenshot size: at most 1568 pixels on the long edge, the other edge scaled alike', () => {
  for (const [what, native, sent] of SCREENS) {
    const from = parse(native);
    const to = iosScreenshotSize(from.width, from.height);
    assert.deepEqual(to, parse(sent), what);
    assert.ok(Math.max(to.width, to.height) <= IOS_SCREENSHOT_MAX_LONG_EDGE, `${what}: long edge`);
    // Both edges by one factor: the sent image is the whole screen, at most half a pixel off per edge.
    if (from.width > 0) {
      const factor = Math.max(to.width, to.height) / Math.max(from.width, from.height);
      assert.ok(Math.abs(to.width - from.width * factor) <= 0.5 || to.width === 1, `${what}: width keeps the aspect ratio`);
      assert.ok(Math.abs(to.height - from.height * factor) <= 0.5 || to.height === 1, `${what}: height keeps the aspect ratio`);
    }
  }
});

test('iOS screenshot size: the Swift rule and the copy used by the on-device test share one limit', () => {
  const limit = /static let maxLongEdge = (\d+)\n/.exec(readFileSync(rule, 'utf8'))?.[1];
  assert.equal(limit, String(IOS_SCREENSHOT_MAX_LONG_EDGE));
});

/** A Swift compiler on this machine, or why there is none. */
function swiftc(): { ok: true } | { ok: false; why: string } {
  const r = spawnSync('swiftc', ['--version'], { encoding: 'utf8', timeout: 60_000 });
  if (r.error || r.status !== 0) return { ok: false, why: `no usable swiftc on this machine (${r.error?.message ?? (r.stderr.trim().split('\n')[0] || `exit ${r.status}`)})` };
  return { ok: true };
}

test('iOS screenshot size: the driver\'s Swift rule, built with the host compiler, gives the same table', (t) => {
  const compiler = swiftc();
  if (!compiler.ok) return t.skip(compiler.why);
  const dir = testTempDir('apollo-swift-size-');
  const binary = join(dir, 'screenshot-size');
  // The module cache stays in the test's own directory, so nothing is left elsewhere.
  const build = spawnSync('swiftc', [rule, front, '-module-cache-path', join(dir, 'module-cache'), '-o', binary], { encoding: 'utf8', timeout: 300_000, cwd: dir });
  assert.equal(build.status, 0, `swiftc failed: ${build.error?.message ?? build.stderr}`);
  const run = spawnSync(binary, SCREENS.map(([, native]) => native), { encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split('\n'), SCREENS.map(([, , sent]) => sent));
});
