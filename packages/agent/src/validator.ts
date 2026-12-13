// Pre-action validation for the pro profile: is the element grounded on an earlier observation still
// in the live hierarchy, where it was, somewhere else, or not at all? Pure: no driver or model calls.
import type { Observation, UiNode } from '@appolo/devices';
import { screenSize, onScreen } from './observation.js';

/** Pixels each edge of the bounds may shift and the element still counts as where it was. */
export const BOUNDS_TOLERANCE = 8;

/**
 * - `ok`: the element is still there, within BOUNDS_TOLERANCE of its old bounds. Act on `node`.
 * - `moved`: the element was the only one of its kind on the earlier screen, exactly one element
 *   matches on the fresh one, and it is elsewhere (a list scrolled). Act on `node`.
 * - `missing`: no match, several matches away from the old bounds (`ambiguous`), a target that was
 *   not unique (a per-row button) whose surroundings changed, or a role-only target that is not in
 *   place: guessing which one is meant would be a coin toss. The caller re-grounds.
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

/** The fields that tell elements apart. An empty string counts as absent. */
const IDENTITY = ['id', 'text', 'label', 'hint'] as const;
const field = (n: UiNode, f: (typeof IDENTITY)[number]): string | undefined => n[f] || undefined;

/** Whether a node has nothing but its role to identify it (no id, text, label or hint). */
export const roleOnly = (n: UiNode): boolean => IDENTITY.every((f) => field(n, f) === undefined);

/**
 * Whether `candidate` is the same element as `target`: the same role and editability, and the same
 * id, text, label and hint, compared both ways (one present and the other absent is no match).
 * An id alone is not enough, because list rows share resource ids; and identical per-row buttons
 * all match each other, which is why validateTarget also checks uniqueness and context.
 */
export function sameElement(target: UiNode, candidate: UiNode): boolean {
  if (candidate.role !== target.role) return false;
  if (Boolean(candidate.editable) !== Boolean(target.editable)) return false;
  return IDENTITY.every((f) => field(target, f) === field(candidate, f));
}

/**
 * The surroundings of `target` in `obs`: the texts and labels (sorted, de-duplicated) of its nearest
 * ancestor that has any outside the target's own subtree, that ancestor's subtree included (the
 * row's title next to a per-row Delete button). A node without an ancestor uses the other top-level
 * nodes and their subtrees. Empty when there is nothing around it.
 */
export function contextSignature(target: UiNode, obs: Observation): string {
  const byIndex = new Map(obs.hierarchy.map((n) => [n.index, n]));
  const parent = new Map<number, number>();
  for (const n of obs.hierarchy) for (const c of n.children) if (!parent.has(c)) parent.set(c, n.index);
  const excluded = new Set<number>();
  const collect = (root: UiNode, out: Set<string>, seen: Set<number>): void => {
    if (seen.has(root.index) || excluded.has(root.index)) return;
    seen.add(root.index);
    for (const t of [root.text, root.label]) if (t) out.add(t);
    for (const c of root.children) {
      const child = byIndex.get(c);
      if (child) collect(child, out, seen);
    }
  };
  excluded.add(target.index);
  const visited = new Set<number>([target.index]);
  let at = parent.get(target.index);
  while (at !== undefined && !visited.has(at)) {
    visited.add(at);
    const ancestor = byIndex.get(at);
    if (!ancestor) break;
    const out = new Set<string>();
    collect(ancestor, out, new Set());
    if (out.size > 0) return [...out].sort().join('\u0000');
    at = parent.get(at);
  }
  // No ancestor with any text: the other top-level nodes are the siblings.
  const out = new Set<string>();
  const seen = new Set<number>();
  for (const n of obs.hierarchy) if (!parent.has(n.index)) collect(n, out, seen);
  return [...out].sort().join('\u0000');
}

const distance = (a: UiNode['bounds'], b: UiNode['bounds']): number =>
  Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.width - b.width) + Math.abs(a.height - b.height);

/** Nodes of `obs` that could be tapped: visible, not zero-size, on screen when its size is known. */
function candidates(obs: Observation): UiNode[] {
  const screen = screenSize(obs);
  return obs.hierarchy.filter((n) => visible(n) && (!screen || onScreen(n, screen)));
}

/**
 * Find `target` (a node of `original`, the observation it was grounded on) in `fresh`. Hidden,
 * zero-size and (when the screen size is known) off-screen nodes never match: tapping them would miss.
 *
 * - A target that was unique in `original` (by sameElement) is `ok` when a match is within the
 *   bounds tolerance (the closest, when several are), `moved` when exactly one match exists
 *   elsewhere, and `missing` otherwise.
 * - A target that was not unique (identical per-row buttons) is `ok` only when a match in place also
 *   has the same contextSignature as the target had; it is never `moved`.
 * - A role-only target (no id, text, label or hint) is never `moved` either.
 */
export function validateTarget(target: UiNode, original: Observation, fresh: Observation, tolerance = BOUNDS_TOLERANCE): Validation {
  const matches = candidates(fresh).filter((n) => sameElement(target, n));
  const unique = candidates(original).filter((n) => n.index === target.index || sameElement(target, n)).length <= 1;
  const context = unique ? undefined : contextSignature(target, original);
  const inPlace = matches
    .filter((n) => sameBounds(target.bounds, n.bounds, tolerance))
    .filter((n) => context === undefined || contextSignature(n, fresh) === context)
    .sort((a, b) => distance(target.bounds, a.bounds) - distance(target.bounds, b.bounds));
  if (inPlace[0]) return { status: 'ok', node: inPlace[0] };
  if (matches.length === 0) return { status: 'missing', reason: 'element no longer on screen' };
  if (!unique) return { status: 'missing', reason: 'element was one of several identical ones and its surroundings changed; not guessing which one' };
  if (roleOnly(target)) return { status: 'missing', reason: 'element has only its role to identify it and is no longer in place' };
  if (matches.length === 1) return { status: 'moved', node: matches[0]! };
  return { status: 'missing', reason: `${matches.length} matching elements moved; not guessing which one`, ambiguous: true };
}
