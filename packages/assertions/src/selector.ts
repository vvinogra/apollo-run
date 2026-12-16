/**
 * Selector engine: turns a selector string from the test DSL (`visible: "Home"`,
 * `checked: "id:remember_me"`) into the visible nodes of a `UiNode[]` hierarchy
 * that match it. Pure and synchronous; no model is involved. The grammar is in
 * this package's README.
 */
import type { UiNode } from '@apollo-run/devices';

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

export interface ScreenSize { width: number; height: number }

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
  if (sel.role !== undefined && node.role.toLowerCase() !== sel.role.toLowerCase()) return false;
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
