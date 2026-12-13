// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by appolo-run.
// Source: packages/common/src/models/Hierarchy.ts (toPromptElementsForPlanner / toPromptElementsForGrounder).
// Changes: compact one-line text instead of JSON, keeps each node's own index, size limits, secret scrubbing,
// hidden and off-screen nodes dropped, screen-edge bars kept when the list is capped.
import type { MessagePart } from '@appolo/providers';
import type { Observation, Platform, Point, UiNode } from '@appolo/devices';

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
}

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

function area(n: UiNode): number {
  return Math.max(0, n.bounds.width) * Math.max(0, n.bounds.height);
}

function named(n: UiNode): boolean {
  return Boolean(n.text || n.label || n.hint);
}

function interactive(n: UiNode): boolean {
  return INTERACTIVE_ROLE.test(n.role) || Boolean(n.editable || n.scrollable) || n.checked !== undefined;
}

/**
 * Hidden (`visibleToUser: false`) and zero-size nodes are never listed.
 * Planner: named elements that look interactive (finalrun kept only accessible images and buttons;
 * we also keep fields, toggles and scroll containers). Grounder: every visible element with
 * something to match on, so the index answer is reliable.
 * Known gap: `UiNode` has no `clickable` flag, so interactivity is guessed from the role and the
 * editable/scrollable/checked flags. A clickable Compose `view` or iOS `static_text` is therefore
 * listed to the grounder but not the planner, which still sees it in the screenshot.
 */
export function keepNode(n: UiNode, mode: ObservationMode): boolean {
  if (area(n) === 0 || n.visibleToUser === false) return false;
  if (mode === 'planner') return named(n) && interactive(n);
  return named(n) || Boolean(n.id) || interactive(n);
}

/** Android roles come fully qualified (`android.widget.Button`); keep the last segment. */
export function shortRole(role: string): string {
  return role.split('.').pop() || role;
}

/** Media type of a PNG or JPEG screenshot; PNG when unknown. */
export function screenshotMediaType(bytes: Uint8Array): string {
  return bytes[0] === 0xff && bytes[1] === 0xd8 ? 'image/jpeg' : 'image/png';
}

function field(value: string, scrub: Scrub, max: number): string {
  // Scrub the whole value first: truncating first could leave half a secret that no longer matches.
  const clean = scrub(value).replace(/\s+/g, ' ').trim();
  const cut = clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  return JSON.stringify(cut);
}

/** One compact, index-addressable line: `[12] Button "Sign in" id="login" @(40,900,1000,120) disabled`. */
export function formatNode(n: UiNode, mode: ObservationMode, scrub: Scrub, maxField = 80): string {
  const parts = [`[${n.index}]`, shortRole(n.role)];
  if (n.text) parts.push(field(n.text, scrub, maxField));
  if (n.label && n.label !== n.text) parts.push(`label=${field(n.label, scrub, maxField)}`);
  if (n.id && mode === 'grounder') parts.push(`id=${field(n.id, scrub, maxField)}`);
  if (n.hint) parts.push(`hint=${field(n.hint, scrub, maxField)}`);
  const b = n.bounds;
  parts.push(`@(${Math.round(b.x)},${Math.round(b.y)},${Math.round(b.width)},${Math.round(b.height)})`);
  if (!n.enabled) parts.push('disabled');
  if (n.editable) parts.push('editable');
  if (n.scrollable) parts.push('scrollable');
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
 * The centre of the part of `n`'s bounds that lies on the screen, in whole pixels kept within the
 * last pixel row and column: where the live agent taps a node (the grounder's `toGrounding`, and
 * replay). Undefined when no part of the bounds lies on the screen.
 */
export function visibleCentre(n: Pick<UiNode, 'bounds'>, screen: { width: number; height: number }): Point | undefined {
  const b = n.bounds;
  const left = Math.max(0, b.x);
  const top = Math.max(0, b.y);
  const right = Math.min(screen.width, b.x + b.width);
  const bottom = Math.min(screen.height, b.y + b.height);
  if (!(right > left && bottom > top)) return undefined;
  return {
    x: Math.min(screen.width - 1, Math.round((left + right) / 2)),
    y: Math.min(screen.height - 1, Math.round((top + bottom) / 2)),
  };
}

/**
 * Whether the live agent could act on `n`: shown to the user (`visibleToUser` not false), of
 * non-zero size, and overlapping the screen when its size is known. The filter behind the planner's
 * and grounder's element lists (with `keepNode`) and the pro validator's candidates; replay's
 * selector re-find uses it too, so it never acts on a node the live loop could not have chosen.
 */
export function actionable(n: UiNode, screen: { width: number; height: number } | undefined): boolean {
  return n.visibleToUser !== false && n.bounds.width > 0 && n.bounds.height > 0 && (!screen || onScreen(n, screen));
}

/** Share of the screen height at the top and bottom where toolbars and tab bars live. */
const EDGE_BAND = 0.12;

/**
 * Listing priority when the limits cut the list: 0 for interactive elements lying wholly in the top
 * or bottom band of the screen (toolbars, bottom navigation, tab bars), 1 for everything else. A long
 * list in the middle then cannot push the tab bar out. Ties keep reading (hierarchy) order.
 */
export function listPriority(n: UiNode, screen: { width: number; height: number } | undefined): number {
  if (!screen || !interactive(n)) return 1;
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
  const maxField = opts.limits?.maxFieldChars ?? 80;
  const size = screenSize(obs);
  // Hidden (visibleToUser false) and zero-size nodes go in keepNode; off-screen ones here, when the size is known.
  const kept = obs.hierarchy.filter((n) => keepNode(n, opts.mode) && (!size || onScreen(n, size)));
  // Pick what fits by priority (stable sort keeps reading order within a priority), then list in reading order.
  // Pinned nodes come first and are listed even past the limits.
  const pin = new Set(opts.pin ?? []);
  const order = kept
    .map((n, i) => ({ n, i, p: pin.has(n.index) ? -1 : listPriority(n, size) }))
    .sort((a, b) => a.p - b.p || a.i - b.i);
  const picked: { n: UiNode; i: number; line: string }[] = [];
  let chars = 0;
  for (const { n, i, p } of order) {
    const pinned = p < 0;
    if (!pinned && picked.length >= maxElements) break;
    // Only free-text values are scrubbed (inside formatNode); the structural text (indices, bounds,
    // flags) never is, so a short numeric secret cannot corrupt an index or a coordinate.
    const line = formatNode(n, opts.mode, scrub, maxField);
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
