import { actionable, visibleCentre } from '@apollo-run/agent';
import type { Point, UiNode } from '@apollo-run/devices';
import type { CachedSelector } from './schema.js';

/**
 * Selector re-find for replay (openspec/specs/replay-cache, "Replay without LLM"; task 1.3 of the
 * archived change openspec/changes/archive/2026-12-13-add-replay-cache). Pure functions: the runner's
 * replayer observes the device and calls these to find a cached action's target again.
 */

export type Screen = { width: number; height: number };

/**
 * `point`: where an action aimed at the node's centre (tap, long press, drag source, pinch) lands:
 * the centre of the node's bounds clipped to the screen, as the live grounder taps (`visibleCentre`).
 */
/** `absent`: no element matched at all, so a later look at the screen may find one. */
export type RefindResult = { ok: true; node: UiNode; point: Point } | { ok: false; reason: string; absent?: true };

export interface RefindOptions {
  /**
   * The live screen size (the driver's, else `screenSize` of the observation). Required: only nodes
   * the live agent could act on are candidates (`actionable`: shown to the user, at least 4x4 of it
   * on the screen, the minimum the live grounder taps too, so a sliver at a list's edge is a miss).
   * A tall container running past the screen edge still counts (a swipe in it needs only that), and
   * a partly visible row is tapped at the centre of its visible part, which always lies on the
   * screen. Unknown: a miss.
   */
  screen: Screen | undefined;
  /**
   * The point the action was recorded at, scaled to the live screen: a tie-break among several
   * matches (the one whose bounds contain it), and the context a selector with no text and no label
   * needs (the match must contain it), one with a hint included.
   */
  point?: Point;
  /**
   * The live screen equals the one the entry was recorded on. Needed for a selector with no id,
   * text, label or hint: then only the node at the same index with the same role (holding `point`) matches.
   */
  sameScreen?: boolean;
}

const inside = (p: Point, b: UiNode['bounds']): boolean => p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;

/**
 * Find the live node a cached selector names. Only candidates count: nodes the live agent could act
 * on (see `RefindOptions.screen`), so a hidden or off-screen duplicate is never tapped, and when the
 * visible one is gone it is a miss. Every identifying field the selector stored (`id`, `text`,
 * `label`, `hint`) must equal the node's exactly, and `role` too when stored: a renamed or
 * relabelled element is a miss, never a guess. Among several matches, the one at the stored `index`
 * wins, else the one whose bounds contain `options.point`; still more than one is ambiguous (a miss).
 *
 * Only a text or a label names an element. A selector with neither needs context: the match must
 * contain `options.point` (no point, a miss). That holds for an id (list rows share resource ids)
 * and for a hint (a field's placeholder), which is just as static per field template: the rows of a
 * list, the boxes of a one-time code share it. So a hint narrows the matches but never stands in for
 * the point, with or without an id (`{ id, hint }` needs the point exactly as `{ id }` does), and a
 * selector with a hint and no text or label (`hintOnly`) is stricter among several matches: only the
 * one at the stored `index` that also contains the point counts, else a miss (index alone picks the
 * neighbour when a node inserted above shifts the indices by one; point alone picks a twin that
 * moved under it). What the hint adds over a role and index alone: a field still where the action
 * was recorded is found after the indices shifted. A field that moved (a banner above the form) is a
 * miss, run live: hints repeat, so a unique match elsewhere may be another row's field, and a miss
 * costs a model call where a wrong field is a silent wrong replay. For the same reason a single
 * visible `hintOnly` match with no id at a shifted index is a miss when the full hierarchy (hidden
 * nodes included) holds more than one node with that hint and role: the recorded field may be gone
 * (a recycled row, another carousel page) and a twin sit under the point.
 *
 * A selector with only a role (and index) matches only on the same screen, at the same index and
 * holding the point. A disabled match is a miss.
 */
export function refind(selector: CachedSelector, hierarchy: readonly UiNode[], options: RefindOptions): RefindResult {
  const { screen } = options;
  if (!screen || !(screen.width > 0 && screen.height > 0)) return { ok: false, reason: 'the live screen size is unknown' };
  const live = hierarchy.filter((n) => actionable(n, screen));
  const named = selector.text !== undefined || selector.label !== undefined;
  const hintOnly = !named && selector.hint !== undefined;
  const strong = named || selector.id !== undefined || selector.hint !== undefined;
  let found: UiNode | undefined;
  if (strong) {
    const matches = live.filter((n) => (selector.id === undefined || n.id === selector.id)
      && (selector.text === undefined || n.text === selector.text)
      && (selector.label === undefined || n.label === selector.label)
      && (selector.hint === undefined || n.hint === selector.hint)
      && (selector.role === undefined || n.role === selector.role));
    if (matches.length === 0) return { ok: false, reason: `no visible element matches ${describe(selector)}`, absent: true };
    if (matches.length === 1) found = matches[0];
    else if (hintOnly) {
      // Indices are unique in a hierarchy: at most one node is at the stored index and holds the point.
      const both = options.point ? matches.filter((n) => n.index === selector.index && inside(options.point!, n.bounds)) : [];
      if (both.length === 1) found = both[0];
      else return { ok: false, reason: `${matches.length} visible elements match ${describe(selector)} and none is both at the recorded index and where the action was recorded (a hint is shared by fields of one template)` };
    } else {
      const sameIndex = matches.filter((n) => n.index === selector.index);
      const holding = options.point ? matches.filter((n) => inside(options.point!, n.bounds)) : [];
      if (sameIndex.length === 1) found = sameIndex[0];
      else if (holding.length === 1) found = holding[0];
      else return { ok: false, reason: `${matches.length} visible elements match ${describe(selector)}` };
    }
    if (found && !named && !(options.point && inside(options.point, found.bounds))) {
      return { ok: false, reason: `the element matching ${describe(selector)} is not where the action was recorded (a selector with no text or label needs the recorded point)` };
    }
    // A lone visible match at a shifted index (several matches already need the stored index): a twin
    // anywhere in the hierarchy, hidden ones included, means the recorded field may be gone.
    if (found && hintOnly && selector.id === undefined && found.index !== selector.index) {
      const twins = hierarchy.filter((n) => n.hint === selector.hint && (selector.role === undefined || n.role === selector.role)).length;
      if (twins > 1) return { ok: false, reason: `the one visible element matching ${describe(selector)} is not at the recorded index and ${twins} elements in the hierarchy share its hint (it may be another field of the same template)` };
    }
  } else {
    if (!options.sameScreen) return { ok: false, reason: 'the selector has no id, text, label or hint and the screen differs' };
    const at = live.find((n) => n.index === selector.index && (selector.role === undefined || n.role === selector.role));
    if (!at || !options.point || !inside(options.point, at.bounds)) return { ok: false, reason: `no visible element matches ${describe(selector)} at the recorded point`, absent: true };
    found = at;
  }
  if (!found) return { ok: false, reason: `no visible element matches ${describe(selector)}` };
  if (!found.enabled) return { ok: false, reason: `the element matching ${describe(selector)} is disabled` };
  const point = visibleCentre(found, screen);
  // Unreachable for an actionable node (it overlaps the screen); kept so a point is never invented.
  if (!point) return { ok: false, reason: `the element matching ${describe(selector)} is not on the screen` };
  return { ok: true, node: found, point };
}

/** The selector's fields as text, for a miss reason (ids, roles and the stored, already-scrubbed text). */
function describe(s: CachedSelector): string {
  const parts = [
    s.id !== undefined ? `id ${JSON.stringify(s.id)}` : '',
    s.text !== undefined ? `text ${JSON.stringify(s.text)}` : '',
    s.label !== undefined ? `label ${JSON.stringify(s.label)}` : '',
    s.hint !== undefined ? `hint ${JSON.stringify(s.hint)}` : '',
    s.role !== undefined ? `role ${s.role}` : '',
    s.index !== undefined ? `index ${s.index}` : '',
  ].filter(Boolean);
  return parts.join(', ') || 'an empty selector';
}

/** The centre of a node's full bounds, in whole pixels (replay taps `visibleCentre` instead: see `RefindResult`). */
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
