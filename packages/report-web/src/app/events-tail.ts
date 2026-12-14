// Following an attempt's events.jsonl while its run is in progress: the first fetch reads the file
// whole, later ones only what was appended since (a byte range from the last complete line on), so
// a long attempt is not downloaded again on every step. Apart from the DOM and fetch, so it can be
// tested in Node with a fake; main.ts passes the real fetch.
import { parseJsonl } from './model.js';

/** What EventsTail needs of a response. */
export interface RangeResponse {
  status: number;
  header(name: string): string | null;
  bytes(): Promise<Uint8Array>;
  /** Drop the body unread. */
  discard(): void;
}

/**
 * GET `url` with `headers` (a `Range` or none). Rejects when the server cannot be reached and on
 * any status but 200, 206 and 416.
 */
export type RangeGet = (url: string, headers: Record<string, string>) => Promise<RangeResponse>;

export interface TailSnapshot {
  /** Every complete line's value so far, in file order. */
  records: readonly unknown[];
  /** Complete lines that did not parse. */
  badLines: number;
}

const NEWLINE = 0x0a;
/** `Content-Range` of a 206: the first and last byte sent, and the file's size. */
const CONTENT_RANGE = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15})$/;

/**
 * One events.jsonl being written. Only complete lines are read: text after the last newline is a
 * line the writer has not finished, fetched again (from its start) next time. A later fetch asks
 * for the bytes from the start of the last complete line read: that line, newline included, must
 * come back the same, so a file that was replaced or cut and written again (shorter: 416; other
 * bytes there, as a new run's first lines carry other times) is told apart from one that grew,
 * and read whole again. A server that sends the whole file (200) instead of the range is read
 * whole too.
 */
export class EventsTail {
  /** Bytes of the file read so far: just past the last newline. */
  private offset = 0;
  /** The last complete line read, its newline included (it ends at `offset`). */
  private lastLine: Uint8Array = new Uint8Array(0);
  private records: unknown[] = [];
  private badLines = 0;
  private queue: Promise<unknown> = Promise.resolve();
  /** Bytes received over all fetches (tests check that a growing file is not fetched whole again). */
  received = 0;

  constructor(private readonly url: string, private readonly get: RangeGet) {}

  /**
   * Fetch what was appended since the last update (the whole file the first time) and parse its
   * complete lines. One fetch at a time: a call while one runs waits for it, then fetches again.
   * A rejected fetch keeps what was read before it.
   */
  update(): Promise<TailSnapshot> {
    const run = this.queue.then(() => this.fetchOnce(), () => this.fetchOnce());
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async fetchOnce(): Promise<TailSnapshot> {
    if (this.offset === 0 || !(await this.fetchAppended())) await this.fetchWhole();
    return { records: this.records, badLines: this.badLines };
  }

  /** False when the file is not the one read so far: it must be read whole. */
  private async fetchAppended(): Promise<boolean> {
    const known = this.lastLine;
    const from = this.offset - known.byteLength;
    const res = await this.get(this.url, { Range: `bytes=${from}-` });
    if (res.status === 200) {
      this.take(await res.bytes(), 0, true);
      return true;
    }
    if (res.status !== 206) {
      res.discard();
      return false;
    }
    const m = CONTENT_RANGE.exec(res.header('Content-Range') ?? '');
    if (!m || Number(m[1]) !== from) {
      res.discard();
      return false;
    }
    const bytes = await res.bytes();
    if (bytes.byteLength < known.byteLength || known.some((b, i) => bytes[i] !== b)) return false;
    this.take(bytes, from, false);
    return true;
  }

  private async fetchWhole(): Promise<void> {
    const res = await this.get(this.url, {});
    if (res.status !== 200) {
      res.discard();
      throw new Error(`${this.url}: ${res.status} for the whole file`);
    }
    this.take(await res.bytes(), 0, true);
  }

  /**
   * Parse the complete lines of `bytes`, which start at byte `start` of the file (`whole`: the
   * file from its start, replacing what was read). A newline is one byte in UTF-8 and never part of
   * another character, so cutting at one never splits a character.
   */
  private take(bytes: Uint8Array, start: number, whole: boolean): void {
    this.received += bytes.byteLength;
    if (whole) {
      this.offset = 0;
      this.lastLine = new Uint8Array(0);
      this.records = [];
      this.badLines = 0;
    }
    const end = bytes.lastIndexOf(NEWLINE) + 1;
    const from = this.offset - start;
    if (end <= from) return;
    const { records, badLines } = parseJsonl(new TextDecoder().decode(bytes.subarray(from, end)));
    for (const r of records) this.records.push(r);
    this.badLines += badLines;
    this.offset = start + end;
    // The new last line starts after the newline before its own (end - 1 is its newline).
    this.lastLine = bytes.slice(end >= 2 ? bytes.lastIndexOf(NEWLINE, end - 2) + 1 : 0, end);
  }
}
