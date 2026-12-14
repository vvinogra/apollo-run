// LiveFeed (the page's event stream) with stand-ins for EventSource, the document's visibility,
// timers, the progress route, Web Locks and BroadcastChannel: one stream per run, none while the
// tab is hidden, given up on 4xx until followed again, one tab per run holding it, and a tab that
// starts following caught up by the holder.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  LiveFeed,
  MAX_KEPT_EVENTS,
  MAX_REOPEN_DELAY_MS,
  REOPEN_DELAY_MS,
  feedName,
  type ChannelLike,
  type EventSourceLike,
  type FeedDeps,
  type FeedState,
  type LocksLike,
} from './app/live-feed.js';

class FakeSource implements EventSourceLike {
  readyState = 0;
  closed = false;
  private readonly listeners = new Map<string, ((ev: MessageEvent) => void)[]>();
  constructor(readonly url: string) {}
  addEventListener(type: string, listener: (ev: MessageEvent) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  close(): void {
    this.closed = true;
    this.readyState = 2;
  }
  emit(type: string, data?: string): void {
    for (const l of this.listeners.get(type) ?? []) l({ data } as MessageEvent);
  }
  opened(): void {
    this.readyState = 1;
    this.emit('open');
  }
  /** EventSource reconnecting by itself (readyState CONNECTING), or giving up (CLOSED: a 503, a 401...). */
  error(closed: boolean): void {
    this.readyState = closed ? 2 : 0;
    this.emit('error');
  }
}

class FakeDocument {
  visibilityState = 'visible';
  private readonly listeners = new Set<() => void>();
  addEventListener(_type: 'visibilitychange', l: () => void): void {
    this.listeners.add(l);
  }
  removeEventListener(_type: 'visibilitychange', l: () => void): void {
    this.listeners.delete(l);
  }
  set(state: 'visible' | 'hidden'): void {
    this.visibilityState = state;
    for (const l of [...this.listeners]) l();
  }
}

/** Web Locks for several tabs: exclusive, granted in order, a waiting request can be aborted. */
class FakeLocks implements LocksLike {
  private readonly held = new Set<string>();
  private readonly queue: { name: string; grant: () => void }[] = [];
  request(name: string, options: { signal: AbortSignal }, callback: () => Promise<void>): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        this.held.add(name);
        void callback().then(() => {
          this.held.delete(name);
          resolve(undefined);
          const next = this.queue.findIndex((q) => q.name === name);
          if (next !== -1) this.queue.splice(next, 1)[0]!.grant();
        });
      };
      if (!this.held.has(name)) {
        grant();
        return;
      }
      const entry = { name, grant };
      this.queue.push(entry);
      options.signal.addEventListener('abort', () => {
        const i = this.queue.indexOf(entry);
        if (i === -1) return;
        this.queue.splice(i, 1);
        reject(new Error('AbortError'));
      });
    });
  }
}

/** BroadcastChannel for several tabs: a message reaches every other open channel of its name, a moment later. */
class FakeBus {
  private readonly open = new Set<{ name: string; deliver: (data: unknown) => void }>();
  channel = (name: string): ChannelLike => {
    const listeners: ((ev: MessageEvent) => void)[] = [];
    const me = { name, deliver: (data: unknown) => listeners.forEach((l) => l({ data } as MessageEvent)) };
    this.open.add(me);
    return {
      postMessage: (data: unknown) => {
        const copy: unknown = structuredClone(data);
        for (const other of this.open) if (other !== me && other.name === name) queueMicrotask(() => this.open.has(other) && other.deliver(copy));
      },
      addEventListener: (_type: 'message', l: (ev: MessageEvent) => void) => void listeners.push(l),
      close: () => void this.open.delete(me),
    };
  };
}

/** One tab: its feed, what it opened, what the page was told. */
class Tab {
  readonly sources: FakeSource[] = [];
  readonly doc = new FakeDocument();
  readonly timers = new Map<number, { fn: () => void; ms: number }>();
  readonly events: string[] = [];
  readonly states: FeedState[] = [];
  refreshes = 0;
  /** The progress route's answer: a status, or 'down' (fetch rejects). */
  progress: number | 'down' = 200;
  probes: string[] = [];
  readonly feed: LiveFeed;
  private nextTimer = 1;

  constructor(shared: { locks?: LocksLike; bus?: FakeBus } = {}) {
    const deps: FeedDeps = {
      eventSource: (url) => {
        const s = new FakeSource(url);
        this.sources.push(s);
        return s;
      },
      status: async (url) => {
        this.probes.push(url);
        if (this.progress === 'down') throw new TypeError('Failed to fetch');
        return this.progress;
      },
      document: this.doc,
      setTimeout: (fn, ms) => {
        const id = this.nextTimer++;
        this.timers.set(id, { fn, ms });
        return id;
      },
      clearTimeout: (id) => void this.timers.delete(id as number),
      ...(shared.locks && shared.bus ? { locks: shared.locks, channel: shared.bus.channel } : {}),
    };
    this.feed = new LiveFeed(deps, {
      onEvent: (runId, type, data) => this.events.push(`${runId} ${type} ${data}`),
      onState: (state) => this.states.push(state),
      onRefresh: () => this.refreshes++,
    });
  }

  /** The streams not closed. */
  get open(): FakeSource[] {
    return this.sources.filter((s) => !s.closed);
  }

  get last(): FakeSource {
    return this.sources[this.sources.length - 1]!;
  }

  get state(): FeedState {
    return this.feed.current;
  }

  /** Run the pending timers (the reopen delay); their delays. */
  fire(): number[] {
    const due = [...this.timers.values()];
    this.timers.clear();
    for (const t of due) t.fn();
    return due.map((t) => t.ms);
  }
}

const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

test('one stream per followed run: events go to the page; the same run again changes nothing; another run or none closes it', () => {
  const tab = new Tab();
  tab.feed.follow('nightly');
  assert.equal(tab.sources.length, 1);
  assert.equal(tab.last.url, '/api/events?run=nightly');
  assert.equal(tab.state, 'connecting');
  tab.last.opened();
  assert.equal(tab.state, 'open');
  tab.last.emit('test-progress', '{"testId":"login","attempt":1}');
  tab.last.emit('run-updated', '{"complete":false}');
  tab.last.emit('message', 'ignored');
  assert.deepEqual(tab.events, ['nightly test-progress {"testId":"login","attempt":1}', 'nightly run-updated {"complete":false}']);
  tab.feed.follow('nightly');
  assert.equal(tab.sources.length, 1);
  const first = tab.last;
  tab.feed.follow('.');
  assert.ok(first.closed);
  assert.equal(tab.last.url, '/api/events?run=.');
  // An event the closed stream still delivers is not the page's any more.
  first.emit('test-progress', '{"late":true}');
  assert.equal(tab.events.length, 2);
  tab.feed.follow(undefined);
  assert.equal(tab.open.length, 0);
  assert.equal(tab.state, 'stopped');
});

test('a hidden tab holds no stream; shown again, it opens one and reloads the page', () => {
  const tab = new Tab();
  tab.feed.follow('nightly');
  tab.last.opened();
  tab.doc.set('hidden');
  assert.equal(tab.open.length, 0);
  assert.equal(tab.state, 'paused');
  tab.doc.set('hidden');
  assert.equal(tab.sources.length, 1);
  tab.doc.set('visible');
  assert.equal(tab.open.length, 1);
  assert.equal(tab.sources.length, 2);
  assert.equal(tab.refreshes, 1);
  assert.equal(tab.state, 'connecting');
  // Following starts paused in a tab that is hidden already, and a reopen waiting is dropped on hide.
  const bg = new Tab();
  bg.doc.visibilityState = 'hidden';
  bg.feed.follow('nightly');
  assert.equal(bg.sources.length, 0);
  assert.equal(bg.state, 'paused');
  bg.doc.set('visible');
  assert.equal(bg.open.length, 1);
  // Not following: visibility does nothing.
  const idle = new Tab();
  idle.doc.set('hidden');
  idle.doc.set('visible');
  assert.equal(idle.sources.length, 0);
  // dispose() stops listening.
  tab.feed.dispose();
  tab.doc.set('hidden');
  tab.doc.set('visible');
  assert.equal(tab.sources.length, 2);
  assert.equal(tab.open.length, 0);
});

test('a stream the server closed: the progress route is asked first; 4xx stops for good, anything else reopens after a growing delay', async () => {
  const tab = new Tab();
  tab.feed.follow('nightly');
  // EventSource reconnecting by itself: nothing to do but say so.
  tab.last.error(false);
  assert.equal(tab.state, 'reconnecting');
  assert.equal(tab.probes.length, 0);
  // Refused (503: too many streams): the run is still there, so try again later, longer each time.
  const delays: number[] = [];
  for (let i = 0; i < 6; i++) {
    tab.last.error(true);
    assert.equal(tab.state, 'offline');
    await flush();
    delays.push(...tab.fire());
  }
  assert.deepEqual(delays, [REOPEN_DELAY_MS, 10_000, 20_000, 40_000, MAX_REOPEN_DELAY_MS, MAX_REOPEN_DELAY_MS]);
  assert.equal(tab.probes.length, 6);
  assert.deepEqual(new Set(tab.probes), new Set(['/api/progress?run=nightly']));
  assert.equal(tab.sources.length, 7);
  assert.equal(tab.refreshes, 6);
  // A stream that opens resets the delay.
  tab.last.opened();
  tab.last.error(true);
  await flush();
  assert.deepEqual(tab.fire(), [REOPEN_DELAY_MS]);
  // The server cannot be reached: tried again too.
  tab.progress = 'down';
  tab.last.error(true);
  await flush();
  assert.equal(tab.timers.size, 1);
  tab.fire();
  // The run or the session is gone: stop, show why, and do not come back.
  for (const status of [404, 401, 403]) {
    const t = new Tab();
    t.progress = status;
    t.feed.follow('gone');
    t.last.error(true);
    await flush();
    assert.equal(t.state, 'stopped', String(status));
    assert.equal(t.timers.size, 0);
    assert.equal(t.open.length, 0);
    assert.equal(t.refreshes, 1);
    // Stopped, visibility does nothing.
    t.doc.set('hidden');
    t.doc.set('visible');
    assert.equal(t.sources.length, 1);
    assert.equal(t.state, 'stopped');
    // The page loaded again and found the run after all: following it again opens a stream, with
    // the shortest delay again.
    t.progress = 200;
    t.feed.follow('gone');
    assert.equal(t.sources.length, 2);
    assert.equal(t.open.length, 1);
    assert.equal(t.state, 'connecting');
    t.last.error(true);
    await flush();
    assert.deepEqual(t.fire(), [REOPEN_DELAY_MS]);
    // Following: the same run again changes nothing; another run is followed afresh.
    t.feed.follow('gone');
    assert.equal(t.sources.length, 3);
    t.feed.follow('other');
    assert.equal(t.open.length, 1);
    assert.equal(t.last.url, '/api/events?run=other');
  }
});

test('a reopen pending when the tab is hidden or the run changes is dropped', async () => {
  const tab = new Tab();
  tab.feed.follow('nightly');
  tab.last.error(true);
  await flush();
  assert.equal(tab.timers.size, 1);
  tab.doc.set('hidden');
  assert.equal(tab.timers.size, 0);
  tab.doc.set('visible');
  assert.equal(tab.open.length, 1);
  tab.last.error(true);
  tab.feed.follow('other');
  await flush();
  // The probe for the old run came back after the switch: no timer for it.
  assert.equal(tab.timers.size, 0);
  assert.equal(tab.open.length, 1);
  assert.equal(tab.last.url, '/api/events?run=other');
});

test('with Web Locks, one tab per run holds the stream and passes its events and state on; another takes over when it is hidden', async () => {
  const shared = { locks: new FakeLocks(), bus: new FakeBus() };
  const a = new Tab(shared);
  const b = new Tab(shared);
  const c = new Tab(shared);
  a.feed.follow('nightly');
  await flush();
  b.feed.follow('nightly');
  c.feed.follow('.');
  await flush();
  assert.equal(a.open.length, 1);
  assert.equal(b.sources.length, 0, 'b waits for the lock');
  assert.equal(c.open.length, 1, 'another run has its own stream');
  a.last.opened();
  await flush();
  assert.equal(b.state, 'open');
  a.last.emit('test-progress', '{"testId":"login","attempt":1}');
  await flush();
  assert.deepEqual(b.events, ['nightly test-progress {"testId":"login","attempt":1}']);
  assert.deepEqual(c.events, []);
  // A tab that joins later learns the holder's state.
  const d = new Tab(shared);
  d.feed.follow('nightly');
  await flush();
  assert.equal(d.state, 'open');
  // The holder's tab is hidden: it lets go, and the next tab opens the stream.
  a.doc.set('hidden');
  await flush();
  assert.equal(a.open.length, 0);
  assert.equal(b.open.length, 1);
  assert.equal(d.sources.length, 0);
  b.last.opened();
  b.last.emit('run-updated', '{"complete":false}');
  await flush();
  assert.equal(d.events.at(-1), 'nightly run-updated {"complete":false}');
  assert.equal(a.events.length, 1, 'a hidden tab gets nothing');
  // a shown again waits behind the others; d leaving gives up its place in line.
  a.doc.set('visible');
  d.feed.follow(undefined);
  await flush();
  b.feed.follow(undefined);
  await flush();
  assert.equal(d.sources.length, 0);
  assert.equal(a.open.length, 1);
  // The holder finds the run gone: every tab stops.
  const e = new Tab(shared);
  e.feed.follow('nightly');
  await flush();
  a.progress = 404;
  a.last.error(true);
  await flush();
  await flush();
  assert.equal(a.state, 'stopped');
  assert.equal(e.state, 'stopped');
  assert.equal(e.sources.length, 0);
  assert.equal(e.refreshes, 1);
});

const progressData = (testId: string, attempt: number, steps: number): string => JSON.stringify({ testId, attempt, steps, lastStatus: 'passed', result: null });

test('a tab that starts following after its page loaded is caught up: the holder hands it the latest event of the run and of each attempt', async () => {
  const shared = { locks: new FakeLocks(), bus: new FakeBus() };
  const a = new Tab(shared);
  const b = new Tab(shared);
  a.feed.follow('nightly');
  await flush();
  b.feed.follow('nightly');
  await flush();
  a.last.opened();
  // Before c listens (its page was loaded from /api/progress a moment before): several changes of
  // one attempt, one of another, the run's state, and an event the page would drop.
  a.last.emit('run-updated', '{"complete":false,"unfinished":false}');
  a.last.emit('test-progress', progressData('login', 1, 1));
  a.last.emit('test-progress', progressData('login', 1, 2));
  a.last.emit('test-progress', progressData('auth/signup[0]', 2, 1));
  a.last.emit('test-progress', '{"not":"an event"}');
  await flush();
  const bSaw = b.events.length;
  const c = new Tab(shared);
  c.feed.follow('nightly');
  await flush();
  await flush();
  assert.equal(c.state, 'open');
  assert.deepEqual(c.events, [
    'nightly run-updated {"complete":false,"unfinished":false}',
    `nightly test-progress ${progressData('login', 1, 2)}`,
    `nightly test-progress ${progressData('auth/signup[0]', 2, 1)}`,
  ]);
  assert.equal(c.refreshes, 0);
  assert.equal(c.sources.length, 0, 'c holds no stream');
  // Only the tab that asked is caught up; what comes next reaches everyone once.
  assert.equal(b.events.length, bSaw);
  a.last.emit('test-progress', progressData('login', 1, 3));
  await flush();
  assert.equal(b.events.at(-1), c.events.at(-1));
  assert.equal(c.events.length, 4);
  // A new holder starts with nothing kept: its own stream begins with the whole state.
  a.doc.set('hidden');
  await flush();
  assert.equal(b.open.length, 1);
  const d = new Tab(shared);
  d.feed.follow('nightly');
  await flush();
  await flush();
  assert.deepEqual(d.events, []);
});

test('a holder that saw more attempts than it keeps has a tab that starts following load its page instead', async () => {
  const shared = { locks: new FakeLocks(), bus: new FakeBus() };
  const a = new Tab(shared);
  a.feed.follow('big');
  await flush();
  a.last.opened();
  for (let i = 0; i <= MAX_KEPT_EVENTS; i++) a.last.emit('test-progress', progressData(`t${i}`, 1, 1));
  const b = new Tab(shared);
  b.feed.follow('big');
  await flush();
  await flush();
  assert.equal(b.events.length, MAX_KEPT_EVENTS);
  assert.equal(b.refreshes, 1);
});

test('messages on the channel that are not the feed\'s are dropped, by the holder and by the others', async () => {
  const shared = { locks: new FakeLocks(), bus: new FakeBus() };
  const a = new Tab(shared);
  const b = new Tab(shared);
  a.feed.follow('nightly');
  await flush();
  b.feed.follow('nightly');
  await flush();
  a.last.opened();
  await flush();
  const states = [a.states.length, b.states.length];
  const other = shared.bus.channel(feedName('nightly'));
  const junk: unknown[] = [
    null, 'hello', 42, [], { kind: 'hello' }, { kind: 'hello', id: '' }, { kind: 'hello', id: 'x'.repeat(65) }, { kind: 'hello', id: 7 },
    { kind: 'state', state: 'gone' }, { kind: 'state', state: 'toString' }, { kind: 'state' },
    { kind: 'event', type: 'message', data: '{}' }, { kind: 'event', type: 'test-progress', data: 5 }, { kind: 'event', type: '__proto__', data: '{}' },
    { kind: 'catch-up', to: 'someone', events: 'all', refresh: false },
    { kind: 'catch-up', to: 'someone', events: [{ type: 'other', data: '{}' }], refresh: false },
    { kind: 'catch-up', to: 'someone', events: [], refresh: 'yes' },
    { kind: 'catch-up', to: 'someone', events: Array(MAX_KEPT_EVENTS + 1).fill({ type: 'run-updated', data: '{}' }), refresh: false },
    { kind: 'unknown' },
  ];
  for (const m of junk) other.postMessage(m);
  await flush();
  assert.deepEqual(b.events, []);
  assert.deepEqual([a.states.length, b.states.length], states, 'no state change');
  assert.deepEqual([a.state, b.state], ['open', 'open']);
  assert.equal(a.refreshes + b.refreshes, 0);
  // A catch-up for another tab is not this one's either, however well formed.
  other.postMessage({ kind: 'catch-up', to: 'someone', events: [{ type: 'run-updated', data: '{"complete":false}' }], refresh: true });
  await flush();
  assert.deepEqual(b.events, []);
  assert.equal(b.refreshes, 0);
  // What the feed sends still goes through.
  other.postMessage({ kind: 'event', type: 'run-updated', data: '{"complete":false}' });
  await flush();
  assert.deepEqual(b.events, ['nightly run-updated {"complete":false}']);
  other.close();
});
