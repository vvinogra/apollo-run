// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
// Modified by apollo-run: parses both drivers' flat payloads straight into the
// platform-neutral `UiNode[]` (children as indices, bounds as x/y/width/height)
// and validates field types instead of casting (finalrun Hierarchy._pick note).
//
// Copyright 2025 FinalRun authors. Licensed under the Apache License, Version 2.0.
import type { Platform, UiNode } from '../types.js';

type Json = Record<string, unknown>;

const IOS_ELEMENT_TYPES: Record<number, string> = {
  1: 'other', 2: 'application', 3: 'group', 4: 'window', 7: 'alert', 8: 'dialog', 9: 'button',
  10: 'radio', 12: 'checkbox', 14: 'popup_button', 15: 'combobox', 19: 'keyboard', 20: 'key',
  21: 'navigation_bar', 22: 'tab_bar', 24: 'toolbar', 26: 'table', 27: 'table_row', 32: 'collection',
  33: 'slider', 34: 'page_indicator', 35: 'progress', 36: 'activity_indicator', 37: 'segmented',
  38: 'picker', 39: 'picker_wheel', 40: 'switch', 41: 'toggle', 42: 'link', 43: 'image', 44: 'icon',
  45: 'search_field', 46: 'scroll_view', 48: 'text', 49: 'text_field', 50: 'secure_text_field',
  51: 'date_picker', 52: 'text_view', 53: 'menu', 54: 'menu_item', 57: 'map', 58: 'web_view', 75: 'cell',
};

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}
function bool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}
function first(json: Json, keys: string[], pick: (v: unknown) => string | undefined): string | undefined {
  for (const k of keys) { const v = pick(json[k]); if (v !== undefined) return v; }
  return undefined;
}
function firstBool(json: Json, keys: string[]): boolean | undefined {
  for (const k of keys) { const v = bool(json[k]); if (v !== undefined) return v; }
  return undefined;
}

function parseBounds(raw: unknown): UiNode['bounds'] {
  let l = 0, t = 0, r = 0, b = 0;
  if (Array.isArray(raw) && raw.length === 4) {
    [l, t, r, b] = raw.map(Number) as [number, number, number, number];
  } else if (raw && typeof raw === 'object') {
    const o = raw as Json;
    l = Number(o['left'] ?? 0); t = Number(o['top'] ?? 0); r = Number(o['right'] ?? 0); b = Number(o['bottom'] ?? 0);
  }
  const fix = (n: number): number => (Number.isFinite(n) ? Math.round(n) : 0);
  return { x: fix(l), y: fix(t), width: Math.max(0, fix(r) - fix(l)), height: Math.max(0, fix(b) - fix(t)) };
}

function androidRole(clazz: string | undefined, json: Json): string {
  if (bool(json['is_editable']) || bool(json['isEditable'])) return 'text_field';
  if (!clazz) return 'view';
  const short = clazz.split('.').at(-1) ?? clazz;
  return short.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
}

/** iOS element types whose value is an on/off state. */
const IOS_TOGGLE_ROLES = new Set(['switch', 'toggle', 'checkbox', 'radio']);

function iosToggleValue(v: unknown): boolean | undefined {
  if (v === '1' || v === 1 || v === true) return true;
  if (v === '0' || v === 0 || v === false) return false;
  return undefined;
}

function iosRole(json: Json): string {
  const t = json['elementType'];
  return typeof t === 'number' ? (IOS_ELEMENT_TYPES[t] ?? `element_${t}`) : 'other';
}

/**
 * Parse the driver's hierarchy JSON (a flat array with uuid/parent_uuid/children
 * on both platforms, or a nested tree from older drivers) into `UiNode[]`.
 * Throws on malformed JSON: an unreadable hierarchy is a driver failure, not
 * an empty screen.
 */
export function parseHierarchy(payload: string, platform: Platform): UiNode[] {
  const parsed: unknown = JSON.parse(payload);
  const flat: Json[] = [];
  if (Array.isArray(parsed)) {
    for (const item of parsed) if (item && typeof item === 'object') flat.push(item as Json);
  } else if (parsed && typeof parsed === 'object') {
    flattenTree(parsed as Json, undefined, flat);
  } else {
    throw new Error('hierarchy payload is neither an array nor an object');
  }

  const indexByUuid = new Map<string, number>();
  flat.forEach((n, i) => { const u = str(n['uuid']); if (u) indexByUuid.set(u, i); });

  const nodes = flat.map((json, index) => {
    const clazz = first(json, ['class', 'clazz', 'className'], str);
    let id = first(json, ['id', 'identifier', 'resource_id'], str);
    if (id?.includes(':id/')) id = id.split(':id/').at(-1);
    const role = platform === 'ios' ? iosRole(json) : androidRole(clazz, json);
    const hint = first(json, ['hint_text', 'hintText', 'placeholderValue', 'hint'], str);
    // iOS reports a switch's state as its value ("1"/"0"), not as text.
    const iosToggle = platform === 'ios' && IOS_TOGGLE_ROLES.has(role);
    let text = platform === 'ios'
      ? (iosToggle ? first(json, ['title', 'text'], str) : first(json, ['value', 'title', 'text'], str))
      : first(json, ['text'], str);
    // An empty iOS field reports its placeholder as its value: that is a hint, not typed text.
    // (Typed text equal to the placeholder looks the same through XCUITest and is dropped too.)
    if (platform === 'ios' && text !== undefined && text === hint && str(json['value']) === hint) text = undefined;
    const label = first(json, ['content_desc', 'contentDesc', 'label', 'accessibilityText'], str);
    const childRefs = Array.isArray(json['children']) ? (json['children'] as unknown[]) : [];
    const children = childRefs
      .map((c) => (typeof c === 'number' ? c : typeof c === 'string' ? indexByUuid.get(c) : undefined))
      .filter((c): c is number => typeof c === 'number' && c >= 0 && c < flat.length);
    const node: UiNode = {
      index,
      role,
      bounds: parseBounds(json['bounds']),
      enabled: firstBool(json, ['is_enabled', 'isEnabled', 'enabled']) ?? true,
      children,
    };
    if (id) node.id = id;
    if (text) node.text = text;
    if (label) node.label = label;
    // Android sends is_checked only for checkable nodes; a driver that sends is_checkable: false
    // with a checked state is ignored, so a plain view is never listed as "unchecked".
    const checkable = firstBool(json, ['is_checkable', 'isCheckable']);
    const checked = checkable === false ? undefined
      : firstBool(json, ['is_checked', 'isChecked']) ?? (iosToggle ? iosToggleValue(json['value']) : undefined);
    if (checked !== undefined) node.checked = checked;
    const focused = firstBool(json, ['is_focused', 'isFocused']);
    if (focused !== undefined) node.focused = focused;
    if (firstBool(json, ['is_scrollable', 'isScrollable'])) node.scrollable = true;
    if (firstBool(json, ['is_editable', 'isEditable']) || node.role === 'text_field' || node.role === 'secure_text_field') node.editable = true;
    if (firstBool(json, ['is_selected', 'isSelected'])) node.selected = true;
    if (firstBool(json, ['is_clickable', 'isClickable']) || firstBool(json, ['is_long_clickable', 'isLongClickable'])) node.clickable = true;
    const visibleToUser = firstBool(json, ['is_visible_to_user', 'isVisibleToUser']);
    if (visibleToUser !== undefined) node.visibleToUser = visibleToUser;
    if (hint) node.hint = hint;
    if (platform === 'android') {
      const pkg = first(json, ['package', 'packageName'], str);
      if (pkg) node.package = pkg;
    }
    return node;
  });
  liftWrapperIds(nodes, platform);
  silenceEchoes(nodes);
  return nodes;
}

function sameBounds(a: UiNode['bounds'], b: UiNode['bounds']): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/**
 * Roles a wrapper may have: Flutter's semantics nodes are `android.view.View` on Android and
 * `other` on iOS. Images, buttons and layouts keep their ids. Jetpack Compose nodes are
 * `android.view.View` too, so a bare `Modifier.testTag` box whose only content has exactly its
 * bounds also hands its id to that content: taps on `id:` land on the same spot either way.
 */
const WRAPPER_ROLES: Record<Platform, string> = { android: 'view', ios: 'other' };

/** A node that carries nothing but its id: no text, label, hint, state or interaction flag. */
function bareWrapper(n: UiNode, platform: Platform): boolean {
  return n.role === WRAPPER_ROLES[platform] && !n.text && !n.label && !n.hint && n.checked === undefined
    && !n.editable && !n.clickable && !n.scrollable && !n.selected && !n.focused;
}

function parentsOf(nodes: readonly UiNode[]): Map<number, number> {
  const parent = new Map<number, number>();
  for (const n of nodes) for (const c of n.children) if (!parent.has(c) && c !== n.index) parent.set(c, n.index);
  return parent;
}

/**
 * Move an id from a bare wrapper to the named control it wraps. Flutter puts
 * `Semantics(identifier: 'remember', child: CheckboxListTile(...))` on a node of its own: an
 * unnamed view with the id, and right after it, with the same bounds, the checkbox with its label
 * and state but no id: its child on Android, its next sibling on iOS. Without the move,
 * `id:remember` finds the wrapper, which is never checked and has no text. Only the run of nodes
 * that directly follow the wrapper in document order with exactly its bounds and visibility is
 * looked at, stopping at one with an id of its own, and only inside the wrapper (Android) or its
 * parent (iOS), so an id never moves to another branch of the screen.
 */
function liftWrapperIds(nodes: UiNode[], platform: Platform): void {
  const parent = parentsOf(nodes);
  const within = (i: number, root: number): boolean => {
    const seen = new Set<number>();
    for (let p = parent.get(i); p !== undefined && !seen.has(p); p = parent.get(p)) {
      if (p === root) return true;
      seen.add(p);
    }
    return false;
  };
  for (const w of nodes) {
    if (!w.id || !bareWrapper(w, platform) || !(w.bounds.width > 0 && w.bounds.height > 0)) continue;
    const scope = platform === 'ios' ? parent.get(w.index) : w.index;
    if (scope === undefined) continue;
    for (let i = w.index + 1; i < nodes.length; i++) {
      const c = nodes[i]!;
      if (!sameBounds(c.bounds, w.bounds) || c.visibleToUser !== w.visibleToUser || !within(c.index, scope)) break;
      if (c.id) break;
      if (c.text || c.label || c.hint || c.checked !== undefined || c.editable) {
        c.id = w.id;
        delete w.id;
        break;
      }
    }
  }
}

/**
 * Empty the text, label and hint of a node that only repeats its parent: the same role, text,
 * label, hint, bounds and state, and no id of its own. React Native's new architecture on iOS
 * reports every `<Text>` as a text element with a text child exactly like it, so each line of
 * text would be listed twice and match every selector twice. With its names gone the echo is an
 * unnamed node marked `echo`: selectors, the element list, the validator and the replay cache see
 * the text once, on the parent.
 */
function silenceEchoes(nodes: UiNode[]): void {
  const byIndex = new Map(nodes.map((n) => [n.index, n]));
  const echoes: UiNode[] = [];
  for (const p of nodes) {
    for (const ci of p.children) {
      const c = byIndex.get(ci);
      if (!c || c === p || !(c.text || c.label)) continue;
      if (c.id !== undefined && c.id !== p.id) continue;
      if (c.role !== p.role || c.text !== p.text || c.label !== p.label || c.hint !== p.hint) continue;
      if (!sameBounds(c.bounds, p.bounds) || c.enabled !== p.enabled || c.visibleToUser !== p.visibleToUser) continue;
      if (c.checked !== p.checked || !!c.editable !== !!p.editable || !!c.selected !== !!p.selected
        || !!c.focused !== !!p.focused || !!c.clickable !== !!p.clickable || !!c.scrollable !== !!p.scrollable) continue;
      echoes.push(c);
    }
  }
  // Emptied after the scan, so a chain of three repeats empties both children against their names.
  for (const c of echoes) { delete c.text; delete c.label; delete c.hint; delete c.id; c.echo = true; }
}

function flattenTree(node: Json, parentUuid: string | undefined, out: Json[]): string {
  const uuid = `n${out.length}`;
  const copy: Json = { ...node, uuid, parent_uuid: parentUuid, children: [] as string[] };
  out.push(copy);
  const kids = Array.isArray(node['children']) ? (node['children'] as unknown[]) : [];
  for (const kid of kids) {
    if (kid && typeof kid === 'object') (copy['children'] as string[]).push(flattenTree(kid as Json, uuid, out));
  }
  return uuid;
}
