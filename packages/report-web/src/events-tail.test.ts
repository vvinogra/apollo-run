// EventsTail with a fake server: what it asks for, and how it falls back to the whole file (416, a
// 200 instead of the range, a Content-Range it did not ask for, a file replaced in place), keeps
// what it read when a fetch fails, and runs one fetch at a time.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventsTail, type RangeGet, type RangeResponse } from './app/events-tail.js';
import { parseByteRange } from './server.js';

/** A fake `/files/` for one file: answers ranges as the server does, unless `mode` says otherwise. */
class FakeFile {
  content = Buffer.alloc(0);
  mode: 'ranges' | 'no-ranges' | 'wrong-start' | 'fail' = 'ranges';
  readonly asked: (string | undefined)[] = [];
  /** Set to hold the next response until `release` is called. */
  hold: Promise<void> | undefined;

  readonly get: RangeGet = async (_url, headers) => {
    this.asked.push(headers.Range);
    if (this.hold) await this.hold;
    if (this.mode === 'fail') throw new Error('503 busy');
    const body = (b: Buffer, status: number, contentRange?: string): RangeResponse => ({
      status,
      header: (name) => (name.toLowerCase() === 'content-range' ? contentRange ?? null : null),
      bytes: async () => new Uint8Array(b),
      discard: () => undefined,
    });
    const range = this.mode === 'no-ranges' ? undefined : parseByteRange(headers.Range, this.content.length);
    if (range === 'unsatisfiable') return body(Buffer.from('range not satisfiable\n'), 416, `bytes */${this.content.length}`);
    if (!range) return body(this.content, 200);
    const start = this.mode === 'wrong-start' ? range.start + 1 : range.start;
    return body(this.content.subarray(start, range.end + 1), 206, `bytes ${start}-${range.end}/${this.content.length}`);
  };

  append(text: string): void {
    this.content = Buffer.concat([this.content, Buffer.from(text)]);
  }
}

const line = (v: unknown): string => `${JSON.stringify(v)}\n`;
const values = (r: readonly unknown[]): unknown[] => r.map((x) => (x as { n: unknown }).n);

test('first the whole file, then ranges from the last complete line; a partial line waits for its newline', async () => {
  const f = new FakeFile();
  f.append(line({ n: 1 }) + line({ n: 2 }));
  const tail = new EventsTail('/files/e.jsonl', f.get);
  assert.deepEqual(values((await tail.update()).records), [1, 2]);
  const end = f.content.length;
  const last = line({ n: 2 }).length;
  f.append('{"n":');
  assert.deepEqual(values((await tail.update()).records), [1, 2]);
  f.append('3}\nnot json\n');
  const s = await tail.update();
  assert.deepEqual(values(s.records), [1, 2, 3]);
  assert.equal(s.badLines, 1);
  assert.deepEqual(f.asked, [undefined, `bytes=${end - last}-`, `bytes=${end - last}-`]);
  // From the new last line (`not json`) on.
  f.append(line({ n: 4 }));
  assert.deepEqual(values((await tail.update()).records), [1, 2, 3, 4]);
  assert.equal(f.asked.at(-1), `bytes=${f.content.length - line({ n: 4 }).length - 'not json\n'.length}-`);
});

test('a file written again with a newline where the old last line ended is still told apart: read whole', async () => {
  const f = new FakeFile();
  f.append(line({ type: 'step-start', at: 1000 }) + line({ type: 'step-end', at: 1500 }));
  const tail = new EventsTail('/files/e.jsonl', f.get);
  await tail.update();
  // A new run in the same dir: same line lengths (so a newline at the same byte), other times.
  f.content = Buffer.from(line({ type: 'step-start', at: 2000 }) + line({ type: 'step-end', at: 2500 }) + line({ type: 'result' }));
  const s = await tail.update();
  assert.deepEqual(s.records.map((r) => (r as { at?: number }).at), [2000, 2500, undefined], 'no line of the old file kept');
  assert.equal(f.asked.at(-1), undefined, 'read whole');
});

test('a character cut by a fetch boundary is read whole once its line is complete', async () => {
  const f = new FakeFile();
  f.append(line({ n: 'a' }));
  const tail = new EventsTail('/files/e.jsonl', f.get);
  await tail.update();
  const text = Buffer.from(line({ n: 'ünïcødé ✓ 🎬' }));
  // Up to the middle of the last (4-byte) character.
  f.content = Buffer.concat([f.content, text.subarray(0, text.length - 4)]);
  await tail.update();
  f.content = Buffer.concat([f.content, text.subarray(text.length - 4)]);
  assert.deepEqual(values((await tail.update()).records), ['a', 'ünïcødé ✓ 🎬']);
});

test('a file cut shorter (416) or replaced in place is read whole again', async () => {
  const f = new FakeFile();
  f.append(line({ n: 1 }) + line({ n: 2 }) + line({ n: 3 }));
  const tail = new EventsTail('/files/e.jsonl', f.get);
  await tail.update();
  f.content = Buffer.from(line({ n: 9 }));
  assert.deepEqual(values((await tail.update()).records), [9]);
  assert.deepEqual(f.asked.slice(-2), [`bytes=${2 * line({ n: 1 }).length}-`, undefined]);
  // Same length as before plus one line, other content: the last line read is not there.
  f.content = Buffer.from(line({ n: 'xxxxxxxxxxxxxxx' }) + line({ n: 4 }));
  assert.deepEqual(values((await tail.update()).records), ['xxxxxxxxxxxxxxx', 4]);
});

test('a server that ignores the range (200) or answers another range: the whole file', async () => {
  const f = new FakeFile();
  f.append(line({ n: 1 }));
  const tail = new EventsTail('/files/e.jsonl', f.get);
  await tail.update();
  f.append(line({ n: 2 }));
  f.mode = 'no-ranges';
  assert.deepEqual(values((await tail.update()).records), [1, 2], 'no record twice');
  f.append(line({ n: 3 }));
  f.mode = 'wrong-start';
  assert.deepEqual(values((await tail.update()).records), [1, 2, 3]);
  assert.equal(f.asked.at(-1), undefined, 'read whole after the unexpected Content-Range');
});

test('a failed fetch keeps what was read; the next one goes on from there', async () => {
  const f = new FakeFile();
  f.append(line({ n: 1 }));
  const tail = new EventsTail('/files/e.jsonl', f.get);
  await tail.update();
  f.mode = 'fail';
  f.append(line({ n: 2 }));
  await assert.rejects(tail.update(), /503/);
  f.mode = 'ranges';
  assert.deepEqual(values((await tail.update()).records), [1, 2]);
  assert.equal(f.asked.at(-1), 'bytes=0-');
});

test('one fetch at a time: a call during a fetch waits for it, then fetches what came since', async () => {
  const f = new FakeFile();
  f.append(line({ n: 1 }));
  const tail = new EventsTail('/files/e.jsonl', f.get);
  let release!: () => void;
  f.hold = new Promise((r) => { release = r; });
  const first = tail.update();
  const second = tail.update();
  await new Promise((r) => setImmediate(r));
  assert.equal(f.asked.length, 1, 'the second waits');
  f.append(line({ n: 2 }));
  f.hold = undefined;
  release();
  assert.deepEqual(values((await first).records).slice(0, 2), [1, 2]);
  assert.deepEqual(values((await second).records), [1, 2]);
  assert.deepEqual(f.asked, [undefined, `bytes=${line({ n: 1 }).length}-`]);
});
