/**
 * What back, hide_keyboard and pinch touch on an iOS screen too deep for XCTest to find elements on
 * (drivers/ios/apollo-ios-test/DeepControls.swift). The rule is free of UIKit and XCTest, so the
 * host's Swift compiler builds it here; the driver around it needs a simulator.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testTempDir } from './helpers.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const rule = join(root, 'drivers/ios/apollo-ios-test/DeepControls.swift');
const front = join(root, 'drivers/ios/unit-tests/deep-controls/main.swift');

interface Node { kind?: string; id?: string; label?: string; frame: number[]; children?: Node[] }
const node = (kind: string, frame: number[], more: Omit<Node, 'kind' | 'frame'> = {}): Node => ({ kind, frame, ...more });
const screen = [390, 844];
const app = (...children: Node[]): Node => ({ frame: [0, 0, 390, 844], children });
const bar = (...children: Node[]): Node => node('navigationBar', [0, 59, 390, 54], { children });
const back = node('button', [16, 59, 44, 44], { id: 'BackButton', label: 'Home' });
const keyboard = (...children: Node[]): Node => node('keyboard', [0, 544, 390, 300], { children });

/** [what, the tree, "<back> <dismiss> <keyboard>"] */
const TREES: readonly (readonly [string, Node, string])[] = [
  ['the back button of the bar', app(node('other', [0, 0, 390, 844], { children: [bar(back)] })), '38,81 - false'],
  ['before iOS 26 it has no name and is flush with a side', app(bar(node('button', [0, 59, 70, 44]))), '35,81 - false'],
  ['the right side in a right-to-left language', app(bar(node('button', [320, 59, 70, 44]))), '355,81 - false'],
  ['never another button of the bar', app(bar(node('button', [20, 59, 60, 44], { label: 'Cancel' }))), '- - false'],
  ['a button outside a bar is not one', app(node('button', [0, 59, 44, 44], { label: 'Back' })), '- - false'],
  ['a bar pushed off the screen is passed over', app(bar(node('button', [-390, 59, 44, 44], { id: 'BackButton' })), bar(back)), '38,81 - false'],
  ['a button of an empty frame is passed over', app(bar(node('button', [16, 59, 0, 0], { id: 'BackButton' }))), '- - false'],
  ['the dismiss key of the keyboard', app(keyboard(node('button', [340, 790, 40, 40], { label: 'Hide keyboard' }))), '- 360,810 true'],
  ['Return and Done are not dismiss keys', app(keyboard(node('button', [340, 790, 40, 40], { label: 'return' }), node('button', [290, 790, 40, 40], { label: 'Done' }))), '- - true'],
  ['a Dismiss button of the app is not a key', app(node('button', [10, 100, 80, 40], { label: 'Dismiss' })), '- - false'],
  ['a bar button the keyboard is over is not touched', app(node('navigationBar', [0, 600, 390, 54], { children: [node('button', [0, 600, 44, 44], { label: 'Back' })] }), keyboard()), '- - true'],
];

/** [what, x, y, scale, "<from>><to> <from>><to>"] */
const PINCHES: readonly (readonly [string, number, number, number, string])[] = [
  ['apart around the middle, along the longer side', 195, 422, 2, '195,347>195,272 195,497>195,572'],
  ['together for a scale below 1', 195, 422, 0.5, '195,272>195,347 195,572>195,497'],
  ['across where there is more room that way', 195, 30, 3, '145,30>45,30 245,30>345,30'],
  ['no nearer than two fingers can be told apart', 195, 422, 100, '195,407>195,272 195,437>195,572'],
  ['no room in a corner', 5, 5, 2, '-'],
];

/** The built front end, or why it cannot be built on this machine. */
function build(t: TestContext): string | undefined {
  const version = spawnSync('swiftc', ['--version'], { encoding: 'utf8', timeout: 60_000 });
  if (version.error || version.status !== 0) {
    t.skip('no usable swiftc on this machine');
    return undefined;
  }
  const dir = testTempDir('apollo-swift-controls-');
  const binary = join(dir, 'deep-controls');
  const built = spawnSync('swiftc', [rule, front, '-module-cache-path', join(dir, 'module-cache'), '-o', binary], { encoding: 'utf8', timeout: 300_000, cwd: dir });
  assert.equal(built.status, 0, `swiftc failed: ${built.error?.message ?? built.stderr}`);
  return binary;
}

test('iOS deep screens: where back, hide_keyboard and pinch touch', (t) => {
  const binary = build(t);
  if (!binary) return;
  const args = [
    ...TREES.map(([, tree]) => JSON.stringify({ screen, tree })),
    ...PINCHES.map(([, x, y, scale]) => JSON.stringify({ screen, pinch: [x, y, scale] })),
  ];
  const r = spawnSync(binary, args, { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  const got = r.stdout.split('\n');
  TREES.forEach(([what, , want], i) => assert.equal(got[i], want, what));
  PINCHES.forEach(([what, , , , want], i) => assert.equal(got[TREES.length + i], want, what));
});
