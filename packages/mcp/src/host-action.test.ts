// act's `action`, one flat object, and the per-type check behind it: what tools/list shows (no
// union keywords, every action type and every field, each described by the actions that use it) and
// what an action that does not fit its type is told. HostActionArg (the schema) and hostAction (the
// check) are the two pieces a tool that takes actions is built from.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTION_VARIANTS, ActionIntent, type ActionIntentType } from '@apollo-run/agent';
import { toIntent } from './host.js';
import {
  fieldUse,
  HOST_ACTION_DESCRIPTIONS,
  HOST_ACTION_EXAMPLES,
  HOST_ACTION_FIELDS,
  HOST_ACTION_TYPES,
  HOST_FIELD_DESCRIPTIONS,
  HostAction,
  hostAction,
  HostActionArg,
  type HostActionField,
} from './host-action.js';
import { ToolError } from './errors.js';
import { acquire, call, refused, world, type Acted, type Observed, indexOf } from './test-support/host-world.js';

type Json = Record<string, unknown>;

/** Every key of a JSON schema, at any depth, with the path it is at. */
function keys(schema: unknown, path = '$', found: { key: string; path: string }[] = []): { key: string; path: string }[] {
  if (Array.isArray(schema)) schema.forEach((item, i) => keys(item, `${path}[${i}]`, found));
  else if (schema && typeof schema === 'object') {
    for (const [key, value] of Object.entries(schema)) {
      // A property may be named anything; only schema keywords are checked.
      if (!path.endsWith('.properties')) found.push({ key, path });
      keys(value, `${path}.${key}`, found);
    }
  }
  return found;
}

/** The planner's variants: each action type with its fields and whether the action may leave each out. */
const VARIANTS = ACTION_VARIANTS.map((variant) => ({
  type: variant.shape.type.value as ActionIntentType,
  fields: Object.entries(variant.shape)
    .filter(([key]) => key !== 'type')
    .map(([key, schema]) => ({ key: key as HostActionField, optional: (schema as { safeParse(v: unknown): { success: boolean } }).safeParse(undefined).success })),
}));

/** act's input schema as tools/list sends it: the whole of it, its `action` object, and that object's properties. */
async function actSchema(t: Parameters<typeof world>[0]): Promise<{ schema: Json; action: Json; properties: Record<string, Json>; description: string }> {
  const w = await world(t);
  const { tools } = await w.client.listTools();
  const act = tools.find((tool) => tool.name === 'act_on_device')!;
  const schema = act.inputSchema as Json;
  const action = (schema.properties as Record<string, Json>).action!;
  return { schema, action, properties: action.properties as Record<string, Json>, description: act.description ?? '' };
}

test('act_on_device schema: the action is one flat object with no oneOf, anyOf, allOf, const or $ref (every client passes it to its model unchanged)', async (t) => {
  const { schema, action, properties } = await actSchema(t);
  const banned = keys(schema).filter(({ key }) => ['oneOf', 'anyOf', 'allOf', 'const', '$ref', '$defs', 'definitions', 'not', 'if', 'then', 'else'].includes(key));
  assert.deepEqual(banned, [], 'no union, constant or reference keyword anywhere in act\'s input schema');
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false, 'unknown arguments are still refused');
  assert.deepEqual(Object.keys(schema.properties as Json), ['session', 'action', 'actions', 'includeScreenshot'], 'the action stays one argument, so a tool can take several of the same object');
  assert.deepEqual(schema.required, ['session'], 'action or actions: the tool refuses both and neither');
  assert.equal(action.type, 'object');
  assert.equal(action.additionalProperties, false, 'a field no action has is still refused');
  assert.deepEqual(action.required, ['type'], 'of an action only its type is always needed');
  // Every type is a plain one: no array of types either (a nullable field would be one).
  const typesOf = (node: unknown, inProperties = false): unknown[] => {
    if (Array.isArray(node)) return node.flatMap((item) => typesOf(item));
    if (!node || typeof node !== 'object') return [];
    return Object.entries(node).flatMap(([key, value]) => (key === 'type' && !inProperties ? [value] : typesOf(value, key === 'properties')));
  };
  const types = typesOf(schema);
  assert.ok(types.length > 20);
  for (const type of types) assert.equal(typeof type, 'string', `a schema type is one type, not ${JSON.stringify(type)}`);
  // Nested objects stay strict, and there are only the two targets and the permission entries.
  const objects = Object.entries(properties).filter(([, p]) => p.type === 'object' || (p.type === 'array' && (p.items as Json).type === 'object'));
  assert.deepEqual(objects.map(([name]) => name).sort(), ['permissions', 'target', 'to']);
  for (const name of ['target', 'to']) {
    assert.equal(properties[name]!.additionalProperties, false, name);
    assert.deepEqual(Object.keys(properties[name]!.properties as Json), ['index', 'x', 'y'], `${name}: one object, an index or a point`);
    assert.equal(properties[name]!.required, undefined, `${name}: which of them is given is checked on the server`);
  }
  assert.equal((properties.permissions!.items as Json).additionalProperties, false);
});

test('act_on_device schema: every action type and every field of every action is in it, generated from the planner\'s variants', async (t) => {
  const { properties } = await actSchema(t);
  assert.deepEqual(properties.type!.enum, VARIANTS.map((v) => v.type), 'type lists every action, in the planner\'s order');
  assert.deepEqual(HOST_ACTION_TYPES, VARIANTS.map((v) => v.type));
  const fields = [...new Set(VARIANTS.flatMap((v) => v.fields.map((f) => f.key)))];
  assert.deepEqual(Object.keys(properties), ['type', ...fields], 'the type and every field, each once');
  // What tools/list shows is the exported schema: the piece another tool reuses for its own actions.
  assert.deepEqual(Object.keys(HostActionArg.shape), ['type', ...fields]);
  assert.deepEqual([...HOST_ACTION_FIELDS], fields);
  assert.equal(new Set(Object.keys(properties)).size, Object.keys(properties).length);
  // The three tables are keyed by exactly the planner's actions and fields (the types make a missing key a build error).
  assert.deepEqual(Object.keys(HOST_ACTION_DESCRIPTIONS).sort(), VARIANTS.map((v) => v.type).sort());
  assert.deepEqual(Object.keys(HOST_ACTION_EXAMPLES).sort(), VARIANTS.map((v) => v.type).sort());
  assert.deepEqual(Object.keys(HOST_FIELD_DESCRIPTIONS).sort(), [...fields].sort());
  for (const field of fields) {
    const description = String(properties[field]!.description ?? '');
    const use = fieldUse(field);
    const required = VARIANTS.filter((v) => v.fields.some((f) => f.key === field && !f.optional)).map((v) => v.type);
    const optional = VARIANTS.filter((v) => v.fields.some((f) => f.key === field && f.optional)).map((v) => v.type);
    assert.deepEqual(use, { required, optional }, field);
    // The description starts with the action types that use the field: those that need it, then those that may leave it out.
    const expected = required.length ? `For ${required.join(', ')}${optional.length ? `; optional for ${optional.join(', ')}` : ''}.` : `Optional for ${optional.join(', ')}.`;
    assert.ok(description.startsWith(expected), `${field}: "${description}" starts with "${expected}"`);
    assert.equal(description, `${expected} ${HOST_FIELD_DESCRIPTIONS[field]}`.trim(), field);
  }
  // Fields two actions share are defined once, with every action's values.
  assert.deepEqual(properties.mode!.enum, ['light', 'dark', 'online', 'offline']);
  assert.match(String(properties.target!.description), /^For tap, long_press, drag; optional for input_text, swipe, pinch\. /);
  assert.match(String(properties.appId!.description), /^For launch_app, kill_app, set_permissions\./);
});

test('act_on_device schema: each action\'s line names every field the action uses', () => {
  for (const { type, fields } of VARIANTS) {
    for (const { key } of fields) assert.ok(HOST_ACTION_DESCRIPTIONS[type].includes(`\`${key}\``), `${type}'s description names \`${key}\``);
    // And no field of another action: a line that names a field promises the action takes it.
    for (const field of HOST_ACTION_FIELDS) {
      if (!fields.some((f) => f.key === field)) assert.ok(!HOST_ACTION_DESCRIPTIONS[type].includes(`\`${field}\``), `${type}'s description does not name \`${field}\``);
    }
  }
});

test('act_on_device check: every example is a valid call of its type, for the per-type rule and for the planner\'s schema', () => {
  for (const type of HOST_ACTION_TYPES) {
    const example = HOST_ACTION_EXAMPLES[type];
    assert.equal(example.type, type);
    const action = hostAction(example);
    assert.equal(action.type, type);
    assert.equal(HostAction.safeParse(action).success, true, `${type}: the per-type rule`);
    assert.equal(ActionIntent.safeParse(toIntent(action).intent).success, true, `${type}: the planner's schema`);
    // Every field the action needs is in its example.
    for (const { key, optional } of VARIANTS.find((v) => v.type === type)!.fields) if (!optional) assert.ok(key in example, `${type} example has ${key}`);
  }
});

/** Why `args` is refused: by the per-type rule (hostAction), else by the planner's schema it is then turned into (toIntent). */
const invalid = (args: Json, session?: string): string => {
  try {
    toIntent(hostAction(args, session));
  } catch (err) {
    assert.ok(err instanceof ToolError, String(err));
    assert.equal(err.code, 'invalid');
    return err.message;
  }
  return assert.fail(`${JSON.stringify(args)} was accepted`);
};

test('act_on_device check: an action that does not fit its type is refused, naming the type, the field and a valid one', () => {
  const example = (type: ActionIntentType): string => ` A valid ${type} action: ${JSON.stringify(HOST_ACTION_EXAMPLES[type])}`;
  // A field the action needs is missing.
  assert.equal(invalid({ type: 'tap' }), `act_on_device tap: \`target\` is missing.${example('tap')}`);
  assert.equal(invalid({ type: 'drag', target: { index: 1 } }), `act_on_device drag: \`to\` is missing.${example('drag')}`);
  assert.equal(invalid({ type: 'set_location' }), `act_on_device set_location: \`lat\`, \`lon\` are missing.${example('set_location')}`);
  assert.equal(invalid({ type: 'input_text', target: { index: 3 } }), `act_on_device input_text: \`text\` is missing.${example('input_text')}`);
  // A field of another action.
  assert.equal(invalid({ type: 'tap', target: { index: 1 }, text: 'hello' }), `act_on_device tap: \`text\` is not a field of tap (it takes \`target\`, \`repeat\`); leave it out.${example('tap')}`);
  assert.equal(invalid({ type: 'back', target: { index: 1 }, seconds: 2 }), `act_on_device back: \`target\`, \`seconds\` are not fields of back (it takes no fields); leave them out.${example('back')}`);
  assert.equal(invalid({ type: 'swipe', direction: 'up', to: { x: 1, y: 2 } }), `act_on_device swipe: \`to\` is not a field of swipe (it takes \`direction\`, \`target\`); leave it out.${example('swipe')}`);
  // A target that is neither an index nor a point.
  assert.match(invalid({ type: 'tap', target: { index: 1, x: 5, y: 6 } }), /^act_on_device tap: `target` names both an element and a point: give \{"index": n\} or \{"x": \.\., "y": \.\.\}, not both\. A valid tap action: /);
  assert.match(invalid({ type: 'tap', target: { x: 5 } }), /^act_on_device tap: `target` is a point with only one of x and y: give both\. /);
  assert.match(invalid({ type: 'tap', target: {} }), /^act_on_device tap: `target` is empty: give \{"index": n\} or \{"x": \.\., "y": \.\.\}\. /);
  assert.match(invalid({ type: 'drag', target: { index: 1 }, to: { y: 9 } }), /^act_on_device drag: `to` is a point with only one of x and y: give both\. /);
  // A value the planner's own check refuses: a range, an empty text, a whole number, a mode of the other action.
  assert.match(invalid({ type: 'tap', target: { index: 1 }, repeat: 11 }), /^act_on_device tap: repeat must be an integer from 1 to 10\. A valid tap action: /);
  assert.match(invalid({ type: 'tap', target: { index: 1 }, repeat: 1.5 }), /^act_on_device tap: repeat must be an integer from 1 to 10\. /);
  assert.match(invalid({ type: 'wait', seconds: 31 }), /^act_on_device wait: seconds must be a number above 0 and at most 30\. /);
  assert.match(invalid({ type: 'wait', seconds: 0 }), /^act_on_device wait: seconds must be /);
  assert.match(invalid({ type: 'press_key', key: '  ' }), /^act_on_device press_key: key must not be empty\. /);
  assert.match(invalid({ type: 'tap', target: { index: 1.5 } }), /^act_on_device tap: `target\.index` must be a whole number from 0: an element's \[index\] in the latest observation\. /);
  assert.match(invalid({ type: 'tap', target: { index: -1 } }), /^act_on_device tap: `target\.index` must be a whole number from 0/);
  assert.match(invalid({ type: 'tap', target: { x: 5, y: 200_000 } }), /^act_on_device tap: `target\.y` must be a number from 0 to 100000, in screen units\. /);
  assert.match(invalid({ type: 'drag', target: { x: -1, y: 5 }, to: { index: 2 } }), /^act_on_device drag: `target\.x` must be a number from 0 to 100000/);
  assert.match(invalid({ type: 'set_network', mode: 'dark' }), /^act_on_device set_network: `mode`: .*"online"\|"offline".* A valid set_network action: \{"type":"set_network","mode":"offline"\}$/);
  assert.match(invalid({ type: 'set_appearance', mode: 'offline' }), /^act_on_device set_appearance: `mode`: .*"light"\|"dark"/);
  assert.match(invalid({ type: 'set_permissions', appId: 'com.example.shop', permissions: [] }), /^act_on_device set_permissions: `permissions`: /);
  assert.match(
    invalid({ type: 'set_permissions', appId: 'com.example.shop', permissions: [{ permission: 'camera', state: 'grant' }, { permission: 'Camera', state: 'deny' }] }),
    /^act_on_device set_permissions: permissions must not name the same permission twice\. /,
  );
  assert.match(invalid({ type: 'set_permissions', appId: 'com.example.shop', permissions: [{ permission: 'camera', state: 'grant', extra: 1 }] }), /^act_on_device set_permissions: `permissions\.0`: .*extra/);
  // With the caller's session the example is the whole act call; without (one action of several), the action alone.
  assert.match(invalid({ type: 'tap' }, 'hs-0123abcd'), /A valid tap call: \{"session":"hs-0123abcd","action":\{"type":"tap","target":\{"index":12\}\}\}$/);
  assert.match(invalid({ type: 'tap' }), /A valid tap action: \{"type":"tap","target":\{"index":12\}\}$/);
  assert.match(invalid({ type: 'fly' }), /^act_on_device: "fly" is not an action type; the types are tap, long_press, /);
});

test('act_on_device check: a field given as null is left out; an optional target may be left out; nothing else is loosened', () => {
  assert.deepEqual(hostAction({ type: 'tap', target: { index: 4, x: null, y: null }, repeat: null, text: null, to: null }), { type: 'tap', target: { index: 4 } });
  assert.deepEqual(hostAction({ type: 'swipe', direction: 'up', target: null }), { type: 'swipe', direction: 'up' });
  assert.deepEqual(hostAction({ type: 'input_text', text: 'hi' }), { type: 'input_text', text: 'hi' });
  assert.deepEqual(hostAction({ type: 'pinch', scale: 2, target: { x: 10, y: 20 } }), { type: 'pinch', scale: 2, target: { x: 10, y: 20 } });
  // The schema and the check together, as a tool that takes several actions would use them: parse each, then check each.
  const batch = [{ type: 'input_text', text: 'ada@example.com', target: { index: 7 }, clear: null }, { type: 'tap', target: { x: 540, y: 1200 } }, { type: 'back' }];
  assert.deepEqual(
    batch.map((item) => hostAction(HostActionArg.parse(item))),
    [{ type: 'input_text', text: 'ada@example.com', target: { index: 7 } }, { type: 'tap', target: { x: 540, y: 1200 } }, { type: 'back' }],
  );
  assert.equal(HostActionArg.safeParse({ type: 'tap', target: { index: 1 }, session: 'hs-0123abcd' }).success, false, 'the action object is strict: act\'s own arguments are not action fields');
  assert.equal(HostActionArg.safeParse({ type: 'fly' }).success, false);
  // A required field given as null is missing, and null does not excuse a field of another action when it has a value.
  assert.match(invalid({ type: 'tap', target: null }), /`target` is missing/);
  assert.match(invalid({ type: 'tap', target: { index: null } }), /`target` is empty/);
  assert.match(invalid({ type: 'back', text: '' }), /`text` is not a field of back/);
  assert.match(invalid({ type: 'back', clear: false }), /`clear` is not a field of back/);
});

test('act_on_device: over the wire, a flat action drives the device, and one that does not fit its type is an invalid: error with a valid call', async (t) => {
  const w = await world(t);
  const session = await acquire(w);
  const observed = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  const email = indexOf(observed.out.observation.elements, 'hint="Email"');
  // Fields a model filled with null are left out.
  const typed = await call<Acted>(w, 'act_on_device', { session, action: { type: 'input_text', text: 'ada@example.com', target: { index: email, x: null, y: null }, clear: null, to: null, repeat: null } });
  assert.equal(typed.out.error, null);
  assert.equal(w.drivers[0]!.fields.email, 'ada@example.com');
  const before = w.drivers[0]!.performed.length;
  const sessionJson = `"session":"${session}"`;
  await refused(w, 'act_on_device', { session, action: { type: 'tap' } }, new RegExp(`^invalid: act_on_device tap: \`target\` is missing\\. A valid tap call: \\{${sessionJson},"action":\\{"type":"tap","target":\\{"index":12\\}\\}\\}$`));
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: email }, text: 'x' } }, /^invalid: act_on_device tap: `text` is not a field of tap \(it takes `target`, `repeat`\); leave it out\. A valid tap call: /);
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: email, x: 1, y: 2 } } }, /^invalid: act_on_device tap: `target` names both an element and a point/);
  await refused(w, 'act_on_device', { session, action: { type: 'set_network', mode: 'dark' } }, /^invalid: act_on_device set_network: `mode`: /);
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: email }, repeat: 99 } }, /^invalid: act_on_device tap: repeat must be an integer from 1 to 10\. /);
  // What the schema itself refuses stays an input validation error: an unknown argument or field, a wrong primitive, a type that is no action.
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: email } }, type: 'tap' }, /^Input validation error.*Unrecognized key/s);
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: email }, force: true } }, /^Input validation error.*Unrecognized key/s);
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: email, z: 1 } } }, /^Input validation error.*Unrecognized key/s);
  await refused(w, 'act_on_device', { session, action: { type: 'tap', target: { index: 'first' } } }, /^Input validation error/);
  await refused(w, 'act_on_device', { session, action: { type: 'click', target: { index: email } } }, /^Input validation error/);
  await refused(w, 'act_on_device', { session, action: { target: { index: email } } }, /^Input validation error/);
  await refused(w, 'act_on_device', { session, type: 'tap', target: { index: email } }, /^Input validation error/);
  assert.equal(w.drivers[0]!.performed.length, before, 'nothing of a refused call reached the device');
  // The action is checked before the session is looked up: an invalid call on an unknown session is told to fix the call.
  await refused(w, 'act_on_device', { session: 'hs-00000000', action: { type: 'tap' } }, /^invalid: act_on_device tap: `target` is missing/);
  await refused(w, 'act_on_device', { session: 'hs-00000000', action: { type: 'back' } }, /^not_found: no host session hs-00000000/);
});
