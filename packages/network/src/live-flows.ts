/**
 * The live flows file of a host capture: the addon (addons/apollo_host.py, `apollo_flows`) appends
 * one JSON line per finished request while mitmdump runs, so requests can be listed without
 * stopping mitmdump (its HAR is written only when it stops). `LiveFlowReader.read` returns the
 * lines added since its last call as HAR entries, redacted by `redactHar` exactly as a run's HAR
 * is, so the caller treats them as it treats a redacted HAR.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { FAULT_MARK_HEADER } from './faults.js';
import type { Har, HarEntry } from './har.js';
import { redactHar, type RedactHarOptions } from './redact.js';

/** One line of the flows file, as the addon writes it. */
export interface LiveFlow {
  method: string;
  url: string;
  /** 0: no response (refused, reset, dropped, TLS failure). */
  status: number;
  startedMs: number;
  durationMs: number;
  requestBytes: number | null;
  responseBytes: number | null;
  contentType: string | null;
  /** A fault rule applied to it (delayed, answered or dropped). */
  faulted: boolean;
}

/** The most read from the file at once; a read loops in chunks this size until it has caught up. */
const MAX_READ_BYTES = 4 * 1024 * 1024;
/** A longer line (the addon cuts URLs at 8000 characters) is skipped. */
const MAX_LINE_BYTES = 64 * 1024;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/** A flows-file line as a LiveFlow, or undefined when it is not one. */
export function parseLiveFlow(line: string): LiveFlow | undefined {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.method !== 'string' || typeof o.url !== 'string') return undefined;
  return {
    method: o.method,
    url: o.url,
    status: Number.isInteger(o.status) && (o.status as number) >= 0 ? (o.status as number) : 0,
    startedMs: num(o.startedMs) ?? 0,
    durationMs: num(o.durationMs) ?? 0,
    requestBytes: num(o.requestBytes),
    responseBytes: num(o.responseBytes),
    contentType: typeof o.contentType === 'string' ? o.contentType : null,
    faulted: o.faulted === true,
  };
}

/** A HAR entry carrying what a LiveFlow holds (a faulted one marked with X-Apollo-Fault), for redactHar. */
export function liveFlowEntry(f: LiveFlow): HarEntry {
  return {
    startedDateTime: new Date(f.startedMs > 0 ? f.startedMs : 0).toISOString(),
    time: f.durationMs,
    request: {
      method: f.method,
      url: f.url,
      httpVersion: '',
      headers: f.faulted ? [{ name: FAULT_MARK_HEADER, value: '1' }] : [],
      cookies: [],
      queryString: [],
      headersSize: -1,
      bodySize: f.requestBytes ?? -1,
    },
    response: {
      status: f.status,
      statusText: '',
      httpVersion: '',
      headers: [],
      cookies: [],
      content: { size: f.responseBytes ?? -1, mimeType: f.contentType ?? '' },
      redirectURL: '',
      headersSize: -1,
      bodySize: f.responseBytes ?? -1,
    },
  };
}

/** Reads a flows file incrementally: each `read` returns the requests finished since the last one. */
export class LiveFlowReader {
  #offset = 0;
  /** Lines that were not valid records, or too long (skipped). */
  skipped = 0;

  constructor(readonly file: string) {}

  /**
   * The complete lines added since the last call, as a redacted HAR (`opts` as for a run's HAR;
   * a partial last line waits for the next call). Reads in chunks of at most 4 MiB until it has
   * caught up; with `keep`, only the last `keep` lines are parsed and returned (older ones are
   * passed over, as a caller keeping only that many would drop them). No file yet: no entries.
   */
  read(opts: RedactHarOptions = {}, keep?: number): Har {
    const entries = this.#lines(keep).flatMap((line) => {
      const flow = parseLiveFlow(line);
      if (!flow) this.skipped++;
      return flow ? [liveFlowEntry(flow)] : [];
    });
    return redactHar({ log: { version: '1.2', creator: { name: 'apollo-run live flows', version: '1' }, entries } }, opts);
  }

  #lines(keep: number | undefined): string[] {
    let fd: number;
    try {
      fd = openSync(this.file, 'r');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    try {
      const size = fstatSync(fd).size;
      if (size < this.#offset) this.#offset = 0;
      let lines: string[] = [];
      while (this.#offset < size) {
        const chunk = this.#chunk(fd, Math.min(size - this.#offset, MAX_READ_BYTES));
        if (chunk === undefined) break;
        lines.push(...chunk);
        if (keep !== undefined && lines.length > keep) lines = lines.slice(-Math.max(0, keep));
      }
      return lines;
    } finally {
      closeSync(fd);
    }
  }

  /** The complete lines of the next `want` bytes (the offset moves past them); undefined when there is none yet. */
  #chunk(fd: number, want: number): string[] | undefined {
    const buf = Buffer.alloc(want);
    const got = readSync(fd, buf, 0, want, this.#offset);
    if (got <= 0) return undefined;
    const chunk = buf.subarray(0, got);
    const end = chunk.lastIndexOf(0x0a);
    if (end < 0) {
      // No complete line: a line longer than the read is skipped whole.
      if (got >= MAX_READ_BYTES) {
        this.#offset += got;
        this.skipped++;
        return [];
      }
      return undefined;
    }
    this.#offset += end + 1;
    const lines: string[] = [];
    for (const raw of chunk.subarray(0, end).toString('utf8').split('\n')) {
      if (!raw.trim()) continue;
      if (Buffer.byteLength(raw) > MAX_LINE_BYTES) {
        this.skipped++;
        continue;
      }
      lines.push(raw);
    }
    return lines;
  }
}
