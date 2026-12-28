// The iOS runner marks what lies under the keyboard as not visible (KeyboardCover.swift). The rule
// is built and run here with the host's swiftc.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testTempDir } from './helpers.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const swiftc = spawnSync('swiftc', ['--version']).status === 0;

/** An iPhone's snapshot with the keyboard up: the app, its window, the accessory's and the keyboard's. */
const app = 'app,,0,0,393,852';
const content = [
  'main,app,0,0,393,852',
  'row,main,20,448,353,34',
  'straddling,main,20,482,200,80',
  'behindToolbar,main,20,520,353,30',
  'submit,main,20,762,353,34',
  'submitText,submit,172,770,49,18',
  'bottomEdge,main,0,818,393,34',
  // Runs past the screen's bottom edge: all of it that could be seen is under the keys.
  'runsOff,main,20,830,353,44',
];
const accessory = ['bar,app,0,0,393,852', 'done,bar,321,517,72,44'];
const keys = ['keys,app,0,0,393,852', 'keyboard,keys,0,561,393,233,keyboard', 'shift,keyboard,0,676,50,46', 'globe,keys,8,784,69,68'];

test('the elements wholly under a docked keyboard are covered, and nothing else', { skip: swiftc ? false : 'no swiftc' }, () => {
  const bin = join(testTempDir('apollo-keyboard-cover-'), 'keyboard-cover');
  const built = spawnSync('swiftc', ['-o', bin,
    join(root, 'drivers/ios/apollo-ios-test/KeyboardCover.swift'), join(root, 'drivers/ios/unit-tests/keyboard-cover/main.swift')], { encoding: 'utf8' });
  assert.equal(built.status, 0, built.stderr);
  const covered = (elements: string[], width = 393, height = 852): string => {
    const run = spawnSync(bin, [String(width), String(height), ...elements], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };

  // Under the keys and the bar below them; not the straddling one, the accessory's or the keyboard's own.
  assert.equal(covered([app, ...content, ...accessory, ...keys]), 'bottomEdge runsOff submit submitText');
  // A window of the app drawn above the keyboard (a toast) is visible.
  assert.equal(covered([app, ...content, ...keys, 'toast,app,0,0,393,852', 'message,toast,20,760,353,40']), 'bottomEdge runsOff submit submitText');
  // No keyboard, nothing covered.
  assert.equal(covered([app, ...content]), '');
  // A floating iPad keyboard covers only itself.
  assert.equal(covered([
    'app,,0,0,834,1194', 'main,app,0,0,834,1194', 'under,main,480,800,100,40', 'below,main,480,1100,100,40',
    'keys,app,0,0,834,1194', 'keyboard,keys,420,700,320,260,keyboard',
  ], 834, 1194), 'under');
});
