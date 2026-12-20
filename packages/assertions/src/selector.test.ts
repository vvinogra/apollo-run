import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHierarchy, type UiNode } from '@apollo-run/devices';
import { findNodes, isOnScreen, parseSelector, SelectorSyntaxError } from './selector.js';
import { node } from './test-helpers.js';

const tree: UiNode[] = [
  node({ text: 'Home', role: 'text' }),
  // Built through the real parser, which keeps only the short name of a resource id.
  ...parseHierarchy(JSON.stringify([
    { uuid: 's', text: 'Sign in', resource_id: 'com.example:id/sign_in', class: 'android.widget.Button', bounds: [0, 0, 100, 40] },
  ]), 'android'),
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
  assert.deepEqual(parseSelector('id:com.example:id/sign_in'), { id: 'sign_in' });
});

test('parseSelector: rejects empty and malformed selectors', () => {
  for (const bad of ['', '   ', 'id:', 'id:com.example:id/', 'role:', 'role:button Sign in', 'role:button ""']) {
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

test('id: full Android resource id matches a node parsed by parseHierarchy', () => {
  assert.equal(tree[1]!.id, 'sign_in');
  assert.equal(findNodes(tree, 'id:com.example:id/sign_in', screen).length, 1);
  // A hand-made node that kept the full id still matches either form.
  const full = [node({ id: 'com.example:id/sign_in' })];
  assert.equal(findNodes(full, 'id:com.example:id/sign_in', screen).length, 1);
  assert.equal(findNodes(full, 'id:sign_in', screen).length, 1);
});

test('visibility: a 0x0 or negative screen size counts as unknown', () => {
  assert.equal(findNodes(tree, 'Sign in', { width: 0, height: 0 }).length, 1);
  assert.equal(findNodes(tree, 'Offscreen', { width: 1080, height: -1 }).length, 1);
});

test('visibility: Android is_visible_to_user=false never matches', () => {
  const h = parseHierarchy(JSON.stringify([
    { uuid: 'a', text: 'Shown', class: 'android.widget.TextView', bounds: [0, 0, 100, 40], is_visible_to_user: true },
    { uuid: 'b', text: 'Covered', class: 'android.widget.TextView', bounds: [0, 0, 100, 40], is_visible_to_user: false },
    { uuid: 'c', text: 'Unknown', class: 'android.widget.TextView', bounds: [0, 0, 100, 40] },
  ]), 'android');
  assert.deepEqual(h.map((n) => n.visibleToUser), [true, false, undefined]);
  assert.equal(findNodes(h, 'Shown', screen).length, 1);
  assert.equal(findNodes(h, 'Covered', screen).length, 0);
  assert.equal(findNodes(h, 'Unknown', screen).length, 1);
});

test('unicode: composed and decomposed text compare equal (NFC on both sides)', () => {
  const nfd = 'Cafe\u0301';
  const nfc = 'Caf\u00e9';
  const h = parseHierarchy(JSON.stringify([{ uuid: 'a', text: nfd, class: 'android.widget.TextView', bounds: [0, 0, 100, 40] }]), 'android');
  for (const sel of [nfc, `text:${nfc}`, 'contains:caf\u00e9', nfd]) assert.equal(findNodes(h, sel, screen).length, 1, sel);
  assert.equal(findNodes(h, { text: nfc }, screen).length, 1);
});

test('an empty field is found by its hint; a filled one only by its text', () => {
  const fields = [
    node({ id: 'email', role: 'text_field', hint: 'Email', editable: true }),
    node({ id: 'name', role: 'text_field', hint: 'Name', text: 'Ada', editable: true }),
  ];
  assert.deepEqual(findNodes(fields, 'Email', screen).map((n) => n.id), ['email']);
  assert.deepEqual(findNodes(fields, 'Ada', screen).map((n) => n.id), ['name']);
  assert.deepEqual(findNodes(fields, 'Name', screen).map((n) => n.id), []);
});

test('a node that only repeats its parent is not a second match (React Native text on iOS)', () => {
  const b = { left: 16, top: 169, right: 377, bottom: 186 };
  const rn = parseHierarchy(JSON.stringify([
    { uuid: 'a', elementType: 48, label: 'Rating: 3', bounds: b, children: ['b'] },
    { uuid: 'b', elementType: 48, label: 'Rating: 3', bounds: b, children: [] },
    { uuid: 'c', elementType: 48, label: 'Not signed in', identifier: 'status', bounds: { ...b, top: 200, bottom: 217 }, children: ['d'] },
    { uuid: 'd', elementType: 48, label: 'Not signed in', bounds: { ...b, top: 200, bottom: 217 }, children: [] },
  ]), 'ios');
  assert.deepEqual(findNodes(rn, 'Rating: 3').map((n) => n.index), [0]);
  assert.deepEqual(findNodes(rn, 'id:status').map((n) => n.index), [2]);
  assert.deepEqual(findNodes(rn, 'Not signed in').map((n) => n.index), [2]);
});
