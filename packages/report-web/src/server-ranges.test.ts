// `/files/` byte ranges: every Range form, 416, headers that are ignored (whole file), a file that
// grows or shrinks while a range is sent, symlinks and FIFOs still refused, HEAD; and EventsTail
// following a growing events.jsonl through the real server, a range at a time.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { Agent, request, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { EventsTail, type RangeGet } from './app/events-tail.js';
import { parseByteRange, serveReport, type ReportServer } from './server.js';

const TOKEN = 'test-token-ranges-0123456789';
let root: string;
let dir: string;
let server: ReportServer;
/** 1000 bytes: byte i is `i % 251`, so any slice is told apart from any other. */
const DATA = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function get(rawPath: string, headers: Record<string, string> = {}, method = 'GET'): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.port, path: rawPath, method, headers: { authorization: `Bearer ${TOKEN}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'report-web-ranges-'));
  dir = path.join(root, 'artifacts');
  await mkdir(path.join(dir, 'tests', 'login'), { recursive: true });
  await writeFile(path.join(dir, 'tests', 'login', 'video.mp4'), DATA);
  await writeFile(path.join(dir, 'tests', 'login', 'empty.log'), '');
  await mkdir(path.join(root, 'outside'));
  await writeFile(path.join(root, 'outside', 'secret.mp4'), 'SECRET-VIDEO');
  await symlink(path.join(root, 'outside', 'secret.mp4'), path.join(dir, 'tests', 'login', 'leak.mp4'));
  server = await serveReport({ dir, token: TOKEN });
});

after(async () => {
  await server.close();
  await rm(root, { recursive: true, force: true });
});

test('parseByteRange: the three forms, end cut to the file, unsatisfiable and ignored headers', () => {
  assert.deepEqual(parseByteRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepEqual(parseByteRange('bytes=900-', 1000), { start: 900, end: 999 });
  assert.deepEqual(parseByteRange('bytes=-100', 1000), { start: 900, end: 999 });
  assert.deepEqual(parseByteRange('bytes=-5000', 1000), { start: 0, end: 999 });
  assert.deepEqual(parseByteRange('bytes=990-5000', 1000), { start: 990, end: 999 });
  assert.deepEqual(parseByteRange('Bytes=5-5', 1000), { start: 5, end: 5 });
  for (const h of ['bytes=1000-', 'bytes=1000-1001', 'bytes=-0', 'bytes=999999999999999-']) assert.equal(parseByteRange(h, 1000), 'unsatisfiable', h);
  assert.equal(parseByteRange('bytes=0-', 0), 'unsatisfiable');
  for (const h of [undefined, '', 'bytes=', 'bytes=-', 'bytes=5-2', 'bytes=0-1,5-6', 'bytes=0-1, 5-6', 'bytes=0-1,', 'items=0-1', 'bytes=a-b',
    'bytes=1.5-2', 'bytes=+1-2', 'bytes=0x10-', 'bytes=1234567890123456-', 'bytes 0-1', 'bytes=-1-2']) {
    assert.equal(parseByteRange(h, 1000), undefined, String(h));
  }
  // A suffix of an empty file: nothing but the whole (empty) file to send.
  assert.equal(parseByteRange('bytes=-5', 0), undefined);
});

test('206 for each range form: exact bytes, Content-Range and Content-Length', async () => {
  const cases: [string, number, number][] = [['bytes=0-99', 0, 99], ['bytes=100-199', 100, 199], ['bytes=900-', 900, 999], ['bytes=-10', 990, 999], ['bytes=995-5000', 995, 999], ['bytes=-5000', 0, 999], ['bytes=7-7', 7, 7]];
  for (const [range, start, end] of cases) {
    const r = await get('/files/tests/login/video.mp4', { range });
    assert.equal(r.status, 206, range);
    assert.equal(r.headers['content-type'], 'video/mp4');
    assert.equal(r.headers['content-range'], `bytes ${start}-${end}/1000`, range);
    assert.equal(r.headers['content-length'], String(end - start + 1), range);
    assert.equal(r.headers['accept-ranges'], 'bytes');
    assert.ok(r.body.equals(DATA.subarray(start, end + 1)), range);
  }
});

test('a whole file (200) says Accept-Ranges: bytes', async () => {
  const r = await get('/files/tests/login/video.mp4');
  assert.equal(r.status, 200);
  assert.equal(r.headers['accept-ranges'], 'bytes');
  assert.equal(r.headers['content-range'], undefined);
  assert.ok(r.body.equals(DATA));
});

test('416 with Content-Range: bytes */size for a range past the end or the last 0 bytes', async () => {
  for (const range of ['bytes=1000-', 'bytes=5000-6000', 'bytes=-0']) {
    const r = await get('/files/tests/login/video.mp4', { range });
    assert.equal(r.status, 416, range);
    assert.equal(r.headers['content-range'], 'bytes */1000', range);
    assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8');
    assert.doesNotMatch(r.body.toString('utf8'), /\//, 'no path in the body');
  }
  const empty = await get('/files/tests/login/empty.log', { range: 'bytes=0-' });
  assert.equal(empty.status, 416);
  assert.equal(empty.headers['content-range'], 'bytes */0');
  const suffix = await get('/files/tests/login/empty.log', { range: 'bytes=-5' });
  assert.equal(suffix.status, 200);
  assert.equal(suffix.headers['content-length'], '0');
});

test('several ranges, malformed or invalid ranges, If-Range: the whole file (200)', async () => {
  const ignored: Record<string, string>[] = [
    { range: 'bytes=0-1,5-6' }, { range: 'bytes=5-2' }, { range: 'items=0-1' }, { range: 'bytes=abc' }, { range: 'bytes=-' },
    { range: 'bytes=0-1,' }, { range: 'bytes=99999999999999999999-' },
    { range: 'bytes=0-9', 'if-range': '"some-etag"' }, { range: 'bytes=0-9', 'if-range': 'Sat, 01 Jan 2000 00:00:00 GMT' },
  ];
  for (const headers of ignored) {
    const r = await get('/files/tests/login/video.mp4', headers);
    assert.equal(r.status, 200, JSON.stringify(headers));
    assert.equal(r.headers['content-length'], '1000');
    assert.equal(r.headers['content-range'], undefined);
    assert.ok(r.body.equals(DATA));
  }
});

test('HEAD ignores Range: the whole file\'s headers, no body', async () => {
  const r = await get('/files/tests/login/video.mp4', { range: 'bytes=0-9' }, 'HEAD');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-length'], '1000');
  assert.equal(r.headers['accept-ranges'], 'bytes');
  assert.equal(r.body.length, 0);
  const past = await get('/files/tests/login/video.mp4', { range: 'bytes=5000-' }, 'HEAD');
  assert.equal(past.status, 200);
});

test('a recording not kept yet (a dot-file, `.video.mp4.part`) is never served, with or without a range', async () => {
  const part = path.join(dir, 'tests', 'login', '.video.mp4.part');
  await writeFile(part, 'SECRET-FRAMES');
  try {
    for (const p of ['/files/tests/login/.video.mp4.part', '/files/tests/login/%2Evideo.mp4.part']) {
      for (const headers of [{}, { range: 'bytes=0-3' }] as Record<string, string>[]) {
        const r = await get(p, headers);
        assert.equal(r.status, 404, `${p} ${JSON.stringify(headers)}`);
        assert.doesNotMatch(r.body.toString('utf8'), /SECRET/);
      }
    }
  } finally {
    await rm(part);
  }
});

test('a range of a symlink out of the dir, of a missing file and of a FIFO: 404', { timeout: 10_000 }, async () => {
  for (const p of ['/files/tests/login/leak.mp4', '/files/tests/login/missing.mp4', '/files/../outside/secret.mp4', '/files/tests/login']) {
    const r = await get(p, { range: 'bytes=0-3' });
    assert.equal(r.status, 404, p);
    assert.doesNotMatch(r.body.toString('utf8'), /SECRET/);
  }
  if (process.platform === 'win32') return;
  const fifo = path.join(dir, 'tests', 'login', 'pipe.mp4');
  execFileSync('mkfifo', [fifo]);
  try {
    assert.equal((await get('/files/tests/login/pipe.mp4', { range: 'bytes=0-3' })).status, 404);
    assert.equal((await get('/files/tests/login/pipe.mp4', { range: 'bytes=-3' })).status, 404);
  } finally {
    await rm(fifo);
  }
});

/** GET with `range` on `agent`; `meanwhile` runs once the headers are in, before the body is read. */
function getWhile(agent: Agent, rawPath: string, range: string, meanwhile: () => Promise<void>): Promise<{ res: IncomingMessage; body: Buffer; complete: boolean; reused: boolean }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: server.port, path: rawPath, agent, headers: { authorization: `Bearer ${TOKEN}`, range } }, (res) => {
      res.pause();
      meanwhile().then(() => {
        const chunks: Buffer[] = [];
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          resolve({ res, body: Buffer.concat(chunks), complete: res.complete, reused: req.reusedSocket });
        };
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', finish);
        res.on('error', () => undefined);
        res.on('close', finish);
        res.resume();
      }, reject);
    });
    req.on('error', reject);
    req.end();
  });
}

const BIG = 32 * 1024 * 1024;

test('a file that grows while a range is sent: exactly the range, and the connection stays usable', async () => {
  const file = path.join(dir, 'tests', 'login', 'growing.mp4');
  const original = Buffer.alloc(BIG, 'a');
  original.write('START', 1024);
  await writeFile(file, original);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const open = await getWhile(agent, '/files/tests/login/growing.mp4', 'bytes=1024-', () => appendFile(file, Buffer.alloc(1024 * 1024, 'b')));
    assert.equal(open.res.statusCode, 206);
    assert.equal(open.res.headers['content-range'], `bytes 1024-${BIG - 1}/${BIG}`);
    assert.equal(open.res.headers['content-length'], String(BIG - 1024));
    assert.equal(open.complete, true);
    assert.ok(open.body.equals(original.subarray(1024)), 'only the bytes there when the response started');
    const closed = await getWhile(agent, '/files/tests/login/growing.mp4', 'bytes=0-4095', () => appendFile(file, 'c'));
    assert.equal(closed.reused, true);
    assert.equal(closed.res.statusCode, 206);
    assert.ok(closed.body.equals(original.subarray(0, 4096)));
  } finally {
    agent.destroy();
    await rm(file);
  }
});

test('a file truncated while a range is sent: the connection is closed', async () => {
  const file = path.join(dir, 'tests', 'login', 'shrinking.mp4');
  await writeFile(file, Buffer.alloc(BIG, 'a'));
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const r = await getWhile(agent, '/files/tests/login/shrinking.mp4', 'bytes=16-', () => truncate(file, 0));
    assert.equal(r.res.statusCode, 206);
    assert.equal(r.res.headers['content-length'], String(BIG - 16));
    assert.equal(r.complete, false);
    assert.ok(r.body.length < BIG - 16);
  } finally {
    agent.destroy();
    await rm(file);
  }
});

/** EventsTail over the real server (global fetch with the bearer token). */
const serverGet: RangeGet = async (url, headers) => {
  const res = await fetch(`http://127.0.0.1:${server.port}${url}`, { headers: { ...headers, authorization: `Bearer ${TOKEN}` } });
  if (!res.ok && res.status !== 416) throw new Error(`${res.status}`);
  return {
    status: res.status,
    header: (name) => res.headers.get(name),
    bytes: async () => new Uint8Array(await res.arrayBuffer()),
    discard: () => void res.body?.cancel(),
  };
};

test('EventsTail follows a growing events.jsonl through the server, fetching only what was appended', async () => {
  const file = path.join(dir, 'tests', 'login', 'events.jsonl');
  const line = (i: number): string => `${JSON.stringify({ type: 'step-start', index: i, text: `step ${i} ✓ ${'x'.repeat(200)}` })}\n`;
  await writeFile(file, line(0) + line(1));
  const tail = new EventsTail('/files/tests/login/events.jsonl', serverGet);
  try {
    let s = await tail.update();
    assert.deepEqual(s.records.map((r) => (r as { index: number }).index), [0, 1]);
    const first = tail.received;
    // A line being written: not read until its newline is there.
    const third = line(2);
    await appendFile(file, third.slice(0, 50));
    s = await tail.update();
    assert.equal(s.records.length, 2);
    await appendFile(file, third.slice(50) + line(3));
    const before = tail.received;
    s = await tail.update();
    assert.deepEqual(s.records.map((r) => (r as { index: number }).index), [0, 1, 2, 3]);
    assert.equal(s.badLines, 0);
    // From the last complete line (checked to be the same) on: never the whole file again.
    assert.equal(tail.received - before, Buffer.byteLength(line(1) + third + line(3)));
    assert.ok(tail.received - first < 3 * first);
    // Nothing new: the last line only.
    const idle = tail.received;
    assert.equal((await tail.update()).records.length, 4);
    assert.equal(tail.received - idle, Buffer.byteLength(line(3)));
    // Cut and written again shorter (416), then longer with other content: read whole again.
    await writeFile(file, line(9));
    s = await tail.update();
    assert.deepEqual(s.records.map((r) => (r as { index: number }).index), [9]);
    await writeFile(file, `${JSON.stringify({ pad: 'y'.repeat(2000) })}\n${line(7)}`);
    s = await tail.update();
    assert.deepEqual(s.records.map((r) => (r as { index?: number }).index), [undefined, 7]);
  } finally {
    await rm(file);
  }
});
