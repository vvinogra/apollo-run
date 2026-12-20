import type { FlashEvent, TimingPhase } from '@apollo-run/agent';

/**
 * Where a test's time went, summed from the agent's `timing` events (see TimingPhase): per phase
 * how often it ran, its total and its longest run, in wall-clock ms. `settle` also counts the
 * settles that hit their cap (the screen never stopped changing) and splits its time into the wait
 * and the observation after it. Numbers only: nothing from the screen or the test's text.
 */
export type PhaseTimings = Partial<Record<TimingPhase, PhaseTiming>>;

export interface PhaseTiming {
  count: number;
  totalMs: number;
  maxMs: number;
  /** `settle` only: settles that hit their cap with the screen still changing. */
  capped?: number;
  /** `settle` only: of `totalMs`, the time spent waiting for a still screen (the rest is the observation). */
  waitedMs?: number;
}

/** The phases in the order an action runs through them, for reports. */
export const TIMING_PHASES: readonly TimingPhase[] = ['plan', 'ground', 'validate', 'perform', 'settle', 'verify'];

/** Adds one `timing` event to `into`; other events are ignored. */
export function addTiming(into: PhaseTimings, event: FlashEvent): void {
  if (event.type !== 'timing' || !Number.isFinite(event.ms) || event.ms < 0) return;
  const t = (into[event.phase] ??= { count: 0, totalMs: 0, maxMs: 0 });
  t.count++;
  t.totalMs += event.ms;
  t.maxMs = Math.max(t.maxMs, event.ms);
  if (event.phase === 'settle' && event.settle) {
    if (!event.settle.stable) t.capped = (t.capped ?? 0) + 1;
    if (Number.isFinite(event.settle.waitedMs)) t.waitedMs = (t.waitedMs ?? 0) + Math.min(event.settle.waitedMs, event.ms);
  }
}

/** The sum of several tests' timings; undefined when none has any. */
export function mergeTimings(all: readonly (PhaseTimings | undefined)[]): PhaseTimings | undefined {
  const out: PhaseTimings = {};
  for (const t of all) {
    if (!t) continue;
    for (const phase of TIMING_PHASES) {
      const p = t[phase];
      if (!p) continue;
      const o = (out[phase] ??= { count: 0, totalMs: 0, maxMs: 0 });
      o.count += p.count;
      o.totalMs += p.totalMs;
      o.maxMs = Math.max(o.maxMs, p.maxMs);
      if (p.capped !== undefined) o.capped = (o.capped ?? 0) + p.capped;
      if (p.waitedMs !== undefined) o.waitedMs = (o.waitedMs ?? 0) + p.waitedMs;
    }
  }
  return Object.keys(out).length ? out : undefined;
}

const seconds = (ms: number): string => `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;

/**
 * One line per phase: runs, average, longest and total, in the order an action runs through them.
 * `settle` adds how much of it was waiting and how many settles hit the cap.
 */
export function formatTimings(t: PhaseTimings): string[] {
  return TIMING_PHASES.flatMap((phase) => {
    const p = t[phase];
    if (!p || p.count === 0) return [];
    const extra = phase === 'settle'
      ? `; waiting ${seconds(p.waitedMs ?? 0)} of it${p.capped ? `, ${p.capped} hit the cap` : ''}`
      : '';
    return [`${phase.padEnd(8)} ${String(p.count).padStart(4)} x  avg ${seconds(p.totalMs / p.count)}  max ${seconds(p.maxMs)}  total ${seconds(p.totalMs)}${extra}`];
  });
}
