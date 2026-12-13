import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasGlobMagic, matchesGlob } from './glob.js';

test('glob matching on relative paths', () => {
  const cases: [string, string, boolean][] = [
    ['*.yaml', 'login.yaml', true],
    ['*.yaml', 'auth/login.yaml', false],
    ['**/*.yaml', 'login.yaml', true],
    ['**/*.yaml', 'a/b/login.yaml', true],
    ['auth/**', 'auth/a/b.yaml', true],
    ['auth/**/*.yaml', 'auth/login.yaml', true],
    ['auth/**/*.yaml', 'authz/login.yaml', false],
    ['log?n.yaml', 'login.yaml', true],
    ['{auth,cart}/*.yaml', 'cart/x.yaml', true],
    ['{auth,cart}/*.yaml', 'home/x.yaml', false],
    ['[ab]*.yaml', 'b1.yaml', true],
    ['[!ab]*.yaml', 'b1.yaml', false],
    ['a.b.yaml', 'aXb.yaml', false],
  ];
  for (const [pattern, file, expected] of cases) assert.equal(matchesGlob(pattern, file), expected, `${pattern} vs ${file}`);
});

test('hasGlobMagic', () => {
  assert.equal(hasGlobMagic('auth/login.yaml'), false);
  assert.equal(hasGlobMagic('auth/*.yaml'), true);
  assert.equal(hasGlobMagic('{a,b}.yaml'), true);
});
