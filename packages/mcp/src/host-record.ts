/**
 * What a host session did, kept as a test (`save_as_test`). Every act whose device actions all ran
 * is recorded with its targets described from the screen it was grounded on (text, label, hint or
 * id, and a kind of element), masked by the session's scrub. `testYaml` turns the records into a
 * YAML test of natural-language steps (what a run's planner reads), `device:` steps for network
 * and biometrics (deterministic, no model), and the `assert:` checks the agent gives.
 */
import type { ActionIntent } from '@apollo-run/agent';
import type { Point, UiNode } from '@apollo-run/devices';
import { misspelledReferences, unescapeLiterals, type Assertion } from '@apollo-run/spec';
import { REDACTED } from '@apollo-run/security';
import { stringify } from 'yaml';

/** Records a session keeps; older ones are dropped. */
export const MAX_RECORDED_ACTS = 500;
/** The longest element text a step quotes. */
const MAX_QUOTED = 80;

export interface RecordedTarget {
  /** The element's text, label or hint (masked), if any. */
  text?: string;
  /** The element's id (masked), if any. */
  id?: string;
  /** A kind of element for the step's wording (button, field, ...). */
  kind: string;
  /** The point, when the target was a point on no named element. */
  point?: Point;
  /** Masking changed the text or id: the step holds `***`. */
  masked: boolean;
}

export interface RecordedAct {
  /** 1-based, in the order performed; save_as_test's `steps` pick by it. */
  n: number;
  /** The action with its free-text fields (text, url, key, locale, app ids, permission names) masked and cut (recordIntent). */
  intent: ActionIntent;
  targets: RecordedTarget[];
  /** The intent fields masking changed. */
  maskedFields: string[];
  /** The session's apps: launch_app or kill_app of another app names it. */
  sessionApps: readonly string[];
}

/** The longest free-text field a record keeps. */
export const MAX_RECORDED_FIELD = 2000;

/**
 * `intent` with every free-text field through `scrub` and cut at MAX_RECORDED_FIELD, and the
 * fields masking changed: a record keeps nothing the session masked.
 */
export function recordIntent(intent: ActionIntent, scrub: (text: string) => string, packages: ReadonlySet<string> = new Set()): { intent: ActionIntent; maskedFields: string[] } {
  const maskedFields: string[] = [];
  const clean = (field: string, value: string): string => {
    const masked = scrub(value);
    if (masked !== value) maskedFields.push(field);
    return masked.length > MAX_RECORDED_FIELD ? masked.slice(0, MAX_RECORDED_FIELD) : masked;
  };
  const out: Record<string, unknown> = { ...intent };
  for (const field of ['text', 'url', 'key', 'locale', 'appId'] as const) {
    const value = out[field];
    // A package the session knows (its apps, ones it saw) is kept: a short secret must not hide it.
    if (field === 'appId' && typeof value === 'string' && packages.has(value)) continue;
    if (typeof value === 'string') out[field] = clean(field, value);
  }
  if (intent.type === 'set_permissions') out.permissions = intent.permissions.map((p) => ({ ...p, permission: clean('permission', p.permission) }));
  // The planner's target descriptions are `element [n]` / `point (x, y)`: nothing of the screen.
  return { intent: out as ActionIntent, maskedFields };
}

/** A placeholder (`${variables.x}`, `${params.x}`, ...; REFERENCE_PATTERN, loosely): compiling or running the test would replace it. */
const PLACEHOLDER = /\$\{\s*(variables|secrets|params|memory)\b/i;

const KINDS: [RegExp, string][] = [
  [/table|list|recycler|collection|scroll/i, 'list'],
  [/button/i, 'button'],
  [/edit|text_?field|search|secure/i, 'field'],
  [/switch|toggle/i, 'switch'],
  [/check/i, 'checkbox'],
  [/radio/i, 'radio button'],
  [/\btab\b|tabbar|tab_?widget|tabitem|TabView/i, 'tab'],
  [/link/i, 'link'],
  [/image|icon/i, 'image'],
  [/cell|row|item/i, 'item'],
];

const kindOf = (role: string): string => KINDS.find(([re]) => re.test(role))?.[1] ?? 'element';

const cut = (text: string): string => (text.length > MAX_QUOTED ? `${text.slice(0, MAX_QUOTED - 1)}…` : text);

/** Describe a target: `node` is the element it was grounded on, or the element at `point`. */
export function describeTarget(node: UiNode | undefined, point: Point | undefined, scrub: (text: string) => string): RecordedTarget {
  const kind = node ? (node.editable ? 'field' : kindOf(node.role)) : 'element';
  // A field is named by its label or hint, not by what it holds now.
  const raw = (kind === 'field' ? node?.label || node?.hint : node?.text || node?.label || node?.hint) || '';
  // Masked before it is normalized: a secret with a newline or double space still matches.
  const scrubbed = raw ? scrub(raw) : '';
  const text = scrubbed.replace(/\s+/g, ' ').trim() || undefined;
  const id = node?.id ? scrub(node.id) : undefined;
  const masked = (raw !== '' && scrubbed !== raw) || (id !== undefined && id !== node?.id);
  return {
    ...(text ? { text: cut(text) } : {}),
    ...(id ? { id: cut(id) } : {}),
    kind,
    ...(!text && !id && point ? { point: { x: Math.round(point.x), y: Math.round(point.y) } } : {}),
    masked,
  };
}

const q = (text: string): string => JSON.stringify(text);

/** `the "Sign in" button`, `the field with id "email"`, `the point (120, 300)`. */
function phrase(t: RecordedTarget | undefined): string {
  if (!t) return 'the screen';
  if (t.text) return `the ${q(t.text)} ${t.kind}`;
  if (t.id) return `the ${t.kind} with id ${q(t.id)}`;
  if (t.point) return `the point (${t.point.x}, ${t.point.y})`;
  return `the ${t.kind}`;
}

export type SavedStep = string | { device: Record<string, string> };

/** One recorded act as a test step, with warnings about what may need editing. */
export function stepOf(rec: RecordedAct): { step: SavedStep | undefined; warnings: string[] } {
  const warnings: string[] = [];
  const i = rec.intent;
  const [target, to] = rec.targets;
  for (const field of new Set(rec.maskedFields)) {
    warnings.push(`step ${rec.n}: the ${field === 'text' ? 'typed text' : field} held a secret value and shows ${REDACTED}; use a \${secrets.<name>} placeholder`);
  }
  const otherApp = (appId: string): string => (rec.sessionApps.includes(appId) ? 'the app' : `the app ${q(appId)}`);
  for (const t of rec.targets) {
    if (t.masked) warnings.push(`step ${rec.n}: an element's text or id held a secret value and shows ${REDACTED}; describe it another way`);
    if (t.point) warnings.push(`step ${rec.n}: the target was a point on no named element; describe it in words so the test survives layout changes`);
  }
  const step = ((): SavedStep => {
    switch (i.type) {
      case 'tap':
        return `Tap ${phrase(target)}${i.repeat && i.repeat > 1 ? ` ${i.repeat} times` : ''}`;
      case 'long_press':
        return `Long-press ${phrase(target)}${i.durationMs ? ` for ${i.durationMs} ms` : ''}`;
      case 'input_text': {
        const what = q(i.text);
        const where = target ? ` in ${phrase(target)}` : '';
        return i.clear ? `Clear${target ? ` ${phrase(target)}` : ' the field'} and type ${what}` : `Type ${what}${where}`;
      }
      case 'erase_text':
        return i.count ? `Delete ${i.count} character${i.count === 1 ? '' : 's'} from the focused field` : 'Clear the focused field';
      case 'swipe':
        return `Swipe ${i.direction}${target ? ` on ${phrase(target)}` : ''}`;
      case 'drag':
        return `Drag ${phrase(target)} onto ${phrase(to)}`;
      case 'pinch':
        return `${i.scale > 1 ? 'Zoom in' : 'Zoom out'}${target ? ` on ${phrase(target)}` : ''}`;
      case 'back':
        return 'Go back';
      case 'home':
        return 'Go to the home screen';
      case 'hide_keyboard':
        return 'Hide the keyboard';
      case 'press_key':
        return `Press the ${i.key} key`;
      case 'rotate':
        return `Rotate the device to ${i.orientation}`;
      case 'deep_link':
        return `Open the link ${q(i.url)}`;
      case 'launch_app':
        return `Launch ${otherApp(i.appId)}${i.clearState ? ' with its data cleared' : ''}`;
      case 'kill_app':
        return `Stop ${otherApp(i.appId)}`;
      case 'set_location':
        return `Set the device location to ${i.lat}, ${i.lon}`;
      case 'set_appearance':
        return `Switch the device to ${i.mode} mode`;
      case 'set_locale':
        return `Change the device locale to ${i.locale}`;
      case 'set_permissions':
        return `Set ${i.appId && !rec.sessionApps.includes(i.appId) ? `${q(i.appId)}'s` : "the app's"} permissions: ${i.permissions.map((p) => `${p.permission} ${p.state === 'grant' ? 'granted' : p.state === 'deny' ? 'denied' : 'unset'}`).join(', ')}`;
      case 'set_network':
        return { device: { network: i.mode } };
      case 'biometric':
        return { device: { biometric: i.result } };
      case 'wait':
        return `Wait ${i.seconds} second${i.seconds === 1 ? '' : 's'}`;
    }
  })();
  // A `${variables.x}`-style reference cannot be written literally in a test: compiling would replace it (or fail). The step is left out.
  const texts = typeof step === 'string' ? [step] : Object.values(step.device);
  // Loading would also drop a backslash that stands before such text, since there it is an escape.
  if (texts.some((t) => PLACEHOLDER.test(t) || misspelledReferences(t).length > 0 || unescapeLiterals(t) !== t)) {
    warnings.push(`step ${rec.n} was left out: it holds a \${variables|secrets|params|memory.*} reference or text close to one, which a test would replace or refuse; add it by hand`);
    return { step: undefined, warnings };
  }
  return { step, warnings };
}

/**
 * The steps of `records`, in order, with their warnings. Stopping an app and launching it again right
 * after is one step, so that no step ends with the app closed (a run may fail it for that).
 */
export function stepsOf(records: readonly RecordedAct[]): { steps: SavedStep[]; warnings: string[] } {
  const steps: SavedStep[] = [];
  const warnings: string[] = [];
  for (let k = 0; k < records.length; k++) {
    const rec = records[k]!;
    const next = records[k + 1];
    if (rec.intent.type === 'kill_app' && next?.intent.type === 'launch_app' && next.intent.appId === rec.intent.appId) {
      const app = rec.sessionApps.includes(rec.intent.appId) ? 'the app' : `the app ${q(rec.intent.appId)}`;
      warnings.push(...stepOf(rec).warnings, ...stepOf(next).warnings);
      steps.push(`Stop ${app} and launch it again${next.intent.clearState ? ' with its data cleared' : ''}`);
      k++;
      continue;
    }
    const s = stepOf(rec);
    warnings.push(...s.warnings);
    if (s.step !== undefined) steps.push(s.step);
  }
  return { steps, warnings };
}

/** A one-line view of a record, for save_as_test's `recorded` list. */
export function recordLine(rec: RecordedAct): string {
  const { step } = stepOf(rec);
  if (step === undefined) return `${rec.n}. (left out: holds a \${...} reference)`;
  return `${rec.n}. ${typeof step === 'string' ? step : `device: ${JSON.stringify(step.device)}`}`;
}

export interface TestDraft {
  name: string;
  tags?: readonly string[];
  steps: readonly SavedStep[];
  /** assert: checks appended after the steps. */
  asserts?: readonly Assertion[];
}

/** The test as YAML: a header comment, name, tags, then steps and asserts. */
export function testYaml(draft: TestDraft): string {
  const steps: unknown[] = [...draft.steps];
  for (const a of draft.asserts ?? []) steps.push({ assert: a });
  const doc = { name: draft.name, ...(draft.tags?.length ? { tags: [...draft.tags] } : {}), steps };
  return `# Recorded from a host-agent session by save_as_test. Review the steps before relying on it.\n${stringify(doc, { lineWidth: 0 })}`;
}
