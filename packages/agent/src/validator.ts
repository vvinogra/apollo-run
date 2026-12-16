// Pre-action validation for the pro profile: is the element grounded on an earlier observation still
// in the live hierarchy, where it was, somewhere else, or not at all? Pure: no driver or model calls.
import type { Observation, UiNode } from '@apollo-run/devices';
import { actionable, onScreen, screenSize } from './observation.js';
import { inBand, normalizeClock, PROGRESS_ROLE, screenSize as extent, statusBarBottom } from './progress.js';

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
 * The surroundings of `target` in `obs`, as the sorted, de-duplicated texts and labels around it
 * (the target's own subtree left out):
 *
 * - When `obs` holds identical peers of the target (other sameElement matches: per-row buttons),
 *   the context is the target's row: its highest ancestor whose subtree holds none of those peers
 *   (a row holding a title and an Edit/Delete bar, not just the bar). That keeps "Edit" in every
 *   row's bar from making every row look alike.
 * - Otherwise, or when that row has no text, the nearest ancestor that has any text outside the
 *   target's subtree; failing that, the target's own top-level root (its window). Other windows
 *   (the status bar) never count. A target that is itself top-level (a flat dump) uses the other
 *   top-level nodes.
 *
 * Noise is left out so it does not force a re-ground: nodes in the status bar band (the clock,
 * battery), the text of progress indicators, and clock-like time tokens (`12:01`, a media position
 * `0:44`), which are normalised. A relative time that changes wording ("now" to "1 min") is still
 * a change and may force a re-ground: it cannot be told from content.
 */
export function contextSignature(target: UiNode, obs: Observation): string {
  const byIndex = new Map(obs.hierarchy.map((n) => [n.index, n]));
  const parent = new Map<number, number>();
  for (const n of obs.hierarchy) for (const c of n.children) if (!parent.has(c)) parent.set(c, n.index);
  const band = statusBarBottom(extent(obs.hierarchy, obs.screen));
  const peers = new Set(obs.hierarchy.filter((n) => n.index !== target.index && sameElement(target, n)).map((n) => n.index));
  /** Walks the subtree of `root` (target excluded), calling `visit` on each node once. */
  const walk = (root: UiNode, visit: (n: UiNode) => void, seen = new Set<number>()): void => {
    if (seen.has(root.index) || root.index === target.index) return;
    seen.add(root.index);
    visit(root);
    for (const c of root.children) {
      const child = byIndex.get(c);
      if (child) walk(child, visit, seen);
    }
  };
  const collect = (root: UiNode, out: Set<string>, seen?: Set<number>): Set<string> => {
    walk(root, (n) => {
      if (inBand(n, band) || PROGRESS_ROLE.test(n.role)) return;
      for (const t of [n.text, n.label]) {
        const norm = normalizeClock(t);
        if (norm) out.add(norm);
      }
    }, seen);
    return out;
  };
  const sign = (out: Set<string>): string => [...out].sort().join('\u0000');
  const hasPeer = (root: UiNode): boolean => {
    let found = false;
    walk(root, (n) => { if (peers.has(n.index)) found = true; });
    return found;
  };
  /** The target's ancestors, nearest first, ending at its top-level root. */
  const ancestors: UiNode[] = [];
  const visited = new Set<number>([target.index]);
  for (let at = parent.get(target.index); at !== undefined && !visited.has(at); at = parent.get(at)) {
    visited.add(at);
    const a = byIndex.get(at);
    if (!a) break;
    ancestors.push(a);
  }
  if (peers.size > 0) {
    let row: UiNode | undefined;
    for (const a of ancestors) {
      if (hasPeer(a)) break;
      row = a;
    }
    if (row) {
      const out = collect(row, new Set());
      if (out.size > 0) return sign(out);
    }
  }
  for (const a of ancestors) {
    const out = collect(a, new Set());
    if (out.size > 0) return sign(out);
  }
  if (ancestors.length > 0) return '';
  // The target is itself top-level (a flat dump): the other top-level nodes are its siblings.
  const out = new Set<string>();
  const seen = new Set<number>();
  for (const n of obs.hierarchy) if (!parent.has(n.index)) collect(n, out, seen);
  return sign(out);
}

const distance = (a: UiNode['bounds'], b: UiNode['bounds']): number =>
  Math.abs(a.x - b.x) + Math.abs(a.y - b.y) + Math.abs(a.width - b.width) + Math.abs(a.height - b.height);

/**
 * Nodes of `obs` that could be tapped (`actionable`): shown to the user, with at least
 * MIN_TARGET_SIZE x MIN_TARGET_SIZE of them on the screen (of their bounds when its size is unknown).
 */
function candidates(obs: Observation): UiNode[] {
  const screen = screenSize(obs);
  return obs.hierarchy.filter((n) => actionable(n, screen));
}

/**
 * Nodes of `obs` the user can see at all: shown, not zero-size, and overlapping the screen when its
 * size is known. Wider than `candidates`: a sliver below MIN_TARGET_SIZE is no tap target, but it is
 * still on the screen, so an identical sliver makes the target one of several.
 */
function seen(obs: Observation): UiNode[] {
  const screen = screenSize(obs);
  return obs.hierarchy.filter((n) => n.visibleToUser !== false && n.bounds.width > 0 && n.bounds.height > 0 && (!screen || onScreen(n, screen)));
}

/**
 * Find `target` (a node of `original`, the observation it was grounded on) in `fresh`. Only
 * `candidates` match: a hidden node, or one with less than MIN_TARGET_SIZE x MIN_TARGET_SIZE of it on
 * the screen (off screen, or a sliver at a list's edge), never does: the live loop could not tap it.
 *
 * - A target that was unique in `original` (by sameElement, counting every node the user can see,
 *   slivers included: `seen`) is `ok` when a match is within the bounds tolerance (the closest,
 *   when several are), `moved` when exactly one match exists elsewhere, and `missing` otherwise.
 *   A sliver duplicate counts because it may be the one that scrolled into view: `moved` onto it
 *   would tap the wrong element.
 * - A target that was not unique (identical per-row buttons) is `ok` only when a match in place also
 *   has the same contextSignature as the target had; it is never `moved`.
 * - A role-only target (no id, text, label or hint) is never `moved` either.
 */
export function validateTarget(target: UiNode, original: Observation, fresh: Observation, tolerance = BOUNDS_TOLERANCE): Validation {
  const matches = candidates(fresh).filter((n) => sameElement(target, n));
  const unique = seen(original).filter((n) => n.index === target.index || sameElement(target, n)).length <= 1;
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
