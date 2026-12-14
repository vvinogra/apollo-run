import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHierarchy } from '../core/hierarchy.js';
import { ANDROID_HIERARCHY, IOS_HIERARCHY } from '../testing/fakes.js';

test('Android flat payload -> UiNode[] with child indices and x/y/width/height bounds', () => {
  const nodes = parseHierarchy(ANDROID_HIERARCHY, 'android');
  assert.deepEqual(nodes[1], { index: 1, role: 'button', id: 'sign_in', text: 'Sign in', bounds: { x: 100, y: 200, width: 400, height: 100 }, enabled: true, package: 'com.example.app', children: [] });
  assert.deepEqual(nodes[0]!.children, [1]);
});

test('Android: each node keeps the package of its window; iOS nodes have none', () => {
  const nodes = parseHierarchy(JSON.stringify([
    { uuid: 'a', class: 'android.widget.FrameLayout', package: 'com.example.app', children: [] },
    { uuid: 'b', class: 'android.widget.FrameLayout', package: 'com.android.systemui', text: 'New message', children: [] },
    { uuid: 'c', class: 'android.widget.FrameLayout', package: '', children: [] },
  ]), 'android');
  assert.deepEqual(nodes.map((n) => n.package), ['com.example.app', 'com.android.systemui', undefined]);
  assert.equal(parseHierarchy(JSON.stringify([{ elementType: 7, package: 'com.apple.springboard' }]), 'ios')[0]!.package, undefined);
});

test('iOS flat payload maps element types and labels', () => {
  const nodes = parseHierarchy(IOS_HIERARCHY, 'ios');
  assert.equal(nodes[1]!.role, 'button');
  assert.equal(nodes[1]!.label, 'Sign in');
  assert.equal(nodes[1]!.id, 'sign_in');
  const field = parseHierarchy(JSON.stringify([{ elementType: 49, value: 'abc', placeholderValue: 'Email' }]), 'ios')[0]!;
  assert.equal(field.role, 'text_field');
  assert.equal(field.editable, true);
  assert.equal(field.hint, 'Email');
  assert.equal(field.text, 'abc');
});

test('nested tree payload is flattened; wrong field types are ignored, malformed JSON throws', () => {
  const nodes = parseHierarchy(JSON.stringify({ text: 'root', bounds: [0, 0, 10, 10], children: [{ text: 5, children: [{ text: 'leaf' }] }] }), 'android');
  assert.equal(nodes.length, 3);
  assert.deepEqual(nodes[0]!.children, [1]);
  assert.equal(nodes[1]!.text, undefined);
  assert.equal(nodes[2]!.text, 'leaf');
  assert.throws(() => parseHierarchy('{', 'android'));
});

test('Android: checked state only on checkable nodes; is_editable and hint_text are kept (appolo-gmd.1)', () => {
  const nodes = parseHierarchy(JSON.stringify([
    { uuid: 'a', class: 'android.widget.TextView', text: 'Title', is_checkable: false, is_editable: false },
    { uuid: 'b', class: 'android.widget.CheckBox', text: 'Remember me', is_checkable: true, is_checked: false },
    { uuid: 'c', class: 'android.widget.Switch', text: 'Notifications', is_checkable: true, is_checked: true },
    { uuid: 'd', class: 'android.widget.EditText', is_checkable: false, is_editable: true, hint_text: 'Email' },
    // An older driver that sent is_checked on every node, but says the node is not checkable.
    { uuid: 'e', class: 'android.widget.TextView', text: 'Old', is_checkable: false, is_checked: false },
    // An older driver without is_checkable: its is_checked is still trusted.
    { uuid: 'f', class: 'android.widget.CheckBox', text: 'Legacy', is_checked: true },
  ]), 'android');
  assert.equal(nodes[0]!.checked, undefined);
  assert.equal(nodes[0]!.editable, undefined);
  assert.equal(nodes[1]!.checked, false);
  assert.equal(nodes[2]!.checked, true);
  assert.equal(nodes[3]!.editable, true);
  assert.equal(nodes[3]!.role, 'text_field');
  assert.equal(nodes[3]!.hint, 'Email');
  assert.equal(nodes[3]!.text, undefined);
  assert.equal(nodes[4]!.checked, undefined);
  assert.equal(nodes[5]!.checked, true);
});

test('iOS: switch value is its checked state, and an empty field\'s placeholder is not text', () => {
  const nodes = parseHierarchy(JSON.stringify([
    { elementType: 40, label: 'Notifications', value: '1' },
    { elementType: 40, label: 'Dark mode', value: '0' },
    { elementType: 49, value: 'Email', placeholderValue: 'Email' },
    { elementType: 48, value: '1', label: 'Count' },
  ]), 'ios');
  assert.equal(nodes[0]!.checked, true);
  assert.equal(nodes[0]!.text, undefined);
  assert.equal(nodes[1]!.checked, false);
  assert.equal(nodes[2]!.text, undefined);
  assert.equal(nodes[2]!.hint, 'Email');
  assert.equal(nodes[3]!.checked, undefined);
  assert.equal(nodes[3]!.text, '1');
});

test('Android is_clickable / is_long_clickable become clickable; iOS reports none (appolo-xcf.9)', () => {
  const nodes = parseHierarchy(JSON.stringify([
    { uuid: 'a', class: 'android.widget.TextView', text: 'Need help?', is_clickable: true },
    { uuid: 'b', class: 'android.view.View', is_clickable: false, is_long_clickable: true },
    { uuid: 'c', class: 'android.widget.TextView', text: 'Title', is_clickable: false, is_long_clickable: false },
  ]), 'android');
  assert.equal(nodes[0]!.clickable, true);
  assert.equal(nodes[1]!.clickable, true);
  assert.equal(nodes[2]!.clickable, undefined);
  assert.equal(parseHierarchy(JSON.stringify([{ elementType: 9, label: 'OK' }]), 'ios')[0]!.clickable, undefined);
  // camelCase keys, as some driver builds send them.
  assert.equal(parseHierarchy(JSON.stringify([{ uuid: 'd', class: 'android.view.View', isClickable: true }]), 'android')[0]!.clickable, true);
});
