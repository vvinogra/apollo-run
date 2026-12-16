// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by apollo-run.
// Source: packages/goal-executor/src/GrounderResponseConverter.ts.
// Changes: visual answers are normalised 0-1000 coordinates (google/artemis style, Apache-2.0) converted with a
// single division by 1000; indices resolve by each node's own index, not by list position; errors are thrown.
import type { Usage } from '@apollo-run/providers';
import type { Point, UiNode } from '@apollo-run/devices';

/** Normalised coordinate range of visual answers: (0,0) top-left, (1000,1000) bottom-right. */
export const NORMALIZED_MAX = 1000;

export class GroundingError extends Error {
  override readonly name = 'GroundingError';
  constructor(
    readonly code:
      | 'unknown-index'
      | 'no-bounds'
      | 'out-of-range'
      | 'no-screen-size'
      | 'off-screen'
      | 'not-found',
    message: string,
    /** Usage of a model call that was made (and charged) before the answer turned out unusable. */
    readonly usage?: Usage,
  ) {
    super(message);
  }
}

export interface ScreenSize { width: number; height: number }

/**
 * A normalised 0-1000 point to device coordinates in the same space as `UiNode.bounds`.
 * One division only: finalrun's tapPercent divided a percentage by 100 twice and tapped the
 * top-left corner. 1000 maps to the last pixel (width - 1), not one past the edge.
 * No rotation is applied: `screen` must already be the current orientation's logical size.
 */
export function normalizedToPoint(p: { x: number; y: number }, screen: ScreenSize): Point {
  if (!(screen.width > 0 && screen.height > 0)) throw new GroundingError('no-screen-size', `invalid screen size ${screen.width}x${screen.height}`);
  for (const [axis, value] of [['x', p.x], ['y', p.y]] as const) {
    if (!Number.isFinite(value) || value < 0 || value > NORMALIZED_MAX) {
      throw new GroundingError('out-of-range', `normalised ${axis}=${value} is outside 0-${NORMALIZED_MAX}`);
    }
  }
  const scale = (value: number, size: number): number => Math.min(size - 1, Math.max(0, Math.round((value / NORMALIZED_MAX) * size)));
  return { x: scale(p.x, screen.width), y: scale(p.y, screen.height) };
}

/** Center of a node's bounds, rounded to whole device units. */
export function centerOf(node: UiNode): Point {
  const { x, y, width, height } = node.bounds;
  if (!(width > 0 && height > 0)) throw new GroundingError('no-bounds', `element [${node.index}] has no bounds`);
  return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
}

/** The listed node with this index, or a GroundingError naming the valid range. */
export function resolveIndex(index: number, listed: ReadonlyMap<number, UiNode>): UiNode {
  const node = Number.isInteger(index) ? listed.get(index) : undefined;
  if (!node) {
    const keys = [...listed.keys()];
    const range = keys.length ? `listed: ${Math.min(...keys)}-${Math.max(...keys)}` : 'no elements listed';
    throw new GroundingError('unknown-index', `element index ${index} is not on screen (${range})`);
  }
  return node;
}
