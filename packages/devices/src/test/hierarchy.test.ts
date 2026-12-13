import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHierarchy } from '../core/hierarchy.js';
import { ANDROID_HIERARCHY, IOS_HIERARCHY } from '../testing/fakes.js';

test('Android flat payload -> UiNode[] with child indices and x/y/width/height bounds', () => {
  const nodes = parseHierarchy(ANDROID_HIERARCHY, 'android');
  assert.deepEqual(nodes[1], { index: 1, role: 'button', id: 'sign_in', text: 'Sign in', bounds: { x: 100, y: 200, width: 400, height: 100 }, enabled: true, children: [] });
  assert.deepEqual(nodes[0]!.children, [1]);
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
