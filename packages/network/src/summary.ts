import type { Har } from './har.js';

export interface SlowRequest { method: string; url: string; status: number; timeMs: number }

export interface HarSummary {
  total: number;
  /** Responses with status >= 400, or 0 (no response: refused, reset, TLS failure). */
  failed: number;
  /** The five slowest requests, slowest first. */
  slowest: SlowRequest[];
  /** Request count per `host[:port]`. */
  byHost: Record<string, number>;
}

export const SLOWEST_COUNT = 5;

/** Numbers for the report's Network tab. */
export function summarizeHar(har: Har): HarSummary {
  const entries = har.log.entries;
  let failed = 0;
  const byHost: Record<string, number> = {};
  const rows: SlowRequest[] = [];
  for (const e of entries) {
    const status = Number.isFinite(e.response?.status) ? e.response.status : 0;
    if (status >= 400 || status <= 0) failed++;
    const url = e.request?.url ?? '';
    const host = hostOf(url);
    byHost[host] = (byHost[host] ?? 0) + 1;
    const time = typeof e.time === 'number' && Number.isFinite(e.time) ? Math.max(0, e.time) : 0;
    rows.push({ method: e.request?.method ?? '', url, status, timeMs: time });
  }
  // Stable: equal times keep capture order.
  const slowest = rows.map((r, i) => ({ r, i })).sort((a, b) => b.r.timeMs - a.r.timeMs || a.i - b.i).slice(0, SLOWEST_COUNT).map((x) => x.r);
  return { total: entries.length, failed, slowest, byHost };
}

function hostOf(url: string): string {
  try {
    return new URL(url).host || '(none)';
  } catch {
    return '(invalid url)';
  }
}
