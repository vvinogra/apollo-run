/**
 * Selector engine: turns a selector string from the test DSL (`visible: "Home"`,
 * `checked: "id:remember_me"`) into the visible nodes of a `UiNode[]` hierarchy
 * that match it. Pure and synchronous; no model is involved. The grammar is in
 * this package's README.
 */
import type { UiNode } from '@apollo-run/devices';
import { SelectorSyntaxError, parseSelector, roleMatches, type Selector } from '@apollo-run/spec';

export { SelectorSyntaxError, parseSelector };
export type { Selector };

export interface ScreenSize { width: number; height: number }

/**
 * On screen: not reported invisible by the driver (`visibleToUser: false`),
 * non-empty bounds and, when the screen size is known (both sides > 0), bounds
 * that overlap the screen. Enabled state does not matter.
 */
export function isOnScreen(node: UiNode, screen?: ScreenSize): boolean {
  if (node.visibleToUser === false) return false;
  const { x, y, width, height } = node.bounds;
  if (!(width > 0 && height > 0)) return false;
  if (!screen || !(screen.width > 0 && screen.height > 0)) return true;
  return x < screen.width && y < screen.height && x + width > 0 && y + height > 0;
}

/**
 * Whether `node` can be used: it and every node above it report enabled. Jetpack Compose puts a
 * disabled button's text in a child that itself reports enabled.
 */
export function isEnabled(hierarchy: readonly UiNode[], node: UiNode): boolean {
  const parent = new Map<number, UiNode>();
  for (const n of hierarchy) for (const c of n.children) if (c !== n.index) parent.set(c, n);
  const seen = new Set<UiNode>();
  for (let n: UiNode | undefined = node; n && !seen.has(n); n = parent.get(n.index)) {
    if (!n.enabled) return false;
    seen.add(n);
  }
  return true;
}

/** Trimmed and NFC-normalized, so composed and decomposed accents compare equal. */
export const norm = (v: string | undefined): string | undefined => v?.normalize('NFC').trim();

function idMatches(nodeId: string | undefined, want: string): boolean {
  if (!nodeId) return false;
  want = want.includes(':id/') ? want.slice(want.lastIndexOf(':id/') + 4) : want;
  // Android resource ids are `com.app:id/login`; `id:login` matches the short name too.
  return nodeId === want || nodeId.endsWith(`:id/${want}`);
}

/**
 * What a node is called: its text and label, and for an empty field its hint (the placeholder it
 * shows). Drivers report an empty field's hint separately from its text, so `"Email"` still finds
 * the empty Email field, as it does on screen.
 */
function textValues(node: UiNode): string[] {
  const hint = node.text ? undefined : norm(node.hint);
  return [norm(node.text), norm(node.label), hint].filter((v): v is string => !!v);
}

function matchesExceptPlain(node: UiNode, sel: Selector): boolean {
  if (sel.id !== undefined && !idMatches(node.id, sel.id)) return false;
  // An Android password field keeps the role `text_field`, and is what iOS calls a secure one.
  if (sel.role !== undefined && !roleMatches(node.role, sel.role) && !(node.password && sel.role.toLowerCase() === 'secure_text_field')) return false;
  if (sel.text !== undefined && !textValues(node).includes(norm(sel.text)!)) return false;
  if (sel.contains !== undefined) {
    const want = norm(sel.contains)!.toLowerCase();
    if (!textValues(node).some((v) => v.toLowerCase().includes(want))) return false;
  }
  return true;
}

/**
 * Visible nodes matching `selector`, in hierarchy order. More than one match is
 * not an error; callers decide what ambiguity means.
 */
export function findNodes(hierarchy: readonly UiNode[], selector: Selector | string, screen?: ScreenSize): UiNode[] {
  const sel = typeof selector === 'string' ? parseSelector(selector) : selector;
  const candidates = hierarchy.filter((n) => isOnScreen(n, screen) && matchesExceptPlain(n, sel));
  if (sel.plain === undefined) return candidates;
  const want = norm(sel.plain)!;
  const exact = candidates.filter((n) => textValues(n).includes(want));
  if (exact.length) return exact;
  const lower = want.toLowerCase();
  return candidates.filter((n) => textValues(n).some((v) => v.toLowerCase() === lower));
}
