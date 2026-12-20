/**
 * One action of `act_on_device`. Two views of the planner's action schema (`ACTION_VARIANTS`), both built
 * from it, so a new planner action reaches the host in both or does not build:
 *
 * - `HostActionArg`, what `tools/list` shows as `act_on_device`'s `action`: one flat object. `type` is an enum
 *   of the action types and every other field is defined once and optional, its description naming
 *   the action types that use it. No `oneOf`, `anyOf`, `allOf`, `const` or `$ref`: clients pass
 *   such a schema to their model unchanged, where a 22-variant union is rewritten, cut or dropped
 *   by some.
 * - `HostAction`, the per-type rules: one strict object per action type, the planner's fields and
 *   checks with each target an element index or a point. `hostAction` checks a flat action against
 *   its type's rule, so a field the type does not use, a missing one or a value out of range is
 *   refused as before, with a message that names the type and the field and shows a valid action.
 *
 * The two are the pieces a tool needs to take actions: `HostActionArg` as the argument's schema (one
 * action, or an array of them) and `hostAction` to check each one.
 *
 * A field given as `null` counts as left out (models fill the optional fields they do not use with
 * null); any other value in a field the action type does not use is refused.
 */
import { ACTION_VARIANTS, type ActionIntent, type ActionIntentType } from '@apollo-run/agent';
import { z } from 'zod';
import { ToolError } from './errors.js';

/** A target as the host names it: an element of the last observation, or a point on the screen. */
export const HostTarget = z.union([
  z.strictObject({ index: z.number().int().min(0).max(1_000_000) }),
  z.strictObject({ x: z.number().min(0).max(100_000), y: z.number().min(0).max(100_000) }),
]);
export type HostTarget = z.output<typeof HostTarget>;

/** set_permissions entries, strict (the planner's are plain objects). */
const PermissionEntries = z
  .array(z.strictObject({ permission: z.string().min(1).max(200), state: z.enum(['grant', 'deny', 'unset']) }))
  .min(1)
  .max(50);

/**
 * What `act_on_device`'s schema says about each action. The planner's own descriptions (ACTION_VARIANTS) are
 * prompt text for a model that works toward a test's goal and copies `${secrets.*}` placeholders;
 * the host agent drives the device itself, has no goal on this side and may use no placeholder
 * (placeholderRefusal), so it gets its own: what the action does, each of its fields by name (in
 * backticks), and the user opt-in it needs (policyViolation). Keyed by every action type, so a new
 * planner action does not build until it has a host description.
 */
export const HOST_ACTION_DESCRIPTIONS: Readonly<Record<ActionIntentType, string>> = {
  tap: 'Tap `target`. `repeat` (1-10) taps it that many times.',
  long_press: 'Long-press `target` for `durationMs` (at most 10 000).',
  input_text:
    'Type `text`: the only way to enter text (do not tap keyboard keys). `target` is the field to tap first; leave it out when the field is ' +
    'already focused. `clear` empties the field first. Type only values you already know: a ${secrets.*} or ${memory.*} placeholder is refused.',
  erase_text: 'Delete `count` characters before the cursor of the focused field (all when left out; at most 500).',
  swipe:
    'Scroll. `direction` is the finger movement: to see content below, swipe up. `target` is the element or point to swipe on, such as a list; ' +
    'left out, the whole screen.',
  drag: 'Drag from `target` to `to`.',
  pinch: 'Pinch: `scale` above 1 zooms in, below 1 zooms out. `target` is its centre; left out, the middle of the screen.',
  back: 'Go back one screen (Android system back).',
  home: 'Go to the device home screen. It leaves the app: needs the leave-app opt-in.',
  hide_keyboard: 'Close the on-screen keyboard.',
  press_key: 'Press `key`, a hardware or keyboard key, e.g. "enter". A key that leaves the app (home, app_switch, search, lock, ...) needs the leave-app opt-in.',
  rotate: 'Rotate the device to `orientation`. Needs the device-settings opt-in.',
  deep_link: 'Open `url`, a URL or deep link (on Android in the session\'s app only). Needs the deep-links opt-in.',
  launch_app: 'Launch or restart the session\'s app (`appId`: one of acquire_device\'s appIds). `clearState` wipes its data first and needs the clear-state opt-in.',
  kill_app: 'Force-stop the session\'s app (`appId`).',
  set_location: 'Set the device GPS location (`lat`, `lon`). Needs the device-settings opt-in.',
  set_appearance: 'Switch to light or dark `mode`. Needs the device-settings opt-in.',
  set_locale: 'Change the device `locale`, e.g. "es-ES". Needs the device-settings opt-in.',
  set_permissions:
    'Grant, deny or unset (back to never asked, so the app prompts again) `permissions` of the session\'s app (`appId`), e.g. ' +
    '[{"permission":"camera","state":"grant"}]. Needs the set-permissions opt-in.',
  set_network: 'Turn the device network off (`mode` offline) or back on (online). Needs the device-settings opt-in.',
  biometric: 'Answer a fingerprint / Face ID prompt on an emulator or simulator: `result` match succeeds, no_match fails. Needs the biometrics opt-in.',
  wait: 'Wait `seconds` (at most 30; not a device action). To wait for a log line, a request or an element, use wait_for_condition.',
};

type KeysOfUnion<T> = T extends unknown ? keyof T : never;
/** Every field an action may have besides its `type`. */
export type HostActionField = Exclude<KeysOfUnion<ActionIntent>, 'type'>;

/**
 * What the flat schema says about each field after the action types that use it (fieldUse): only
 * what the action's own line (HOST_ACTION_DESCRIPTIONS, which names every field it uses) and the
 * field's type leave unsaid, so often nothing. Keyed by every field of every action, so a new
 * planner field does not build until someone has decided what, if anything, to say here.
 */
export const HOST_FIELD_DESCRIPTIONS: Readonly<Record<HostActionField, string>> = {
  target: 'An element, {"index": n} (its [index] in the latest observation), or a point, {"x": .., "y": ..} in `screen` units: one or the other.',
  to: 'An element or a point, as `target`.',
  text: '',
  clear: '',
  repeat: 'Default 1.',
  durationMs: 'Milliseconds.',
  count: '',
  direction: '',
  scale: '',
  key: '',
  orientation: '',
  url: '',
  appId: 'One of acquire_device\'s appIds.',
  clearState: '',
  lat: '-90 to 90.',
  lon: '-180 to 180.',
  mode: 'light or dark for set_appearance, online or offline for set_network.',
  locale: '',
  permissions: '',
  result: '',
  seconds: '',
};

/**
 * One valid action of each type, as `act_on_device`'s `action`: what an `invalid:` answer shows. Keyed by
 * every action type; `host-action.test.ts` checks that each passes its own rule.
 */
export const HOST_ACTION_EXAMPLES: Readonly<Record<ActionIntentType, Readonly<Record<string, unknown>>>> = {
  tap: { type: 'tap', target: { index: 12 } },
  long_press: { type: 'long_press', target: { index: 12 }, durationMs: 1500 },
  input_text: { type: 'input_text', text: 'ada@example.com', target: { index: 7 } },
  erase_text: { type: 'erase_text' },
  swipe: { type: 'swipe', direction: 'up' },
  drag: { type: 'drag', target: { index: 4 }, to: { x: 540, y: 1200 } },
  pinch: { type: 'pinch', scale: 2 },
  back: { type: 'back' },
  home: { type: 'home' },
  hide_keyboard: { type: 'hide_keyboard' },
  press_key: { type: 'press_key', key: 'enter' },
  rotate: { type: 'rotate', orientation: 'landscape' },
  deep_link: { type: 'deep_link', url: 'myapp://orders/42' },
  launch_app: { type: 'launch_app', appId: 'com.example.app' },
  kill_app: { type: 'kill_app', appId: 'com.example.app' },
  set_location: { type: 'set_location', lat: 52.52, lon: 13.405 },
  set_appearance: { type: 'set_appearance', mode: 'dark' },
  set_locale: { type: 'set_locale', locale: 'es-ES' },
  set_permissions: { type: 'set_permissions', appId: 'com.example.app', permissions: [{ permission: 'camera', state: 'grant' }] },
  set_network: { type: 'set_network', mode: 'offline' },
  biometric: { type: 'biometric', result: 'match' },
  wait: { type: 'wait', seconds: 2 },
};

type Variant = (typeof ACTION_VARIANTS)[number];
const typeOf = (variant: Variant): ActionIntentType => variant.shape.type.value;
const fieldsOf = (variant: Variant): [HostActionField, z.ZodType][] =>
  (Object.entries(variant.shape) as [string, z.ZodType][]).filter(([key]) => key !== 'type') as [HostActionField, z.ZodType][];
/** Whether an action may leave `field` out. */
const optional = (field: z.ZodType): boolean => field.safeParse(undefined).success;

/** One planner action variant with host targets and the host's description: same fields and checks, strict. */
function hostVariant(variant: Variant): z.ZodObject {
  const shape: Record<string, z.ZodType> = { type: variant.shape.type };
  for (const [key, field] of fieldsOf(variant)) {
    // An optional target (input_text, swipe, pinch) may be left out (or null); a required one may not.
    if (key === 'target' || key === 'to') shape[key] = optional(field) ? HostTarget.nullable().optional() : HostTarget;
    else if (key === 'permissions') shape[key] = PermissionEntries;
    else shape[key] = field;
  }
  return z.strictObject(shape).describe(HOST_ACTION_DESCRIPTIONS[typeOf(variant)]);
}

const HOST_VARIANTS = new Map<ActionIntentType, z.ZodObject>(ACTION_VARIANTS.map((variant) => [typeOf(variant), hostVariant(variant)]));

/**
 * The per-type rules: the planner's action schema (ACTION_VARIANTS, so a new action reaches the
 * host too) with each `target` / `to` an element index or a point, every object strict, and each
 * action described for the host (HOST_ACTION_DESCRIPTIONS). Not what `tools/list` shows
 * (HostActionArg): `hostAction` checks an action against it.
 */
export const HostAction = z.discriminatedUnion('type', [...HOST_VARIANTS.values()] as unknown as [z.ZodObject, ...z.ZodObject[]]);
/** A validated host action, before it becomes an ActionIntent. */
export type HostAction = { type: string; target?: HostTarget | null; to?: HostTarget } & Record<string, unknown>;

/** The action types, in the planner's order. */
export const HOST_ACTION_TYPES = ACTION_VARIANTS.map(typeOf) as [ActionIntentType, ...ActionIntentType[]];

/** Every field of every action, in the order the actions first use them. */
export const HOST_ACTION_FIELDS: readonly HostActionField[] = [...new Set(ACTION_VARIANTS.flatMap((variant) => fieldsOf(variant).map(([key]) => key)))];

/** The action types that use `field`: those that need it, and those that may leave it out. */
export function fieldUse(field: HostActionField): { required: ActionIntentType[]; optional: ActionIntentType[] } {
  const use = { required: [] as ActionIntentType[], optional: [] as ActionIntentType[] };
  for (const variant of ACTION_VARIANTS) {
    const schema = (variant.shape as Record<string, z.ZodType | undefined>)[field];
    if (schema) use[optional(schema) ? 'optional' : 'required'].push(typeOf(variant));
  }
  return use;
}

/** `For tap, long_press, drag; optional for input_text, swipe, pinch.` */
function useText(field: HostActionField): string {
  const { required, optional: may } = fieldUse(field);
  if (required.length === 0) return `Optional for ${may.join(', ')}.`;
  return `For ${required.join(', ')}${may.length ? `; optional for ${may.join(', ')}` : ''}.`;
}

/** A field the agent may leave out or give as null: null is taken as left out, before the field's own check. */
const leftOut = <T extends z.ZodType>(schema: T) => z.preprocess((value) => (value === null ? undefined : value), schema.optional()).optional();

/**
 * A target in the flat schema: one object, no union and no ranges; `strictTarget` checks that it is
 * an index or a point, and the per-type rule (HostTarget) that the index is a whole number and the
 * values are in range.
 */
const TargetArg = z.strictObject({ index: leftOut(z.number()), x: leftOut(z.number()), y: leftOut(z.number()) });

interface Def {
  type: string;
  innerType?: z.ZodType;
  out?: z.ZodType;
  entries?: Record<string, string | number>;
}
const defOf = (schema: z.ZodType): Def => schema._zod.def as unknown as Def;

/** `schema` without its optional, nullable and preprocess wrappers (the planner's `orNull`). */
function unwrap(schema: z.ZodType): z.ZodType {
  let inner = schema;
  for (;;) {
    const def = defOf(inner);
    if ((def.type === 'optional' || def.type === 'nullable' || def.type === 'default') && def.innerType) inner = def.innerType;
    else if (def.type === 'pipe' && def.out) inner = def.out;
    else return inner;
  }
}

/**
 * The flat schema's type of `field`: what every action that uses it accepts, without the ranges
 * (the per-type rule checks them, and the descriptions state them). A string, number or boolean as
 * it is; enums as one enum of every action's values (`mode`: light, dark, online, offline); targets
 * and permission entries as the host's own. A field of any other kind fails here, at load.
 */
function flatField(field: HostActionField): z.ZodType {
  if (field === 'target' || field === 'to') return TargetArg;
  if (field === 'permissions') return PermissionEntries;
  const schemas = ACTION_VARIANTS.flatMap((variant) => {
    const schema = (variant.shape as Record<string, z.ZodType | undefined>)[field];
    return schema ? [unwrap(schema)] : [];
  });
  const kinds = [...new Set(schemas.map((schema) => defOf(schema).type))];
  if (kinds.length === 1) {
    if (kinds[0] === 'string') return z.string();
    if (kinds[0] === 'number') return z.number();
    if (kinds[0] === 'boolean') return z.boolean();
    if (kinds[0] === 'enum') {
      const values = [...new Set(schemas.flatMap((schema) => Object.values(defOf(schema).entries ?? {}).map(String)))];
      if (values.length > 0) return z.enum(values as [string, ...string[]]);
    }
  }
  throw new Error(`act_on_device: the flat schema cannot carry the action field "${field}" (${kinds.join(' and ')}): give it a type in flatField`);
}

/**
 * The fields of the flat action: `type`, an enum whose description is the action catalog (one line
 * per action: HOST_ACTION_DESCRIPTIONS), then every field of every action once, optional, described
 * by the action types that use it and its value. Generated from ACTION_VARIANTS: nothing here names
 * an action or a field by hand.
 */
export const HOST_ACTION_SHAPE: Readonly<Record<string, z.ZodType>> = {
  type: z.enum(HOST_ACTION_TYPES).describe(
    `The action; give only the fields it uses.\n${HOST_ACTION_TYPES.map((type) => `${type}: ${HOST_ACTION_DESCRIPTIONS[type]}`).join('\n')}`,
  ),
  ...Object.fromEntries(HOST_ACTION_FIELDS.map((field) => [field, leftOut(flatField(field)).describe(`${useText(field)} ${HOST_FIELD_DESCRIPTIONS[field]}`.trim())])),
};

/**
 * One action as the agent gives it and `tools/list` shows it: one flat strict object
 * (HOST_ACTION_SHAPE). The schema of `act_on_device`'s `action`, and of each item where a tool takes several.
 * It says which fields exist and their kinds; `hostAction` then checks the action against its
 * type's rule.
 */
export const HostActionArg = z.strictObject(HOST_ACTION_SHAPE);
export type HostActionArg = z.output<typeof HostActionArg>;

const quoted = (names: readonly string[]): string => names.map((name) => `\`${name}\``).join(', ');

/**
 * The `invalid` error of an action that does not fit its type: the type, what is wrong, and a valid
 * one. With `session` (a call with one action) the example is the whole `act_on_device` call; without, the
 * action alone, for a caller that checks one action of several.
 */
export function invalidAction(type: ActionIntentType, problem: string, session?: string): ToolError {
  const action = HOST_ACTION_EXAMPLES[type];
  const example = session === undefined ? `A valid ${type} action: ${JSON.stringify(action)}` : `A valid ${type} call: ${JSON.stringify({ session, action })}`;
  return new ToolError('invalid', `act_on_device ${type}: ${problem}. ${example}`);
}

/** A schema's issues as one line: each with its field, unless the message names it itself (the planner's range checks do). */
export function issueText(issues: readonly { path: PropertyKey[]; message: string }[]): string {
  const problems = issues.map((issue) => {
    const at = issue.path.map(String).join('.');
    return at === '' || issue.message.startsWith(String(issue.path[0])) ? issue.message : `\`${at}\`: ${issue.message}`;
  });
  return [...new Set(problems)].join('; ');
}

/** `target` or `to` as the per-type rule takes it: an index, or a point with both coordinates; `fail` says what is wrong. */
function strictTarget(field: string, value: unknown, fail: (problem: string) => never): HostTarget {
  const { index, x, y } = (value ?? {}) as { index?: number | null; x?: number | null; y?: number | null };
  const has = (v: number | null | undefined): v is number => v !== undefined && v !== null;
  const point = has(x) || has(y);
  if (has(index) && point) return fail(`\`${field}\` names both an element and a point: give {"index": n} or {"x": .., "y": ..}, not both`);
  if (has(index)) {
    if (!Number.isInteger(index) || index < 0 || index > 1_000_000) return fail(`\`${field}.index\` must be a whole number from 0: an element's [index] in the latest observation`);
    return { index };
  }
  if (has(x) && has(y)) {
    for (const [name, value] of [['x', x], ['y', y]] as const) {
      if (!(value >= 0 && value <= 100_000)) return fail(`\`${field}.${name}\` must be a number from 0 to 100000, in screen units`);
    }
    return { x, y };
  }
  return fail(point ? `\`${field}\` is a point with only one of x and y: give both` : `\`${field}\` is empty: give {"index": n} or {"x": .., "y": ..}`);
}

/**
 * One flat action (HostActionArg, already parsed) as a validated HostAction, checked against its
 * type's rule. Refused as `invalid` when a field is given that the type does not use, one it needs
 * is missing, a target is not an index or a point, or a value fails the planner's own check (a
 * range, an empty string, a mode of the other action): the message names the action type and the
 * field, and ends with a valid action of that type (the whole `act_on_device` call when `session` is given).
 * Pure: it looks at no session and no device, so a tool that takes several actions can check each
 * before anything is performed.
 */
export function hostAction(args: Readonly<Record<string, unknown>>, session?: string): HostAction {
  const type = args.type as ActionIntentType;
  const variant = HOST_VARIANTS.get(type);
  if (!variant) throw new ToolError('invalid', `act_on_device: "${String(args.type)}" is not an action type; the types are ${HOST_ACTION_TYPES.join(', ')}`);
  const fail = (problem: string): never => {
    throw invalidAction(type, problem, session);
  };
  const own = Object.keys(variant.shape).filter((key) => key !== 'type') as HostActionField[];
  const given = HOST_ACTION_FIELDS.filter((field) => args[field] !== undefined && args[field] !== null);
  const extra = given.filter((field) => !own.includes(field));
  if (extra.length > 0) {
    const takes = own.length ? `it takes ${quoted(own)}` : 'it takes no fields';
    fail(`${quoted(extra)} ${extra.length === 1 ? 'is not a field' : 'are not fields'} of ${type} (${takes}); leave ${extra.length === 1 ? 'it' : 'them'} out`);
  }
  const missing = own.filter((field) => !given.includes(field) && !optional(variant.shape[field] as z.ZodType));
  if (missing.length > 0) fail(`${quoted(missing)} ${missing.length === 1 ? 'is' : 'are'} missing`);
  const action: Record<string, unknown> = { type };
  for (const field of given) action[field] = field === 'target' || field === 'to' ? strictTarget(field, args[field], fail) : args[field];
  const parsed = variant.safeParse(action);
  if (!parsed.success) fail(issueText(parsed.error.issues));
  return parsed.data as HostAction;
}
