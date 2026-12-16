import type { UiNode } from '@apollo-run/devices';

let next = 0;
/** A visible, enabled 100x40 node at the origin unless overridden. */
export function node(p: Partial<UiNode>): UiNode {
  return { index: next++, role: 'text', bounds: { x: 0, y: 0, width: 100, height: 40 }, enabled: true, children: [], ...p };
}
