// LiveHub with stand-in trackers whose looks wait for the test, and stand-in responses: how many
// looks run at once, what joins a look in flight, when a watcher goes, and a client that stops
// reading.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import type { LiveEvent, RunProgress } from './app/model.js';
import { LiveHub, MAX_QUEUED_BYTES, MAX_WAITING_LOOKS, liveOptions, type LiveOptions, type NewTracker } from './live.js';

/** A ServerResponse as far as LiveHub uses it. `stuck`: the client reads nothing, so every byte stays queued. */
class FakeRes extends EventEmitter {
  status = 0;
  text = '';
  destroyed = false;
  writableEnded = false;
  writableLength = 0;
  constructor(private readonly stuck = false) {
    super();
  }
  writeHead(status: number): this {
    this.status = status;
    return this;
  }
  write(chunk: string): boolean {
    this.text += chunk;
    if (this.stuck) this.writableLength += Buffer.byteLength(chunk);
    return !this.stuck;
  }
  end(body?: string): void {
    if (body) this.text += body;
    this.writableEnded = true;
  }
  /** Also what the client going away looks like: `close`, a moment later (as http does). */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    setImmediate(() => this.emit('close'));
  }
}

const req = (): IncomingMessage => ({ socket: { destroyed: false, setNoDelay: () => undefined } }) as unknown as IncomingMessage;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(pred: () => boolean, what: string, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(2);
  }
}

const RUN_UPDATED: LiveEvent = { event: 'run-updated', data: { complete: false, unfinished: false } };
const EMPTY: RunProgress = { complete: false, unfinished: false, tests: [] };

/**
 * Trackers whose looks wait while the gate is shut, counting the looks started and how many run at
 * once (over all runs, and for one run).
 */
class Gate {
  started = 0;
  running = 0;
  peak = 0;
  peakPerRun = 0;
  private readonly perRun = new Map<string, number>();
  private shut = true;
  private waiting: (() => void)[] = [];
  /** What a client that joins gets first. */
  events: LiveEvent[] = [RUN_UPDATED];

  readonly newTracker: NewTracker = (parts) => {
    const run = parts[0] ?? '.';
    return {
      poll: async () => {
        this.started++;
        this.running++;
        this.peak = Math.max(this.peak, this.running);
        this.perRun.set(run, (this.perRun.get(run) ?? 0) + 1);
        this.peakPerRun = Math.max(this.peakPerRun, this.perRun.get(run)!);
        if (this.shut) await new Promise<void>((r) => this.waiting.push(r));
        this.running--;
        this.perRun.set(run, this.perRun.get(run)! - 1);
        return [];
      },
      events: () => this.events,
      snapshot: () => EMPTY,
    };
  };

  open(): void {
    this.shut = false;
    for (const w of this.waiting.splice(0)) w();
  }

  close(): void {
    this.shut = true;
  }
}

function hub(gate: Gate, opts: LiveOptions = {}): LiveHub {
  return new LiveHub('/nowhere', liveOptions({ pollMs: 10, ...opts }), gate.newTracker);
}

function connect(h: LiveHub, runId: string, res = new FakeRes()): FakeRes {
  h.open(req(), res as unknown as ServerResponse, runId, [runId]);
  return res;
}

test('clients that connect and leave while a look runs join that look: 30 cycles at maxClients 2 make one look', async () => {
  const gate = new Gate();
  const h = hub(gate, { maxClients: 2 });
  try {
    for (let i = 0; i < 30; i++) {
      const res = connect(h, 'r');
      assert.equal(res.status, 200);
      await until(() => gate.started >= 1, 'the look to start');
      res.destroy();
      await until(() => h.streams === 0, 'the client to go');
      // Orphaned, not removed: its look is in flight.
      assert.equal(h.watching, 1);
    }
    assert.equal(gate.started, 1);
    assert.equal(gate.peak, 1);
    // The look ends with no client: the watcher goes, and nothing polls on.
    gate.open();
    await until(() => h.watching === 0, 'the orphaned watcher to go');
    await sleep(50);
    assert.equal(gate.started, 1);
  } finally {
    h.close();
  }
});

test('30 parallel progress requests for one run share one look; over 40 runs at most maxPolls look at once, the rest wait or are refused', async () => {
  const gate = new Gate();
  const h = hub(gate);
  try {
    const same = Array.from({ length: 30 }, () => h.progress('r', ['r']));
    await sleep(10);
    assert.equal(gate.started, 1);
    gate.open();
    assert.deepEqual(await Promise.all(same), Array(30).fill(EMPTY));
    assert.equal(gate.started, 1);
    assert.equal(h.watching, 0, 'a look for /api/progress alone leaves no watcher behind');

    gate.close();
    gate.started = 0;
    const many = Array.from({ length: 40 }, (_, i) => h.progress(`r${i}`, [`r${i}`]));
    await sleep(10);
    assert.equal(gate.started, 4);
    assert.equal(h.polls, 4);
    gate.open();
    const results = await Promise.all(many);
    // 4 looked at once, MAX_WAITING_LOOKS waited, the rest were refused (503).
    assert.equal(results.filter((r) => r === undefined).length, 40 - 4 - MAX_WAITING_LOOKS);
    assert.equal(gate.started, 4 + MAX_WAITING_LOOKS);
    assert.equal(gate.peak, 4);
    assert.equal(gate.peakPerRun, 1);
  } finally {
    h.close();
  }
});

test('maxPolls bounds the looks of streams too; a stream and a progress request for one run share its look', async () => {
  const gate = new Gate();
  const h = hub(gate, { maxPolls: 2, maxClients: 10 });
  const clients: FakeRes[] = [];
  try {
    for (let i = 0; i < 6; i++) clients.push(connect(h, `r${i}`));
    await sleep(20);
    assert.equal(gate.started, 2);
    const p = h.progress('r0', ['r0']);
    await sleep(10);
    assert.equal(gate.started, 2, 'r0\'s look is shared');
    gate.open();
    assert.deepEqual(await p, EMPTY);
    await until(() => clients.every((c) => c.text.includes('event: run-updated')), 'every stream primed');
    assert.equal(gate.peak, 2);
    assert.equal(gate.peakPerRun, 1);
  } finally {
    for (const c of clients) c.destroy();
    h.close();
  }
});

test('the watcher goes with its last client; looks stop', async () => {
  const gate = new Gate();
  gate.open();
  const h = hub(gate);
  try {
    const a = connect(h, 'r');
    await until(() => a.text.includes('event: run-updated'), 'a primed');
    const b = connect(h, 'r');
    await until(() => b.text.includes('event: run-updated'), 'b primed');
    assert.deepEqual([h.streams, h.watching], [2, 1]);
    a.destroy();
    await until(() => h.streams === 1, 'a gone');
    assert.equal(h.watching, 1);
    b.destroy();
    await until(() => h.streams === 0 && h.watching === 0, 'the watcher gone');
    const looks = gate.started;
    await sleep(60);
    assert.equal(gate.started, looks, 'no look after the last client left');
  } finally {
    h.close();
  }
});

test('a client that stops reading is cut off past MAX_QUEUED_BYTES; the others on its run stay', async () => {
  const gate = new Gate();
  const big: LiveEvent = { event: 'test-progress', data: { testId: 'x'.repeat(MAX_QUEUED_BYTES + 1), attempt: 1, steps: 0, lastStatus: null, result: null } };
  gate.events = [RUN_UPDATED, big];
  const h = hub(gate);
  try {
    const stuck = connect(h, 'r', new FakeRes(true));
    const reader = connect(h, 'r');
    gate.open();
    await until(() => stuck.destroyed, 'the stuck client cut off');
    await until(() => h.streams === 1, 'the stuck client dropped');
    assert.ok(!reader.destroyed);
    assert.ok(reader.text.includes('event: test-progress'));
    assert.equal(h.watching, 1);
    reader.destroy();
    await until(() => h.watching === 0, 'the watcher gone');
  } finally {
    h.close();
  }
});

test('one more stream than maxClients is answered 503; close() ends the streams and refuses progress', async () => {
  const gate = new Gate();
  gate.open();
  const h = hub(gate, { maxClients: 1 });
  const a = connect(h, 'r');
  const b = connect(h, 'r');
  assert.equal(b.status, 503);
  assert.match(b.text, /too many live streams/);
  await until(() => a.text.includes('event: run-updated'), 'a primed');
  h.close();
  assert.ok(a.writableEnded);
  assert.equal(h.streams, 0);
  assert.equal(h.watching, 0);
  assert.equal(await h.progress('r', ['r']), undefined);
});
