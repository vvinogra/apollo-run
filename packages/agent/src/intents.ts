import { z } from 'zod';
import type { DriverAction } from '@apollo-run/devices';

// Number fields avoid `.int()`, `.min()` and `.max()`: they emit `minimum`/`maximum`, which some
// providers' structured-output modes reject. Ranges are checked with `.refine`, which Zod
// validates (triggering the providers repair retry) but leaves out of the JSON schema.
const inRange = (what: string, min: number, max: number, opts: { integer?: boolean; exclusiveMin?: boolean } = {}) =>
  z.number().refine(
    (v) => Number.isFinite(v) && (opts.exclusiveMin ? v > min : v >= min) && v <= max && (!opts.integer || Number.isInteger(v)),
    `${what} must be ${opts.integer ? 'an integer' : 'a number'} ${opts.exclusiveMin ? 'above' : 'from'} ${min} ${opts.exclusiveMin ? 'and at most' : 'to'} ${max}`,
  );
const positive = (what: string) => z.number().refine((v) => Number.isFinite(v) && v > 0, `${what} must be a positive number`);
const nonEmpty = (what: string) => z.string().refine((v) => v.trim().length > 0, `${what} must not be empty`);

/**
 * An optional field that also takes `null` (read as left out). Models fill an optional field with `null`
 * often, above all next to nullable fields, and refusing it costs a repair retry or the step. The JSON
 * schema keeps the field optional and non-nullable, so the property counts stay as they were.
 */
const opt = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === null ? undefined : v), schema.optional());

/**
 * A field the model may leave empty. It is required-and-nullable in the JSON schema (Anthropic native
 * structured output allows at most 10 optional properties in the whole schema), while validation
 * still accepts an omitted key and turns it into `null`, so prompt-only providers are not penalised.
 */
export const orNull = <T extends z.ZodType>(schema: T) => z.preprocess((v) => (v === undefined ? null : v), schema.nullable());

export const TargetRef = z
  .object({
    description: nonEmpty('target.description').describe(
      'Grounding-ready description: visible text, container and position, e.g. "the Search icon in the top-right corner of the toolbar".',
    ),
    index: orNull(z.number()).describe('The [index] of the matching line in Elements, only when one clearly matches; otherwise null.'),
  })
  .describe('The element to act on.');
export type TargetRef = z.infer<typeof TargetRef>;

const v = <T extends string, S extends z.ZodRawShape>(type: T, description: string, shape: S) =>
  z.object({ type: z.literal(type), ...shape }).describe(description);

/**
 * Every action the planner may choose. Interactive ones name a target; the grounder turns it into
 * a point. The variant descriptions are the action catalog shown to the model.
 */
export const ACTION_VARIANTS = [
  v('tap', 'Tap a visible element. `repeat` (1-10) only when the goal asks for several taps.', {
    target: TargetRef,
    repeat: opt(inRange('repeat', 1, 10, { integer: true })),
  }),
  v('long_press', 'Long-press a visible element for up to 10 000 ms.', { target: TargetRef, durationMs: opt(inRange('durationMs', 0, 10_000, { exclusiveMin: true })) }),
  v('input_text', 'Type text, the only way to enter text (never tap keyboard keys). `target` is the field to focus first; null when the field is already focused. `clear` empties the field first. Copy ${secrets.*} placeholders verbatim.', {
    text: z.string(),
    target: orNull(TargetRef),
    clear: opt(z.boolean()),
  }),
  v('erase_text', 'Delete characters before the cursor of the focused field (all when `count` is omitted; at most 500).', {
    count: opt(inRange('count', 1, 500, { integer: true })),
  }),
  v('swipe', 'Scroll. `direction` is the finger movement: to see content below, swipe up. `target` is the scrollable container; null to swipe the whole screen.', {
    direction: z.enum(['up', 'down', 'left', 'right']),
    target: orNull(TargetRef),
  }),
  v('drag', 'Drag one element onto another place.', { target: TargetRef, to: TargetRef }),
  v('pinch', 'Pinch: `scale` above 1 zooms in, below 1 zooms out.', { scale: positive('scale'), target: orNull(TargetRef) }),
  v('back', 'Go back one screen (Android system back).', {}),
  v('home', 'Go to the device home screen.', {}),
  v('hide_keyboard', 'Close the on-screen keyboard.', {}),
  v('press_key', 'Press a hardware or keyboard key, e.g. "enter".', { key: nonEmpty('key') }),
  v('rotate', 'Rotate the device. Only when the goal asks for it.', { orientation: z.enum(['portrait', 'landscape']) }),
  v('deep_link', 'Open a URL or deep link. Copy ${secrets.*} placeholders verbatim.', { url: nonEmpty('url') }),
  v('launch_app', 'Start an app by id from scratch: a running one is stopped first and loses what it held. `clearState` only when the goal asks for a fresh start.', {
    appId: nonEmpty('appId'),
    clearState: opt(z.boolean()),
  }),
  v('kill_app', 'Force-stop an app.', { appId: nonEmpty('appId') }),
  v('set_location', 'Set the device GPS location.', { lat: inRange('lat', -90, 90), lon: inRange('lon', -180, 180) }),
  v('set_appearance', 'Switch light or dark mode.', { mode: z.enum(['light', 'dark']) }),
  v('set_locale', 'Change the device locale, e.g. "es-ES".', { locale: nonEmpty('locale') }),
  // An array, not a record: a record is an open object, which Anthropic native structured output
  // cannot represent (the model could only return `{}`).
  v('set_permissions', 'Grant, deny or unset (back to never asked, so the app prompts again) app permissions, e.g. [{"permission":"camera","state":"grant"}].', {
    appId: nonEmpty('appId'),
    permissions: z
      .array(z.object({ permission: nonEmpty('permission'), state: z.enum(['grant', 'deny', 'unset']) }))
      .refine((list) => list.length > 0, 'permissions must not be empty')
      // One entry per permission: two entries for the same name would leave the final state to driver order.
      .refine((list) => new Set(list.map((p) => p.permission.trim().toLowerCase())).size === list.length, 'permissions must not name the same permission twice'),
  }),
  v('set_network', 'Turn the device network off (`offline`) or back on (`online`). Only when the goal asks for it.', {
    mode: z.enum(['online', 'offline']),
  }),
  v('biometric', 'Answer a fingerprint / Face ID prompt on an emulator or simulator: `match` succeeds, `no_match` fails. Only when the goal asks for it.', {
    result: z.enum(['match', 'no_match']),
  }),
  v('wait', 'Wait for loading to finish, at most 30 s (not a device action).', { seconds: inRange('seconds', 0, 30, { exclusiveMin: true }) }),
] as const;

export const ActionIntent = z.union(ACTION_VARIANTS);
export type ActionIntent = z.infer<typeof ActionIntent>;
export type ActionIntentType = ActionIntent['type'];

/**
 * The actions a planner turn may add after its first one when batching (PlannerBatchDecision `then`):
 * actions on elements of the current screen, which every target names by its index (a number, not
 * nullable), and keys that finish a form. Kept small on purpose: the planner's reply schema must stay
 * within Anthropic's structured-output limits (union-typed and optional properties), and an action
 * that needs the screen it leads to (a swipe, a launch, a wait) has no place in the middle of a batch.
 */
const BatchedTarget = z
  .object({
    description: nonEmpty('target.description').describe('Grounding-ready description, as for any target.'),
    index: z.number().describe('The [index] of the element in the current Elements list (required here).'),
  })
  .describe('An element of the current screen.');
export const BatchedAction = z.union([
  v('tap', 'Tap an element of the current screen.', { target: BatchedTarget }),
  v('input_text', 'Focus a field of the current screen and type into it; `clear` empties it first.', { text: z.string(), target: BatchedTarget, clear: z.boolean() }),
  v('press_key', 'Press a key, e.g. "enter".', { key: nonEmpty('key') }),
  v('hide_keyboard', 'Close the on-screen keyboard.', {}),
  v('back', 'Go back one screen (Android system back).', {}),
]);
export type BatchedAction = z.infer<typeof BatchedAction>;
// Every batched action is an ActionIntent as it is: the loop performs it like any other.
export type _BatchedIsIntent = AssertNever<Exclude<BatchedAction, ActionIntent>>;

// Compile-time link to @apollo-run/devices: every DriverAction kind has an intent, and every intent
// except `wait` is a DriverAction kind. Adding a driver action without an intent fails the build.
type AssertNever<T extends never> = T;
/** Driver actions only a test author may use (the `device:` step); the planner has no intent for them. */
export const AUTHOR_ONLY_ACTIONS = ['send_push', 'inject_image'] as const;
export type AuthorOnlyAction = (typeof AUTHOR_ONLY_ACTIONS)[number];
export type _EveryDriverActionHasIntent = AssertNever<Exclude<DriverAction['type'], ActionIntentType | AuthorOnlyAction>>;
export type _EveryIntentIsADriverAction = AssertNever<Exclude<ActionIntentType, DriverAction['type'] | 'wait'>>;

/** Intents that need a grounded point before they can be performed. */
export function targetsOf(intent: ActionIntent): TargetRef[] {
  if (intent.type === 'drag') return [intent.target, intent.to];
  return 'target' in intent && intent.target ? [intent.target] : [];
}

/** The variants a planner is offered: all, less the actions its device cannot do. */
export const offeredVariants = (unsupported: readonly string[] = []): (typeof ACTION_VARIANTS)[number][] =>
  ACTION_VARIANTS.filter((variant) => !unsupported.includes(variant.shape.type.value));

/** Markdown action catalog for the planner prompt, generated from the schema. */
export function actionCatalog(unsupported?: readonly string[]): string {
  return offeredVariants(unsupported).map((variant) => {
    const fields = Object.entries(variant.shape)
      .filter(([k]) => k !== 'type')
      .map(([k, s]) => (s.safeParse(undefined).success ? `${k}?` : k));
    return `* \`${variant.shape.type.value}\`${fields.length ? ` (${fields.join(', ')})` : ''}: ${variant.description ?? ''}`;
  }).join('\n');
}
