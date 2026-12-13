import { z } from 'zod';
import type { DriverAction } from '@appolo/devices';

// Number fields avoid `.int()`, `.min()` and `.max()`: they emit `minimum`/`maximum`, which some
// providers' structured-output modes reject. Ranges are checked with `.refine`, which Zod
// validates (triggering the providers repair retry) but leaves out of the JSON schema.
const positive = (what: string) => z.number().refine((v) => Number.isFinite(v) && v > 0, `${what} must be a positive number`);
const nonEmpty = (what: string) => z.string().refine((v) => v.trim().length > 0, `${what} must not be empty`);

export const TargetRef = z
  .object({
    description: nonEmpty('target.description').describe(
      'Grounding-ready description: visible text, container and position, e.g. "the Search icon in the top-right corner of the toolbar".',
    ),
    index: z.number().optional().describe('The [index] of the matching line in Elements, only when one clearly matches.'),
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
  v('tap', 'Tap a visible element. `repeat` only when the goal asks for several taps.', { target: TargetRef, repeat: positive('repeat').optional() }),
  v('long_press', 'Long-press a visible element.', { target: TargetRef, durationMs: positive('durationMs').optional() }),
  v('input_text', 'Type text, the only way to enter text (never tap keyboard keys). `target` is the field to focus first; omit it when the field is already focused. `clear` empties the field first. Copy ${secrets.*} placeholders verbatim.', {
    text: z.string(),
    target: TargetRef.optional(),
    clear: z.boolean().optional(),
  }),
  v('erase_text', 'Delete characters before the cursor of the focused field (all when `count` is omitted).', { count: positive('count').optional() }),
  v('swipe', 'Scroll. `direction` is the finger movement: to see content below, swipe up. `target` is the scrollable container; omit it to swipe the whole screen.', {
    direction: z.enum(['up', 'down', 'left', 'right']),
    target: TargetRef.optional(),
  }),
  v('drag', 'Drag one element onto another place.', { target: TargetRef, to: TargetRef }),
  v('pinch', 'Pinch: `scale` above 1 zooms in, below 1 zooms out.', { scale: positive('scale'), target: TargetRef.optional() }),
  v('back', 'Go back one screen (Android system back).', {}),
  v('home', 'Go to the device home screen.', {}),
  v('hide_keyboard', 'Close the on-screen keyboard.', {}),
  v('press_key', 'Press a hardware or keyboard key, e.g. "enter".', { key: nonEmpty('key') }),
  v('rotate', 'Rotate the device. Only when the goal asks for it.', { orientation: z.enum(['portrait', 'landscape']) }),
  v('deep_link', 'Open a URL or deep link. Copy ${secrets.*} placeholders verbatim.', { url: nonEmpty('url') }),
  v('launch_app', 'Launch or restart an app by id. `clearState` only when the goal asks for a fresh start.', {
    appId: nonEmpty('appId'),
    clearState: z.boolean().optional(),
  }),
  v('kill_app', 'Force-stop an app.', { appId: nonEmpty('appId') }),
  v('set_location', 'Set the device GPS location.', { lat: z.number(), lon: z.number() }),
  v('set_appearance', 'Switch light or dark mode.', { mode: z.enum(['light', 'dark']) }),
  v('set_locale', 'Change the device locale, e.g. "es-ES".', { locale: nonEmpty('locale') }),
  v('set_permissions', 'Grant or deny app permissions, e.g. {"camera":"grant"}.', {
    appId: nonEmpty('appId'),
    permissions: z.record(z.string(), z.enum(['grant', 'deny'])),
  }),
  v('wait', 'Wait for loading to finish (not a device action).', { seconds: positive('seconds') }),
] as const;

export const ActionIntent = z.union(ACTION_VARIANTS);
export type ActionIntent = z.infer<typeof ActionIntent>;
export type ActionIntentType = ActionIntent['type'];

// Compile-time link to @appolo/devices: every DriverAction kind has an intent, and every intent
// except `wait` is a DriverAction kind. Adding a driver action without an intent fails the build.
type AssertNever<T extends never> = T;
export type _EveryDriverActionHasIntent = AssertNever<Exclude<DriverAction['type'], ActionIntentType>>;
export type _EveryIntentIsADriverAction = AssertNever<Exclude<ActionIntentType, DriverAction['type'] | 'wait'>>;

/** Intents that need a grounded point before they can be performed. */
export function targetsOf(intent: ActionIntent): TargetRef[] {
  if (intent.type === 'drag') return [intent.target, intent.to];
  return 'target' in intent && intent.target ? [intent.target] : [];
}

/** Markdown action catalog for the planner prompt, generated from the schema. */
export function actionCatalog(): string {
  return ACTION_VARIANTS.map((variant) => {
    const fields = Object.entries(variant.shape)
      .filter(([k]) => k !== 'type')
      .map(([k, s]) => (s.safeParse(undefined).success ? `${k}?` : k));
    return `* \`${variant.shape.type.value}\`${fields.length ? ` (${fields.join(', ')})` : ''}: ${variant.description ?? ''}`;
  }).join('\n');
}
