// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by appolo-run.
// Source: packages/common/src/models/Hierarchy.ts (toPromptElementsForPlanner / toPromptElementsForGrounder).
// Changes: compact one-line text instead of JSON, keeps each node's own index, size limits, secret scrubbing.
import type { MessagePart } from '@appolo/providers';
import type { Observation, Platform, UiNode } from '@appolo/devices';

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
 * Planner: named elements that look interactive (finalrun kept only accessible images and buttons;
 * we also keep fields, toggles and scroll containers). Grounder: every visible element with
 * something to match on, so the index answer is reliable.
 */
export function keepNode(n: UiNode, mode: ObservationMode): boolean {
  if (area(n) === 0) return false;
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

/** Logical screen size: the driver's, else the extent of the hierarchy bounds. */
export function screenSize(obs: Observation): { width: number; height: number } | undefined {
  if (obs.screen && obs.screen.width > 0 && obs.screen.height > 0) return obs.screen;
  let width = 0;
  let height = 0;
  for (const n of obs.hierarchy) {
    width = Math.max(width, n.bounds.x + n.bounds.width);
    height = Math.max(height, n.bounds.y + n.bounds.height);
  }
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/** Text and image parts describing one observation for the planner or the grounder. */
export function formatObservation(
  obs: Observation,
  opts: { mode: ObservationMode; scrub?: Scrub; limits?: ObservationLimits; platform?: Platform },
): FormattedObservation {
  const scrub = opts.scrub ?? ((t: string) => t);
  const maxElements = opts.limits?.maxElements ?? (opts.mode === 'planner' ? 80 : 200);
  const maxChars = opts.limits?.maxChars ?? 12_000;
  const maxField = opts.limits?.maxFieldChars ?? 80;
  const kept = obs.hierarchy.filter((n) => keepNode(n, opts.mode));
  const listed = new Map<number, UiNode>();
  const lines: string[] = [];
  let chars = 0;
  for (const n of kept) {
    if (listed.size >= maxElements) break;
    const line = formatNode(n, opts.mode, scrub, maxField);
    if (chars + line.length + 1 > maxChars) break;
    lines.push(line);
    listed.set(n.index, n);
    chars += line.length + 1;
  }
  const omitted = kept.length - listed.size;
  if (omitted > 0) lines.push(`(${omitted} more elements not listed)`);
  if (lines.length === 0) lines.push('(no elements; rely on the screenshot)');
  const size = screenSize(obs);
  const header = [
    opts.platform ? `Platform: ${opts.platform === 'ios' ? 'iOS' : 'Android'}` : undefined,
    `App in foreground: ${scrub(obs.foregroundApp)}`,
    size ? `Screen: ${size.width}x${size.height}` : undefined,
  ].filter(Boolean);
  // Scrub the assembled text too, in case a secret spans fields.
  const text = scrub([...header, 'Elements:', ...lines].join('\n'));
  return {
    text,
    image: { type: 'image', image: obs.screenshot, mediaType: screenshotMediaType(obs.screenshot) },
    listed,
    omitted,
  };
}
