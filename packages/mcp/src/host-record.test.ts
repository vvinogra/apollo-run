import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ActionIntent } from '@apollo-run/agent';
import type { UiNode } from '@apollo-run/devices';
import { describeTarget, recordIntent, stepOf, stepsOf, testYaml, type RecordedAct } from './host-record.js';

const node = (o: Partial<UiNode>): UiNode => ({ index: 1, role: 'android.widget.Button', bounds: { x: 0, y: 0, width: 10, height: 10 }, enabled: true, children: [], ...o });
const rec = (intent: ActionIntent, targets: RecordedAct['targets'] = [], extra: Partial<RecordedAct> = {}): RecordedAct => ({ n: 7, intent, targets, maskedFields: [], sessionApps: ['a.b'], ...extra });
const id = (t: string): string => t;

test('describeTarget: text, label, hint or id, a kind of element, and masking', () => {
  assert.deepEqual(describeTarget(node({ text: 'Sign  in' }), undefined, id), { text: 'Sign in', kind: 'button', masked: false });
  assert.deepEqual(describeTarget(node({ role: 'android.widget.EditText', id: 'email', hint: 'Email', text: 'ada@example.com' }), undefined, id), { text: 'Email', id: 'email', kind: 'field', masked: false });
  assert.equal(describeTarget(node({ role: 'XCUIElementTypeTable', label: 'Orders' }), undefined, id).kind, 'list');
  assert.equal(describeTarget(node({ role: 'android.widget.TabWidget', label: 'Home' }), undefined, id).kind, 'tab');
  const spaced = describeTarget(node({ text: 'token ab  cd12345' }), undefined, (t) => t.replace('ab  cd12345', '***'));
  assert.equal(spaced.text, 'token ***');
  assert.equal(spaced.masked, true);
  assert.deepEqual(describeTarget(undefined, { x: 10.4, y: 20.6 }, id), { kind: 'element', point: { x: 10, y: 21 }, masked: false });
  const masked = describeTarget(node({ text: 'code 123456' }), undefined, (t) => t.replace('123456', '***'));
  assert.equal(masked.text, 'code ***');
  assert.equal(masked.masked, true);
});

test('stepsOf: stopping an app and launching it again right after is one step, else each act is its own', () => {
  const kill = rec({ type: 'kill_app', appId: 'a.b' });
  const launch = rec({ type: 'launch_app', appId: 'a.b' });
  const back = rec({ type: 'back' });
  assert.deepEqual(stepsOf([kill, launch, back]).steps, ['Stop the app and launch it again', 'Go back']);
  assert.deepEqual(stepsOf([back, kill, rec({ type: 'launch_app', appId: 'a.b', clearState: true })]).steps, ['Go back', 'Stop the app and launch it again with its data cleared']);
  assert.deepEqual(stepsOf([rec({ type: 'kill_app', appId: 'c.d' }), launch]).steps, ['Stop the app "c.d"', 'Launch the app'], 'another app');
  assert.deepEqual(stepsOf([kill, back, launch]).steps, ['Stop the app', 'Go back', 'Launch the app']);
  assert.deepEqual(stepsOf([launch, kill]).steps, ['Launch the app', 'Stop the app']);
});

test('stepOf words each action and makes device steps for network and biometrics', () => {
  const btn = { text: 'Pay', kind: 'button', masked: false };
  assert.equal(stepOf(rec({ type: 'tap', target: { description: '', index: 1 } }, [btn])).step, 'Tap the "Pay" button');
  assert.equal(stepOf(rec({ type: 'tap', target: { description: '', index: 1 }, repeat: 3 }, [btn])).step, 'Tap the "Pay" button 3 times');
  assert.equal(stepOf(rec({ type: 'input_text', text: 'abc', target: null, clear: true })).step, 'Clear the field and type "abc"');
  assert.equal(stepOf(rec({ type: 'launch_app', appId: 'other.app' })).step, 'Launch the app "other.app"');
  assert.equal(stepOf(rec({ type: 'long_press', target: { description: '', index: 1 }, durationMs: 1500 }, [btn])).step, 'Long-press the "Pay" button for 1500 ms');
  const ph = stepOf(rec({ type: 'input_text', text: '${variables.base}', target: null }));
  assert.equal(ph.step, undefined);
  assert.match(ph.warnings.at(-1)!, /left out/);
  // Text a test would refuse to load, as a near miss of a reference, is left out too.
  assert.equal(stepOf(rec({ type: 'input_text', text: '{secrets.password}', target: null })).step, undefined);
  // So is text whose backslash loading would drop as an escape.
  assert.equal(stepOf(rec({ type: 'input_text', text: 'C:\\{secrets.password}', target: null })).step, undefined);
  assert.equal(stepOf(rec({ type: 'swipe', direction: 'up', target: null })).step, 'Swipe up');
  assert.equal(stepOf(rec({ type: 'launch_app', appId: 'a.b', clearState: true })).step, 'Launch the app with its data cleared');
  assert.deepEqual(stepOf(rec({ type: 'set_network', mode: 'offline' })).step, { device: { network: 'offline' } });
  assert.deepEqual(stepOf(rec({ type: 'biometric', result: 'no_match' })).step, { device: { biometric: 'no_match' } });
  const point = stepOf(rec({ type: 'tap', target: { description: '', index: null } }, [{ kind: 'element', point: { x: 5, y: 6 }, masked: false }]));
  assert.equal(point.step, 'Tap the point (5, 6)');
  assert.match(point.warnings[0]!, /^step 7: the target was a point/);
});

test('testYaml quotes texts safely', () => {
  const yaml = testYaml({ name: 'a: b', steps: ['Type "x: y # z" in the "Email" field', { device: { network: 'offline' } }], asserts: [{ visible: '- dash' }] });
  assert.match(yaml, /^# Recorded from a host-agent session/);
  assert.match(yaml, /name: "a: b"|name: 'a: b'/);
  assert.match(yaml, /- device:\n\s+network: offline/);
  assert.match(yaml, /visible: "- dash"|visible: '- dash'/);
});

test('recordIntent masks every free-text field and cuts long ones', () => {
  const scrub = (t: string): string => t.split('s3cret').join('***');
  const r = recordIntent({ type: 'deep_link', url: 'shop://x?token=s3cret' }, scrub);
  assert.deepEqual(r, { intent: { type: 'deep_link', url: 'shop://x?token=***' }, maskedFields: ['url'] });
  const long = recordIntent({ type: 'input_text', text: 'y'.repeat(5000), target: null }, scrub);
  assert.equal((long.intent as { text: string }).text.length, 2000);
  const perms = recordIntent({ type: 'set_permissions', appId: 'a.b', permissions: [{ permission: 's3cret', state: 'grant' }] }, scrub);
  assert.deepEqual(perms.maskedFields, ['permission']);
  assert.match(stepOf({ n: 1, ...perms, targets: [], sessionApps: ['a.b'] }).warnings[0]!, /permission held a secret/);
});
