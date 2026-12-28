/**
 * The selector syntax of the test DSL (`visible: "Home"`, `checked: "id:remember_me"`). It lives
 * here so a test is rejected at load for a selector that could never be matched; the matcher is in
 * `@apollo-run/assertions`, whose README documents the grammar.
 */
import type { Platform } from './schema.js';

/** Parsed form of a selector. Every field that is set must match. */
export interface Selector {
  /** Resource id (Android) or accessibility identifier (iOS). */
  id?: string;
  /** Exact text or label (trimmed, case-sensitive). */
  text?: string;
  /** Substring of text or label (case-insensitive). */
  contains?: string;
  /** Plain text: exact match first, then a case-insensitive exact match. */
  plain?: string;
  /** Node role, case-insensitive (`button`, `checkbox`, `text`...). */
  role?: string;
}

export class SelectorSyntaxError extends Error {
  override readonly name = 'SelectorSyntaxError';
}

const PREFIX = /^(id|text|contains|role):/;

/**
 * Parse a selector string. Strings without a known prefix are plain text, so
 * `"Total: 5"` is plain text; write `text:id:x` to match the literal text `id:x`.
 */
export function parseSelector(input: string): Selector {
  const s = input.normalize('NFC').trim();
  const m = PREFIX.exec(s);
  if (!m) {
    if (!s) throw new SelectorSyntaxError('empty selector');
    return { plain: s };
  }
  const kind = m[1] as 'id' | 'text' | 'contains' | 'role';
  const rest = s.slice(m[0].length).trim();
  if (kind === 'role') {
    // role:button  or  role:button "Sign in"
    const rm = /^([^\s"]+)(?:\s+"(.*)")?$/.exec(rest);
    if (!rm) throw new SelectorSyntaxError(`bad role selector ${JSON.stringify(input)}: use role:<role> or role:<role> "<text>"`);
    const text = rm[2]?.trim();
    if (rm[2] !== undefined && !text) throw new SelectorSyntaxError(`empty text in ${JSON.stringify(input)}`);
    return text ? { role: rm[1]!, plain: text } : { role: rm[1]! };
  }
  if (!rest) throw new SelectorSyntaxError(`empty value in ${JSON.stringify(input)}`);
  if (kind === 'id') {
    // parseHierarchy keeps only the short name of `com.app:id/login`, so match on that.
    const short = rest.includes(':id/') ? rest.slice(rest.lastIndexOf(':id/') + 4).trim() : rest;
    if (!short) throw new SelectorSyntaxError(`empty value in ${JSON.stringify(input)}`);
    return { id: short };
  }
  return { [kind]: rest };
}

/** Role names of one control: the drivers name it differently (a view class on Android, an element type on iOS). */
const SAME_CONTROL: readonly (readonly string[])[] = [
  ['checkbox', 'check_box'],
  ['radio', 'radio_button'],
  ['image', 'image_view'],
  ['slider', 'seek_bar'],
  ['progress', 'progress_bar'],
  // Android calls a field that can be edited `text_field`, and one that cannot `edit_text`.
  ['text_field', 'edit_text'],
  ['toggle', 'toggle_button'],
];

/**
 * A role that also finds a narrower one, and not the other way round. `text_view` is not every
 * `text`: on iOS it is a multi-line input or text area, and a label is only a `text`.
 */
const ALSO_FINDS: Readonly<Record<string, readonly string[]>> = { button: ['image_button'], text: ['text_view'] };

/** Whether a node of role `nodeRole` is what `role:<wanted>` asks for, on either platform. */
export function roleMatches(nodeRole: string, wanted: string): boolean {
  const has = nodeRole.toLowerCase();
  const want = wanted.toLowerCase();
  if (has === want) return true;
  return (ALSO_FINDS[want]?.includes(has) ?? false) || SAME_CONTROL.some((names) => names.includes(want) && names.includes(has));
}

const IOS_ROLES: readonly string[] = [
  // iOS element types (`@apollo-run/devices` parseHierarchy).
  'other', 'application', 'group', 'window', 'alert', 'dialog', 'button', 'radio', 'checkbox', 'popup_button', 'combobox',
  'keyboard', 'key', 'navigation_bar', 'tab_bar', 'toolbar', 'table', 'table_row', 'collection', 'slider', 'page_indicator',
  'progress', 'activity_indicator', 'segmented', 'picker', 'picker_wheel', 'switch', 'toggle', 'link', 'image', 'icon',
  'search_field', 'scroll_view', 'text', 'text_field', 'secure_text_field', 'date_picker', 'text_view', 'menu', 'menu_item',
  'map', 'web_view', 'cell',
];
const ANDROID_CLASSES: readonly string[] = [
  'view', 'view_group', 'edit_text', 'image_button', 'image_view', 'check_box', 'radio_button', 'radio_group', 'toggle_button',
  'spinner', 'seek_bar', 'progress_bar', 'rating_bar', 'recycler_view', 'list_view', 'grid_view', 'horizontal_scroll_view',
  'linear_layout', 'relative_layout', 'frame_layout', 'view_pager', 'tab_widget', 'number_picker', 'time_picker', 'compose_view',
];

/**
 * Role names the drivers give: every iOS element type, and Android's common view classes. Android
 * names a role after the node's class, so there are more; these are what a typo is measured against.
 */
export const KNOWN_ROLES: readonly string[] = [...IOS_ROLES, ...ANDROID_CLASSES];

/** Android view classes beyond the ones a typo is measured against, and the iOS names Android also gives. */
const MORE_ANDROID_ROLES: readonly string[] = [
  'button', 'switch', 'text_view', 'text_field', 'secure_text_field', 'scroll_view', 'web_view', 'toolbar', 'date_picker', 'dialog',
  'table_row', 'table_layout', 'checked_text_view', 'search_view', 'calendar_view', 'video_view', 'view_flipper',
  'drawer_layout', 'coordinator_layout',
];

const PLATFORM_ROLES: Readonly<Record<Platform, readonly string[]>> = {
  ios: IOS_ROLES,
  android: [...ANDROID_CLASSES, ...MORE_ANDROID_ROLES],
};

/** The platforms whose drivers give a role `role:<wanted>` finds; none for a custom or made-up name. */
export function rolePlatforms(wanted: string): Platform[] {
  return (['android', 'ios'] as const).filter((p) => PLATFORM_ROLES[p].some((role) => roleMatches(role, wanted)));
}

/** Whether one inserted, dropped, changed or swapped character turns `a` into `b`. */
function oneEditApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1 || a === b) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length > b.length) return a.slice(i + 1) === b.slice(i);
  if (b.length > a.length) return a.slice(i) === b.slice(i + 1);
  return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

/**
 * The known role a `role:` selector most likely meant: its name is unknown and one typo away from
 * one. Undefined for a known name, and for any other (a custom Android view is a role too).
 */
export function roleTypo(role: string): string | undefined {
  const want = role.toLowerCase();
  // A short name (`tab`, `chip`) is one edit from too much to guess.
  if (want.length < 4 || KNOWN_ROLES.includes(want)) return undefined;
  return KNOWN_ROLES.find((known) => known.length >= 4 && oneEditApart(want, known));
}
