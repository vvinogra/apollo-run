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

// Shapes captured from the Flutter sample (examples/flutter) on an API 34 emulator and an iOS 18
// simulator: `Semantics(identifier: 'remember', child: CheckboxListTile(...))`.
test('Flutter: an id on a bare wrapper moves to the control it wraps (Android child, iOS sibling)', () => {
  const b = [42, 431, 1038, 578];
  const android = parseHierarchy(JSON.stringify([
    { uuid: 'p', class: 'android.view.View', bounds: b, children: ['w'] },
    { uuid: 'w', class: 'android.view.View', id: 'remember', bounds: b, children: ['c'] },
    { uuid: 'c', class: 'android.widget.CheckBox', content_desc: 'Remember me', is_checkable: true, is_checked: true, is_clickable: true, bounds: b, children: [] },
  ]), 'android');
  assert.equal(android[1]!.id, undefined);
  assert.equal(android[2]!.id, 'remember');
  assert.equal(android[2]!.checked, true);

  const ib = { left: 16, top: 199, right: 377, bottom: 255 };
  const ios = parseHierarchy(JSON.stringify([
    { uuid: 'p', elementType: 1, bounds: { left: 0, top: 0, right: 393, bottom: 852 }, children: ['w', 'c'] },
    { uuid: 'w', elementType: 1, identifier: 'remember', bounds: ib, children: [] },
    { uuid: 'c', elementType: 40, label: 'Remember me', value: '1', bounds: ib, children: [] },
  ]), 'ios');
  assert.equal(ios[1]!.id, undefined);
  assert.equal(ios[2]!.id, 'remember');
  assert.equal(ios[2]!.checked, true);
});

test('wrapper ids stay put: other bounds, an own id, a named or non-view wrapper, another branch, a hidden node', () => {
  const b = [0, 0, 100, 50];
  const nodes = parseHierarchy(JSON.stringify([
    { uuid: 'root', class: 'android.widget.FrameLayout', bounds: [0, 0, 1080, 2400], children: ['a', 'c', 'e', 'g', 'i', 'k', 'm'] },
    { uuid: 'a', class: 'android.view.View', id: 'w1', bounds: b, children: ['b'] },
    { uuid: 'b', class: 'android.widget.Button', text: 'Smaller', bounds: [0, 0, 100, 40], children: [] },
    { uuid: 'c', class: 'android.view.View', id: 'w2', bounds: b, children: ['d'] },
    { uuid: 'd', class: 'android.widget.Button', id: 'own', text: 'Own id', bounds: b, children: [] },
    { uuid: 'e', class: 'android.view.View', id: 'w3', text: 'Named', bounds: b, children: ['f'] },
    { uuid: 'f', class: 'android.widget.Button', text: 'Inner', bounds: b, children: [] },
    // A native layout or image with an id keeps it, whatever its children: only Flutter's views are wrappers.
    { uuid: 'g', class: 'android.widget.FrameLayout', id: 'w4', bounds: b, children: ['h'] },
    { uuid: 'h', class: 'android.widget.TextView', text: 'Child', bounds: b, children: [] },
    { uuid: 'i', class: 'android.widget.ImageView', id: 'poster', bounds: b, children: [] },
    // Same bounds, but a sibling, not inside the wrapper: Android lifts only to descendants.
    { uuid: 'j', class: 'android.widget.TextView', text: 'Overlay', bounds: b, children: [] },
    { uuid: 'k', class: 'android.view.View', id: 'w5', bounds: b, children: ['l'] },
    { uuid: 'l', class: 'android.widget.TextView', text: 'Hidden', is_visible_to_user: false, bounds: b, children: [] },
    { uuid: 'm', class: 'android.view.View', id: 'w6', bounds: b, children: [] },
    { uuid: 'n', class: 'android.widget.TextView', text: 'Next to w6', bounds: b, children: [] },
  ]), 'android');
  assert.deepEqual(nodes.map((n) => n.id),
    [undefined, 'w1', undefined, 'w2', 'own', 'w3', undefined, 'w4', undefined, 'poster', undefined, 'w5', undefined, 'w6', undefined]);
});

test('iOS: an unlabeled button with an id keeps it over a labeled image with its bounds', () => {
  const b = { left: 0, top: 0, right: 44, bottom: 44 };
  const nodes = parseHierarchy(JSON.stringify([
    { uuid: 'p', elementType: 1, bounds: { left: 0, top: 0, right: 393, bottom: 852 }, children: ['btn'] },
    { uuid: 'btn', elementType: 9, identifier: 'close', bounds: b, children: ['img'] },
    { uuid: 'img', elementType: 43, label: 'xmark', bounds: b, children: [] },
  ]), 'ios');
  assert.equal(nodes[1]!.id, 'close');
  assert.equal(nodes[2]!.id, undefined);
});

// React Native 0.89 (new architecture) on an iOS 18 simulator: each <Text> is a text element
// with a text child exactly like it (examples/react-native).
test('a child that repeats its parent exactly loses its names; one that differs keeps them', () => {
  const b = { left: 16, top: 169, right: 377, bottom: 186 };
  const nodes = parseHierarchy(JSON.stringify([
    { uuid: 'a', elementType: 48, label: 'Rating: 3', bounds: b, children: ['b'] },
    { uuid: 'b', elementType: 48, label: 'Rating: 3', bounds: b, children: [] },
    { uuid: 'c', elementType: 48, label: 'Not signed in', identifier: 'status', bounds: b, children: ['d'] },
    { uuid: 'd', elementType: 48, label: 'Not signed in', identifier: 'status', bounds: b, children: [] },
    { uuid: 'e', elementType: 9, label: 'Message 1', bounds: b, children: ['f', 'g', 'h'] },
    { uuid: 'f', elementType: 48, label: 'Message 1', bounds: b, children: [] },
    { uuid: 'g', elementType: 9, label: 'Message 1', bounds: { ...b, bottom: 180 }, children: [] },
    { uuid: 'h', elementType: 9, label: 'Message 1', identifier: 'own', bounds: b, children: [] },
  ]), 'ios');
  // b repeats a; d repeats c (same id); f has another role, g other bounds, h its own id.
  assert.deepEqual(nodes.map((n) => n.label), ['Rating: 3', undefined, 'Not signed in', undefined, 'Message 1', 'Message 1', 'Message 1', 'Message 1']);
  assert.deepEqual(nodes.map((n) => n.id), [undefined, undefined, 'status', undefined, undefined, undefined, undefined, 'own']);
  assert.deepEqual(nodes.map((n) => n.echo), [undefined, true, undefined, true, undefined, undefined, undefined, undefined]);
  // A clickable child of a plain parent is not an echo (Android).
  const android = parseHierarchy(JSON.stringify([
    { uuid: 'x', class: 'android.widget.TextView', text: 'Go', bounds: [0, 0, 10, 10], children: ['y'] },
    { uuid: 'y', class: 'android.widget.TextView', text: 'Go', is_clickable: true, bounds: [0, 0, 10, 10], children: [] },
  ]), 'android');
  assert.equal(android[1]!.text, 'Go');
});
