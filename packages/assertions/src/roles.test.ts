import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseHierarchy, type Platform } from '@apollo-run/devices';
import { findNodes } from './selector.js';

const android = (...classes: string[]) => parseHierarchy(JSON.stringify(
  classes.map((c, i) => ({ uuid: `a${i}`, text: c, class: `android.widget.${c}`, bounds: [0, i * 50, 100, i * 50 + 40] })),
), 'android');
const ios = (...types: number[]) => parseHierarchy(JSON.stringify(
  types.map((t, i) => ({ uuid: `i${i}`, label: `t${t}`, elementType: t, bounds: [0, i * 50, 100, i * 50 + 40] })),
), 'ios');

const found = (platform: Platform, nodes: ReturnType<typeof android>, role: string): string[] =>
  findNodes(nodes, `role:${role}`).map((n) => (platform === 'android' ? n.text! : n.label!));

test('a common role name finds the control on Android', () => {
  const nodes = android('CheckBox', 'RadioButton', 'TextView', 'ImageView', 'SeekBar', 'ProgressBar', 'Button', 'ImageButton');
  const one = (role: string) => found('android', nodes, role);
  assert.deepEqual(one('checkbox'), ['CheckBox']);
  assert.deepEqual(one('radio'), ['RadioButton']);
  assert.deepEqual(one('text'), ['TextView']);
  assert.deepEqual(one('image'), ['ImageView']);
  assert.deepEqual(one('slider'), ['SeekBar']);
  assert.deepEqual(one('progress'), ['ProgressBar']);
  assert.deepEqual(one('button'), ['Button', 'ImageButton']);
  assert.deepEqual(one('image_button'), ['ImageButton']);
});

test('the Android spelling of a role finds the control on iOS', () => {
  const nodes = ios(12, 10, 48, 43, 33, 35, 9);
  const one = (role: string) => found('ios', nodes, role);
  assert.deepEqual(one('check_box'), ['t12']);
  assert.deepEqual(one('radio_button'), ['t10']);
  // `text_view` is not every label: on iOS it is the multi-line element, and `text` finds that too.
  assert.deepEqual(one('text_view'), []);
  assert.deepEqual(found('ios', ios(48, 52), 'text_view'), ['t52']);
  assert.deepEqual(found('ios', ios(48, 52), 'text'), ['t48', 't52']);
  assert.deepEqual(one('image_view'), ['t43']);
  assert.deepEqual(one('seek_bar'), ['t33']);
  assert.deepEqual(one('progress_bar'), ['t35']);
  assert.deepEqual(one('image_button'), []);
});

test('a field a test can type into and a toggle go by the same name on both platforms', () => {
  const nodes = parseHierarchy(JSON.stringify([
    { uuid: 'a0', text: 'email', class: 'android.widget.EditText', is_editable: true, bounds: [0, 0, 100, 40] },
    { uuid: 'a1', text: 'mute', class: 'android.widget.ToggleButton', bounds: [0, 50, 100, 90] },
  ]), 'android');
  assert.deepEqual(found('android', nodes, 'edit_text'), ['email']);
  assert.deepEqual(found('android', nodes, 'text_field'), ['email']);
  assert.deepEqual(found('android', nodes, 'toggle'), ['mute']);
  assert.deepEqual(found('ios', ios(49, 41), 'edit_text'), ['t49']);
  assert.deepEqual(found('ios', ios(49, 41), 'toggle_button'), ['t41']);
});

test('an Android password field is found as the secure_text_field it is on iOS', () => {
  const nodes = parseHierarchy(JSON.stringify([
    { uuid: 'a0', text: 'email', class: 'android.widget.EditText', is_editable: true, is_password: false, bounds: [0, 0, 100, 40] },
    { uuid: 'a1', text: 'pin', class: 'android.widget.EditText', is_editable: true, is_password: true, bounds: [0, 50, 100, 90] },
  ]), 'android');
  assert.deepEqual(found('android', nodes, 'secure_text_field'), ['pin']);
  assert.deepEqual(found('android', nodes, 'text_field'), ['email', 'pin']);
});
