/**
 * Waiting and screen changes for host sessions: `wait_for_condition` polls one condition (a log line of the
 * session app, a captured request, an element that appears or is gone) until it holds or its
 * timeout passes; `observe_device { changes }` returns the elements added and removed since the session's
 * previous observation (`elementChanges`). The device calls themselves run in HostSessions (host.ts),
 * through the session's call machinery: what is here decides what matched and when to stop.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { formatNode } from '@apollo-run/agent';
import type { Observation, UiNode } from '@apollo-run/devices';
import { z } from 'zod';
import type { HostRequest } from './host-network.js';

/** wait_for_condition's default and longest timeout, in seconds. */
export const DEFAULT_WAIT_S = 15;
export const MAX_WAIT_S = 60;
/** How often a condition is checked (a request condition reads the capture's live flows: nothing restarts). */
export const WAIT_POLL_MS = 500;
/** Added to wait_for_condition's timeout for its call's time limit: the last check and the fresh observation. */
export const WAIT_CALL_MARGIN_MS = 30_000;

export const WAIT_KINDS = ['log', 'request', 'element', 'gone'] as const;
export type WaitKind = (typeof WAIT_KINDS)[number];

/** One wait_for_condition condition: the text a log line, a request's method or URL, or an element holds. */
export interface WaitCondition {
  kind: WaitKind;
  text: string;
}

/** The one condition among wait_for_condition's inputs; an error when there is none or more than one. */
export function waitCondition(input: Partial<Record<WaitKind, string | undefined>>): WaitCondition {
  const given = WAIT_KINDS.filter((k) => input[k] !== undefined);
  if (given.length !== 1) {
    throw new Error(`wait_for_condition takes exactly one condition of ${WAIT_KINDS.join(', ')}; ${given.length === 0 ? 'none was given' : `got ${given.join(' and ')}`}`);
  }
  const kind = given[0]!;
  return { kind, text: input[kind]! };
}

/** The condition as the result names it: `element "Saved"`. */
export const describeCondition = (c: WaitCondition, scrub: (text: string) => string): string => `${c.kind} ${JSON.stringify(scrub(c.text))}`;

/** What one check found: the masked detail of what matched (null when nothing names it) and the observation it was found on. */
export interface WaitHit {
  detail: string | null;
  obs?: Observation;
}

/**
 * Check `check` every `pollMs` until it finds something or `timeoutMs` passed; the last check runs
 * at the deadline with `final` true. With `confirm`, a finding counts only when the check before
 * it, at least `pollMs` earlier, found something too; one found near the deadline gets that second
 * check a whole `pollMs` later, past the deadline. Cancelled with `signal` (rejects with its reason).
 */
export async function pollUntil(
  check: (final: boolean) => Promise<WaitHit | undefined>,
  opts: { timeoutMs: number; pollMs: number; signal: AbortSignal; confirm?: boolean; now?: () => number },
): Promise<{ hit: WaitHit | undefined; elapsedMs: number }> {
  const now = opts.now ?? Date.now;
  const start = now();
  const deadline = start + opts.timeoutMs;
  // Whether the previous check found something that this one has to confirm.
  let pending = false;
  for (;;) {
    opts.signal.throwIfAborted();
    const final = now() >= deadline;
    const hit = await check(final);
    if (hit && (!opts.confirm || pending)) return { hit, elapsedMs: now() - start };
    if (!hit && final) return { hit: undefined, elapsedMs: now() - start };
    pending = hit !== undefined;
    const wait = pending ? opts.pollMs : Math.max(0, Math.min(opts.pollMs, deadline - now()));
    await sleep(wait, undefined, { signal: opts.signal });
  }
}

/**
 * The first element of `obs` that is shown (not hidden, not of zero size) and whose text, label,
 * hint or id holds `text` (case-insensitive), each compared after `scrub`: a masked value is never
 * matched, so a wait cannot probe for a secret. With `only`, among those indices alone (the
 * elements the list shows, so a match always has an [index] act accepts).
 */
export function findElement(obs: Observation, text: string, scrub: (text: string) => string, only?: { has(index: number): boolean }): UiNode | undefined {
  const needle = text.toLowerCase();
  return obs.hierarchy.find(
    (n) =>
      (only === undefined || only.has(n.index)) &&
      n.visibleToUser !== false &&
      n.bounds.width > 0 &&
      n.bounds.height > 0 &&
      [n.text, n.label, n.hint, n.id].some((v) => v !== undefined && v !== '' && scrub(v).toLowerCase().includes(needle)),
  );
}

/** The line of element `index` in an element list (HostObservation.elements), if it lists it. */
export const listedLine = (elements: string, index: number): string | undefined => elementLines(elements).find((l) => l.startsWith(`[${index}] `));

/** An element as the element list quotes it (masked). */
export const elementDetail = (node: UiNode, scrub: (text: string) => string): string => formatNode(node, 'grounder', scrub);

/** The first request in `requests` that `isNew` admits and whose method or URL holds `text` (case-insensitive), as one line (already masked by the capture). */
export function findRequest(requests: readonly HostRequest[], text: string, isNew: (r: HostRequest) => boolean): string | undefined {
  const needle = text.toLowerCase();
  const r = requests.find((q) => isNew(q) && `${q.method} ${q.url}`.toLowerCase().includes(needle));
  return r && `${r.method} ${r.url} ${r.status === 0 ? 'no response' : r.status}`;
}

// ---- observe_device { changes } ----

/** What `observe_device { changes }` adds to its result. */
export const ObservationChanges = z.object({
  /** Element lines that are new since the previous observation, with their [index] (valid for act); empty when `full` (elements lists them all). */
  added: z.array(z.string()),
  /**
   * Element lines that are unchanged but whose [index] is not the one the previous observation gave
   * (an element was added or removed before them): with their new index, the one act takes now.
   * Empty when `full`.
   */
  moved: z.array(z.string()),
  /** Element lines of the previous observation that are gone, without their stale [index]. */
  removed: z.array(z.string()),
  /** No previous observation, or most of the screen changed: `elements` is the whole list. */
  full: z.boolean(),
});
export type ObservationChanges = z.output<typeof ObservationChanges>;

/** The element lines of the session's latest observation (observe_device, act_on_device, wait_for_condition, install_app), by session. */
const previous = new WeakMap<object, readonly string[]>();

/** The `[index] ...` lines of an element list (HostObservation.elements), without its header and notes. */
export const elementLines = (elements: string): string[] => elements.split('\n').filter((l) => /^\[\d+\] /.test(l));

/** Keep `elements` as the session's latest element list. */
export function rememberElements(session: object, elements: string): void {
  previous.set(session, elementLines(elements));
}

/** The session's latest element lines, before the observation being taken; undefined before the first. */
export const previousElements = (session: object): readonly string[] | undefined => previous.get(session);

/** Put back the session's latest element lines as `previousElements` returned them (an observation that is not the agent's: export_bug_report). */
export function restoreElements(session: object, lines: readonly string[] | undefined): void {
  if (lines === undefined) previous.delete(session);
  else previous.set(session, lines);
}

/** An element line without its index: what stays the same when the element does. */
const keyOf = (line: string): string => line.replace(/^\[\d+\] /, '');
/** The [index] of an element line. */
const indexOfLine = (line: string): number => Number(/^\[(\d+)\] /.exec(line)?.[1] ?? -1);

/**
 * The lines of `current` that `before` did not have and those of `before` that are gone, compared
 * without their [index] as multisets, bounds included (an element that moved on the screen is gone
 * and new); `moved` are the kept lines whose [index] changed (the hierarchy was renumbered before
 * them), so no old index is relied on. `full` when there is no `before` or more than half of the
 * elements of both lists differ (then `added` and `moved` are empty: the whole list is returned).
 */
export function elementChanges(before: readonly string[] | undefined, current: readonly string[]): ObservationChanges {
  if (before === undefined) return { added: [], moved: [], removed: [], full: true };
  const left = new Map<string, number[]>();
  for (const l of before) {
    const k = keyOf(l);
    const q = left.get(k);
    if (q) q.push(indexOfLine(l));
    else left.set(k, [indexOfLine(l)]);
  }
  const added: string[] = [];
  const moved: string[] = [];
  for (const l of current) {
    // The same line at the same index first: identical lines are told apart by it.
    const q = left.get(keyOf(l)) ?? [];
    const same = q.indexOf(indexOfLine(l));
    const was = same >= 0 ? q.splice(same, 1)[0] : q.shift();
    if (was === undefined) added.push(l);
    else if (was !== indexOfLine(l)) moved.push(l);
  }
  // In the previous list's order.
  const removed = before.map(keyOf).filter((k, i) => left.get(k)!.includes(indexOfLine(before[i]!)));
  const full = added.length + removed.length > (before.length + current.length) / 2;
  return full ? { added: [], moved: [], removed, full } : { added, moved, removed, full };
}

/**
 * `elements` (an element list) for a `changes` result that is not full: its header and notes, and
 * of its element lines only the added and moved ones, with a note on the unchanged ones left out.
 */
export function changedElements(elements: string, changes: ObservationChanges): string {
  const shown = new Set([...changes.added, ...changes.moved]);
  const lines = elements.split('\n');
  const isElement = (l: string): boolean => /^\[\d+\] /.test(l);
  const unchanged = lines.filter((l) => isElement(l) && !shown.has(l)).length;
  const kept = lines.filter((l) => !isElement(l) || shown.has(l));
  if (unchanged > 0) kept.push(`(changes only: ${unchanged} unchanged elements not repeated, at the indices the previous observation gave them)`);
  return kept.join('\n');
}
