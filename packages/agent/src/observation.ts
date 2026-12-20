// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by apollo-run.
// Source: packages/common/src/models/Hierarchy.ts (toPromptElementsForPlanner / toPromptElementsForGrounder).
// Changes: compact one-line text instead of JSON, keeps each node's own index, size limits, secret scrubbing,
// hidden and off-screen nodes dropped, screen-edge bars kept when the list is capped.
import type { MessagePart } from '@apollo-run/providers';
import type { Observation, Platform, Point, UiNode } from '@apollo-run/devices';

/** Replaces secret values with their placeholders (e.g. SecretVault.scrub). Identity when absent. */
export type Scrub = (text: string) => string;

export type ObservationMode = 'planner' | 'grounder';

export interface ObservationLimits {
  /** Most elements listed. Default 80 for the planner, 200 for the grounder. */
  maxElements?: number;
  /** Most characters of element text. Default 12 000. */
  maxChars?: number;
  /** Longest single field value. Default 80. */
  maxFieldChars?: number;
  /**
   * Longest text of an editable field (a text box, or an editor holding a whole note or file), which
   * the agent may need to read or check in full: its line breaks are kept. Default for the planner
   * DEFAULT_PLANNER_EDITABLE_CHARS, for the grounder maxFieldChars. Never more than a third of
   * maxChars (counted before JSON escaping; at least maxFieldChars), so trimming the list for the
   * context budget trims it too; cut further when the line would not fit what is left of maxChars.
   */
  maxEditableChars?: number;
}

/** The planner's default maxEditableChars: a long note or file is read from the list, not by scrolling. */
export const DEFAULT_PLANNER_EDITABLE_CHARS = 4_000;

export interface FormattedObservation {
  /** Screen size line plus one line per listed element. */
  text: string;
  /** The screenshot as an image part. */
  image: MessagePart;
  /** Listed nodes by their index, so an index the model returns can be checked and resolved. */
  listed: Map<number, UiNode>;
  /** Elements that passed the filter but were cut by the limits. */
  omitted: number;
}

const INTERACTIVE_ROLE = /button|image|icon|edit|text_?field|search|switch|check|radio|toggle|tab|link|menu|cell|slider|spinner|picker|seek/i;

/** Roles that name a control, so `clickable` adds nothing (unlike `image` or a `TableRow`). */
const CONTROL_ROLE = /button|edit|switch|check|radio|toggle|slider|seek|spinner|link/i;

function area(n: UiNode): number {
  return Math.max(0, n.bounds.width) * Math.max(0, n.bounds.height);
}

function named(n: UiNode): boolean {
  return Boolean(n.text || n.label || n.hint);
}

/**
 * Whether a node looks like something the user can act on: the driver says it is clickable, or its
 * role, editable/scrollable flags or checked state say so. `insideClickable` marks a node within a
 * clickable ancestor, such as the label of a Compose button whose click handler sits on the
 * unnamed parent: tapping the label taps the button.
 */
function interactive(n: UiNode, insideClickable = false): boolean {
  return n.clickable === true || insideClickable || INTERACTIVE_ROLE.test(n.role)
    || Boolean(n.editable || n.scrollable) || n.checked !== undefined;
}

/** A clickable ancestor covering at least this share of the screen is a tap catcher, not a control. */
const MAX_CLICKABLE_AREA_SHARE = 0.5;

/**
 * Indices of nodes that stand in for an unnamed clickable ancestor: the label of a Compose button
 * or a list row whose click handler sits on the unnamed parent, so tapping the label taps it.
 * Only unnamed clickable ancestors count (a named one is listed itself), and not ones covering half
 * the screen or more (a fragment root made clickable so taps do not fall through). The walk stops
 * at nested clickable nodes and at the first named node on each branch. Cycle-safe.
 */
export function insideClickable(
  hierarchy: readonly UiNode[],
  screen?: { width: number; height: number },
): Set<number> {
  const byIndex = new Map(hierarchy.map((n) => [n.index, n]));
  const out = new Set<number>();
  const seen = new Set<number>();
  const screenArea = screen ? screen.width * screen.height : 0;
  const roots = hierarchy.filter((n) => n.clickable === true && !named(n) && !n.echo
    && !(screenArea > 0 && area(n) >= screenArea * MAX_CLICKABLE_AREA_SHARE));
  const stack = roots.flatMap((n) => n.children);
  while (stack.length > 0) {
    const i = stack.pop()!;
    const node = byIndex.get(i);
    if (seen.has(i) || !node) continue;
    seen.add(i);
    if (node.clickable === true) continue;
    if (named(node)) {
      out.add(i);
      continue;
    }
    stack.push(...node.children);
  }
  return out;
}

/**
 * Hidden (`visibleToUser: false`), zero-size and echo nodes are never listed.
 * Planner: named elements that look interactive (finalrun kept only accessible images and buttons;
 * we also keep fields, toggles, scroll containers, clickable elements and the labels inside them).
 * Grounder: every visible element with something to match on, so the index answer is reliable.
 * iOS reports no clickable flag, so there interactivity is still guessed from the role.
 */
export function keepNode(n: UiNode, mode: ObservationMode, ctx: { insideClickable?: boolean } = {}): boolean {
  if (area(n) === 0 || n.visibleToUser === false || n.echo) return false;
  if (mode === 'planner') return named(n) && interactive(n, ctx.insideClickable);
  return named(n) || Boolean(n.id) || interactive(n, ctx.insideClickable);
}

/** Android roles come fully qualified (`android.widget.Button`); keep the last segment. */
export function shortRole(role: string): string {
  return role.split('.').pop() || role;
}

/** Media type of a PNG or JPEG screenshot; PNG when unknown. */
export function screenshotMediaType(bytes: Uint8Array): string {
  return bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg' : 'image/png';
}

function field(value: string, scrub: Scrub, max: number, keepLines = false): string {
  // Scrub the whole value first: truncating first could leave half a secret that no longer matches.
  const scrubbed = scrub(value);
  // Line breaks kept (an editor's lines) come out as \n inside the JSON string, so they never start a line of the list.
  const clean = keepLines
    ? scrubbed.replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
    : scrubbed.replace(/\s+/g, ' ').trim();
  const cut = clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  return JSON.stringify(cut);
}

/**
 * One compact, index-addressable line: `[12] Button "Sign in" id="login" @(40,900,1000,120) disabled`.
 * An editable field's text may run to maxEditable characters, line breaks kept.
 */
export function formatNode(n: UiNode, mode: ObservationMode, scrub: Scrub, maxField = 80, maxEditable = maxField): string {
  const parts = [`[${n.index}]`, shortRole(n.role)];
  if (n.text) parts.push(n.editable ? field(n.text, scrub, maxEditable, true) : field(n.text, scrub, maxField));
  if (n.label && n.label !== n.text) parts.push(`label=${field(n.label, scrub, maxField)}`);
  if (n.id && mode === 'grounder') parts.push(`id=${field(n.id, scrub, maxField)}`);
  if (n.hint) parts.push(`hint=${field(n.hint, scrub, maxField)}`);
  const b = n.bounds;
  parts.push(`@(${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.width)},${Math.round(b.height)})`);
  if (!n.enabled) parts.push('disabled');
  if (n.editable) parts.push('editable');
  if (n.scrollable) parts.push('scrollable');
  // Controls are clickable by nature; say so only for other views (a clickable icon or text).
  if (n.clickable && !CONTROL_ROLE.test(shortRole(n.role)) && !n.editable) parts.push('clickable');
  if (n.checked !== undefined) parts.push(n.checked ? 'checked' : 'unchecked');
  if (n.selected) parts.push('selected');
  if (n.focused) parts.push('focused');
  return parts.join(' ');
}

/**
 * Logical screen size: the driver's, else the bounds of the largest root node at the origin (the
 * window), else of the largest node at the origin. Not the extent of all bounds: content scrolled
 * below the fold would inflate it.
 */
export function screenSize(obs: Observation): { width: number; height: number } | undefined {
  if (obs.screen && obs.screen.width > 0 && obs.screen.height > 0) return obs.screen;
  const children = new Set(obs.hierarchy.flatMap((n) => n.children));
  const atOrigin = obs.hierarchy.filter((n) => n.bounds.x === 0 && n.bounds.y === 0 && area(n) > 0 && n.visibleToUser !== false);
  const largest = (nodes: UiNode[]) => nodes.reduce<UiNode | undefined>((best, n) => (!best || area(n) > area(best) ? n : best), undefined);
  const root = largest(atOrigin.filter((n) => !children.has(n.index))) ?? largest(atOrigin);
  return root ? { width: root.bounds.width, height: root.bounds.height } : undefined;
}

/** Whether a node's bounds overlap the screen at all. */
export function onScreen(n: UiNode, screen: { width: number; height: number }): boolean {
  const b = n.bounds;
  return b.x < screen.width && b.y < screen.height && b.x + b.width > 0 && b.y + b.height > 0;
}

/**
 * Smallest part of a node, in screen units (Android pixels, iOS points), that the agent acts on: the
 * node's part on the screen must be at least this wide and this tall (`actionable`, `toGrounding`).
 * A fixed size, not a share of the node: what decides whether a tap lands is the strip under the
 * finger. A tall row mostly scrolled away but showing 150 px is a good target (a share would refuse
 * it), while a 1-3 px sliver (the last row at a scrolled list's edge, a divider) is not: one pixel of
 * scroll or rounding between the observation and the tap moves the touch onto its neighbour. The
 * `visibleCentre` of a span of 4 lies 2 units from either edge, so it survives a 1 unit drift; 4 is
 * still an order of magnitude below any real control (Android asks 48 dp for touch targets, iOS 44 pt).
 */
export const MIN_TARGET_SIZE = 4;

/** The part of `b` that lies on the screen as left, top, right, bottom; undefined when none does. */
function clip(b: UiNode['bounds'], screen: { width: number; height: number }) {
  const left = Math.max(0, b.x);
  const top = Math.max(0, b.y);
  const right = Math.min(screen.width, b.x + b.width);
  const bottom = Math.min(screen.height, b.y + b.height);
  return right > left && bottom > top ? { left, top, right, bottom } : undefined;
}

/**
 * Width and height of the part of `n`'s bounds on the screen (0x0 when none), or of the whole bounds
 * when the screen size is unknown. Compared with MIN_TARGET_SIZE.
 */
export function visibleSize(n: Pick<UiNode, 'bounds'>, screen: { width: number; height: number } | undefined): { width: number; height: number } {
  const b = n.bounds;
  if (!screen) return { width: Math.max(0, b.width), height: Math.max(0, b.height) };
  const v = clip(b, screen);
  return v ? { width: v.right - v.left, height: v.bottom - v.top } : { width: 0, height: 0 };
}

/**
 * The whole unit nearest the middle of the span [lo, hi), rounding down, kept inside the span: its
 * first whole unit is ceil(lo), its last ceil(hi) - 1 (lo and hi - 1 for whole-unit bounds).
 * Rounding half up instead puts the middle of a 1 px span [x, x + 1) on x + 1, outside it. Undefined
 * when the span holds no whole unit (a fractional sliver).
 */
function middle(lo: number, hi: number): number | undefined {
  const first = Math.ceil(lo);
  const last = Math.ceil(hi) - 1;
  if (!(first <= last)) return undefined;
  return Math.min(last, Math.max(first, Math.floor((lo + hi) / 2)));
}

/**
 * The centre of the part of `n`'s bounds that lies on the screen, in whole units, always inside that
 * part (so within the last pixel row and column): where the live agent taps a node (the grounder's
 * `toGrounding`, and replay). Undefined when no part of the bounds lies on the screen. Pure geometry:
 * whether the part is big enough to tap is `actionable`'s question (MIN_TARGET_SIZE).
 */
export function visibleCentre(n: Pick<UiNode, 'bounds'>, screen: { width: number; height: number }): Point | undefined {
  const v = clip(n.bounds, screen);
  if (!v) return undefined;
  const x = middle(v.left, v.right);
  const y = middle(v.top, v.bottom);
  return x === undefined || y === undefined ? undefined : { x, y };
}

/**
 * Whether the live agent could act on `n`: shown to the user (`visibleToUser` not false), with at
 * least MIN_TARGET_SIZE x MIN_TARGET_SIZE of it on the screen (of its bounds when the screen size is
 * unknown). The pro validator's candidates and replay's selector re-find use it, and `toGrounding`
 * refuses a node below the minimum the same way, so replay never acts on a node the live loop could
 * not have acted on. The planner's and grounder's element lists (`keepNode`, on screen) still list a
 * sliver: the model sees what is there, but a grounding on it is an error.
 */
export function actionable(n: UiNode, screen: { width: number; height: number } | undefined): boolean {
  if (n.visibleToUser === false) return false;
  const shown = visibleSize(n, screen);
  return shown.width >= MIN_TARGET_SIZE && shown.height >= MIN_TARGET_SIZE;
}

/** Share of the screen height at the top and bottom where toolbars and tab bars live. */
const EDGE_BAND = 0.12;

/**
 * Listing priority when the limits cut the list: 0 for interactive elements lying wholly in the top
 * or bottom band of the screen (toolbars, bottom navigation, tab bars), 1 for everything else. A long
 * list in the middle then cannot push the tab bar out. Ties keep reading (hierarchy) order.
 */
export function listPriority(n: UiNode, screen: { width: number; height: number } | undefined, nested = false): number {
  if (!screen || !interactive(n, nested)) return 1;
  const band = screen.height * EDGE_BAND;
  const top = n.bounds.y + n.bounds.height <= band;
  const bottom = n.bounds.y >= screen.height - band;
  return top || bottom ? 0 : 1;
}

/** Text and image parts describing one observation for the planner or the grounder. */
export function formatObservation(
  obs: Observation,
  opts: {
    mode: ObservationMode;
    scrub?: Scrub;
    limits?: ObservationLimits;
    platform?: Platform;
    /**
     * Indices always listed when their node passes the filter (keepNode, on screen), whatever the
     * limits: picked ahead of the edge-band priority. The grounder pins the planner's target index,
     * so trimming the list for the context budget cannot hide the element the planner meant.
     */
    pin?: readonly number[];
  },
): FormattedObservation {
  const scrub = opts.scrub ?? ((t: string) => t);
  const maxElements = opts.limits?.maxElements ?? (opts.mode === 'planner' ? 80 : 200);
  const maxChars = opts.limits?.maxChars ?? 12_000;
  const maxField = Math.max(1, opts.limits?.maxFieldChars ?? 80);
  const maxEditable = Math.min(
    opts.limits?.maxEditableChars ?? (opts.mode === 'planner' ? DEFAULT_PLANNER_EDITABLE_CHARS : maxField),
    Math.max(maxField, Math.floor(maxChars / 3)),
  );
  const size = screenSize(obs);
  // Hidden (visibleToUser false) and zero-size nodes go in keepNode; off-screen ones here, when the size is known.
  const nested = insideClickable(obs.hierarchy, size);
  const kept = obs.hierarchy.filter((n) => keepNode(n, opts.mode, { insideClickable: nested.has(n.index) }) && (!size || onScreen(n, size)));
  // Pick what fits by priority (stable sort keeps reading order within a priority), then list in reading order.
  // Pinned nodes come first and are listed even past the limits.
  const pin = new Set(opts.pin ?? []);
  const order = kept
    .map((n, i) => ({ n, i, p: pin.has(n.index) ? -1 : listPriority(n, size, nested.has(n.index)) }))
    .sort((a, b) => a.p - b.p || a.i - b.i);
  const picked: { n: UiNode; i: number; line: string }[] = [];
  let chars = 0;
  for (const { n, i, p } of order) {
    const pinned = p < 0;
    if (!pinned && picked.length >= maxElements) break;
    // Only free-text values are scrubbed (inside formatNode); the structural text (indices, bounds,
    // flags) never is, so a short numeric secret cannot corrupt an index or a coordinate.
    let line = formatNode(n, opts.mode, scrub, maxField, maxEditable);
    // A long editable text that does not fit what is left is cut shorter rather than dropping the
    // field and every element after it (halving keeps this deterministic, for groundTargets).
    for (let cap = maxEditable; n.editable && n.text && cap > maxField && chars + line.length + 1 > maxChars;) {
      const next = Math.max(maxField, Math.floor(cap / 2));
      if (next >= cap) break;
      cap = next;
      line = formatNode(n, opts.mode, scrub, maxField, cap);
    }
    if (!pinned && chars + line.length + 1 > maxChars) break;
    picked.push({ n, i, line });
    chars += line.length + 1;
  }
  picked.sort((a, b) => a.i - b.i);
  const listed = new Map<number, UiNode>(picked.map(({ n }) => [n.index, n]));
  const lines = picked.map(({ line }) => line);
  const omitted = kept.length - listed.size;
  if (omitted > 0) lines.push(`(${omitted} more elements not listed)`);
  if (lines.length === 0) lines.push('(no elements; rely on the screenshot)');
  const header = [
    opts.platform ? `Platform: ${opts.platform === 'ios' ? 'iOS' : 'Android'}` : undefined,
    `App in foreground: ${JSON.stringify(scrub(obs.foregroundApp))}`,
    size ? `Screen: ${size.width}x${size.height}` : undefined,
  ].filter(Boolean);
  const text = [...header, 'Elements:', ...lines].join('\n');
  return {
    text,
    image: { type: 'image', image: obs.screenshot, mediaType: screenshotMediaType(obs.screenshot) },
    listed,
    omitted,
  };
}
