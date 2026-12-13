import type { Point, UiNode } from '@appolo/devices';
import type { CachedSelector } from './schema.js';

/**
 * Selector re-find for replay (openspec/changes/add-replay-cache, task 1.3). Pure functions: the
 * runner's replayer observes the device and calls these to find a cached action's target again.
 */

export type Screen = { width: number; height: number };

export type RefindResult = { ok: true; node: UiNode } | { ok: false; reason: string };

export interface RefindOptions {
  /**
   * The point the action was recorded at, scaled to the live screen: a tie-break among several
   * matches (the one whose bounds contain it).
   */
  point?: Point;
  /**
   * The live screen equals the one the entry was recorded on. Needed for a selector with no id,
   * text or label: then only the node at the same index with the same role (holding `point`) matches.
   */
  sameScreen?: boolean;
}

const inside = (p: Point, b: UiNode['bounds']): boolean => p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;

/**
 * Find the live node a cached selector names. Every identifying field the selector stored (`id`,
 * `text`, `label`) must equal the node's, and `role` too when stored: a renamed or relabelled
 * element is a miss, never a guess. Among several matches, the one at the stored `index` wins,
 * else the one whose bounds contain `options.point`; still more than one is ambiguous (a miss). A
 * selector with only a role (and index) matches only on the same screen, at the same index and
 * holding the point. A disabled or zero-area match is a miss.
 */
export function refind(selector: CachedSelector, hierarchy: readonly UiNode[], options: RefindOptions = {}): RefindResult {
  const strong = selector.id !== undefined || selector.text !== undefined || selector.label !== undefined;
  let found: UiNode | undefined;
  if (strong) {
    const matches = hierarchy.filter((n) => (selector.id === undefined || n.id === selector.id)
      && (selector.text === undefined || n.text === selector.text)
      && (selector.label === undefined || n.label === selector.label)
      && (selector.role === undefined || n.role === selector.role));
    if (matches.length === 0) return { ok: false, reason: `no element matches ${describe(selector)}` };
    if (matches.length === 1) found = matches[0];
    else {
      const sameIndex = matches.filter((n) => n.index === selector.index);
      const holding = options.point ? matches.filter((n) => inside(options.point!, n.bounds)) : [];
      if (sameIndex.length === 1) found = sameIndex[0];
      else if (holding.length === 1) found = holding[0];
      else return { ok: false, reason: `${matches.length} elements match ${describe(selector)}` };
    }
  } else {
    if (!options.sameScreen) return { ok: false, reason: 'the selector has no id, text or label and the screen differs' };
    const at = hierarchy.find((n) => n.index === selector.index && (selector.role === undefined || n.role === selector.role));
    if (!at || (options.point && !inside(options.point, at.bounds))) return { ok: false, reason: `no element matches ${describe(selector)}` };
    found = at;
  }
  if (!found) return { ok: false, reason: `no element matches ${describe(selector)}` };
  if (!found.enabled) return { ok: false, reason: `the element matching ${describe(selector)} is disabled` };
  if (found.bounds.width <= 0 || found.bounds.height <= 0) return { ok: false, reason: `the element matching ${describe(selector)} has no area` };
  return { ok: true, node: found };
}

/** The selector's fields as text, for a miss reason (ids, roles and the stored, already-scrubbed text). */
function describe(s: CachedSelector): string {
  const parts = [
    s.id !== undefined ? `id ${JSON.stringify(s.id)}` : '',
    s.text !== undefined ? `text ${JSON.stringify(s.text)}` : '',
    s.label !== undefined ? `label ${JSON.stringify(s.label)}` : '',
    s.role !== undefined ? `role ${s.role}` : '',
    s.index !== undefined ? `index ${s.index}` : '',
  ].filter(Boolean);
  return parts.join(', ') || 'an empty selector';
}

/** The centre of a node's bounds, in whole pixels (where a tap on it lands). */
export function centreOf(node: Pick<UiNode, 'bounds'>): Point {
  const b = node.bounds;
  return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
}

/** `p` recorded on screen `from`, mapped proportionally onto screen `to`. */
export function scalePoint(p: Point, from: Screen, to: Screen): Point {
  return { x: Math.round((p.x * to.width) / from.width), y: Math.round((p.y * to.height) / from.height) };
}

/** Both screens known and equal. */
export function sameScreen(a: Screen | undefined, b: Screen | undefined): boolean {
  return !!a && !!b && a.width === b.width && a.height === b.height;
}
