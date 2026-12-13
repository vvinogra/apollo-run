import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { UiNode } from '@appolo/devices';
import { findNodes, isOnScreen, parseSelector, SelectorSyntaxError } from './selector.js';
import { node } from './test-helpers.js';

const tree: UiNode[] = [
  node({ text: 'Home', role: 'text' }),
  node({ id: 'com.example:id/sign_in', text: 'Sign in', role: 'button' }),
  node({ label: 'Sign In help', role: 'link' }),
  node({ id: 'remember', label: 'Remember me', role: 'checkbox', checked: true }),
  node({ text: '  Settings  ', role: 'button' }),
  node({ text: 'Hidden', bounds: { x: 0, y: 0, width: 0, height: 40 } }),
  node({ text: 'Offscreen', bounds: { x: 0, y: 3000, width: 100, height: 40 } }),
  node({ text: 'Total: 5' }),
];
const screen = { width: 1080, height: 2400 };
const texts = (sel: string): string[] => findNodes(tree, sel, screen).map((n) => n.text ?? n.label ?? '');

test('parseSelector: prefixes, role with text, plain fallback', () => {
  assert.deepEqual(parseSelector('Home'), { plain: 'Home' });
  assert.deepEqual(parseSelector('  id: login '), { id: 'login' });
  assert.deepEqual(parseSelector('text:Sign in'), { text: 'Sign in' });
  assert.deepEqual(parseSelector('contains:sign'), { contains: 'sign' });
  assert.deepEqual(parseSelector('role:button'), { role: 'button' });
  assert.deepEqual(parseSelector('role:button "Sign in"'), { role: 'button', plain: 'Sign in' });
  assert.deepEqual(parseSelector('Total: 5'), { plain: 'Total: 5' });
  assert.deepEqual(parseSelector('text:id:x'), { text: 'id:x' });
});

test('parseSelector: rejects empty and malformed selectors', () => {
  for (const bad of ['', '   ', 'id:', 'role:', 'role:button Sign in', 'role:button ""']) {
    assert.throws(() => parseSelector(bad), SelectorSyntaxError, bad);
  }
});

test('plain text: exact on text or label, trimmed, then case-insensitive fallback', () => {
  assert.deepEqual(texts('Home'), ['Home']);
  assert.deepEqual(texts('Settings'), ['  Settings  ']);
  assert.deepEqual(texts('Remember me'), ['Remember me']);
  // Exact wins: "Sign in" does not also return "Sign In help".
  assert.deepEqual(texts('Sign in'), ['Sign in']);
  assert.deepEqual(texts('home'), ['Home']);
  assert.deepEqual(texts('Hom'), []);
});

test('id: matches full resource id, Android short name and iOS identifier', () => {
  assert.equal(findNodes(tree, 'id:com.example:id/sign_in', screen).length, 1);
  assert.equal(findNodes(tree, 'id:sign_in', screen).length, 1);
  assert.equal(findNodes(tree, 'id:remember', screen).length, 1);
  assert.equal(findNodes(tree, 'id:sign', screen).length, 0);
});

test('text: is exact and case-sensitive; contains: is a case-insensitive substring', () => {
  assert.deepEqual(texts('text:Sign in'), ['Sign in']);
  assert.deepEqual(texts('text:sign in'), []);
  assert.deepEqual(texts('contains:sign in'), ['Sign in', 'Sign In help']);
});

test('role: alone and combined with text', () => {
  assert.deepEqual(texts('role:button'), ['Sign in', '  Settings  ']);
  assert.deepEqual(texts('role:BUTTON "Settings"'), ['  Settings  ']);
  assert.deepEqual(texts('role:link "Sign in"'), []);
});

test('structured selector form', () => {
  assert.equal(findNodes(tree, { role: 'checkbox', id: 'remember' }, screen).length, 1);
  assert.equal(findNodes(tree, { role: 'button', contains: 'sett' }, screen).length, 1);
});

test('visibility: empty bounds never match; off-screen only when the screen size is known', () => {
  assert.deepEqual(texts('Hidden'), []);
  assert.deepEqual(texts('Offscreen'), []);
  assert.equal(findNodes(tree, 'Offscreen').length, 1);
  assert.equal(isOnScreen(node({ bounds: { x: -50, y: 10, width: 60, height: 10 } }), screen), true);
  assert.equal(isOnScreen(node({ bounds: { x: -60, y: 10, width: 60, height: 10 } }), screen), false);
  assert.equal(isOnScreen(node({ enabled: false }), screen), true);
});
