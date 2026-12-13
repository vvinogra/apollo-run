// Pre-action validation for the pro profile: is the element grounded on an earlier observation still
// in the live hierarchy, where it was, somewhere else, or not at all? Pure: no driver or model calls.
import type { Observation, UiNode } from '@appolo/devices';
import { screenSize, onScreen } from './observation.js';

/** Pixels each edge of the bounds may shift and the element still counts as where it was. */
export const BOUNDS_TOLERANCE = 8;

/**
 * - `ok`: the element is still there, within BOUNDS_TOLERANCE of its old bounds. Act on the old point.
 * - `moved`: exactly one element matches and it is elsewhere (a list scrolled). Act on `node`.
 * - `missing`: no match, or several matches away from the old bounds (`ambiguous`), so guessing
 *   which one is meant would be a coin toss. The caller re-grounds.
 */
export type Validation =
  | { status: 'ok'; node: UiNode }
  | { status: 'moved'; node: UiNode }
  | { status: 'missing'; reason: string; ambiguous?: true };

const visible = (n: UiNode): boolean => n.visibleToUser !== false && n.bounds.width > 0 && n.bounds.height > 0;

/** Whether two bounds are the same within `tolerance` pixels on every edge. */
export function sameBounds(a: UiNode['bounds'], b: UiNode['bounds'], tolerance = BOUNDS_TOLERANCE): boolean {
  return Math.abs(a.x - b.x) <= tolerance
    && Math.abs(a.y - b.y) <= tolerance
    && Math.abs(a.x + a.width - (b.x + b.width)) <= tolerance
    && Math.abs(a.y + a.height - (b.y + b.height)) <= tolerance;
}

/**
 * Whether `candidate` is the same element as `target`. The role must match, and so must every
 * identifying field the target has (id, text, label): an id alone is not enough, because list rows
 * share resource ids. A target with no id, text or label is matched by role only, which is
 * ambiguous unless its bounds pick it out.
 */
export function sameElement(target: UiNode, candidate: UiNode): boolean {
  if (candidate.role !== target.role) return false;
  if (target.id && candidate.id !== target.id) return false;
  if (target.text && candidate.text !== target.text) return false;
  if (target.label && candidate.label !== target.label) return false;
  return true;
}

const distance = (a: UiNode['bounds'], b: UiNode['bounds']): number =>
  Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.width - b.width) + Math.abs(a.height - b.height);

/**
 * Find `target` (a node of an earlier observation) in `fresh`. Hidden, zero-size and (when the
 * screen size is known) off-screen nodes never match: tapping them would miss. A match within the
 * bounds tolerance wins (the closest, when several are); otherwise one match elsewhere is `moved`,
 * and none or several are `missing`.
 */
export function validateTarget(target: UiNode, fresh: Observation, tolerance = BOUNDS_TOLERANCE): Validation {
  const screen = screenSize(fresh);
  const matches = fresh.hierarchy.filter((n) => visible(n) && (!screen || onScreen(n, screen)) && sameElement(target, n));
  const inPlace = matches
    .filter((n) => sameBounds(target.bounds, n.bounds, tolerance))
    .sort((a, b) => distance(target.bounds, a.bounds) - distance(target.bounds, b.bounds));
  if (inPlace[0]) return { status: 'ok', node: inPlace[0] };
  if (matches.length === 1) return { status: 'moved', node: matches[0]! };
  if (matches.length === 0) return { status: 'missing', reason: 'element no longer on screen' };
  return { status: 'missing', reason: `${matches.length} matching elements moved; not guessing which one`, ambiguous: true };
}
