import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testTempDir } from './helpers.js';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..', '..');
const rule = join(root, 'drivers/ios/apollo-ios-test/SessionState.swift');
const front = join(root, 'drivers/ios/unit-tests/session-state/main.swift');

test('iOS: a restarted runner of the same session reads what the last one kept', (t) => {
  if (process.platform !== 'darwin') return t.skip('the rule is Swift with CryptoKit');
  if (spawnSync('swiftc', ['--version'], { encoding: 'utf8', timeout: 60_000 }).status !== 0) return t.skip('no usable swiftc on this machine');
  const dir = testTempDir('apollo-session-state-');
  const binary = join(dir, 'session-state');
  const built = spawnSync('swiftc', [rule, front, '-module-cache-path', join(dir, 'module-cache'), '-o', binary], { encoding: 'utf8', timeout: 300_000, cwd: dir });
  assert.equal(built.status, 0, `swiftc failed: ${built.error?.message ?? built.stderr}`);
  const ran = spawnSync(binary, [], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(ran.stdout.trim().split('\n'), [
    'same session: uk-UA 1',
    'another session: - -1',
    'no token: - -1',
    'token stored: false',
    'forgotten: - 1',
    'without a token: fr-FR -1, stored: - 1',
  ]);
});
