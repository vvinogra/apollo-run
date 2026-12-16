// The event stream (`/api/events`) a page follows, apart from the DOM so it can be tested with
// fakes. A browser opens at most six connections per host over HTTP/1.1, and an EventSource holds
// one for as long as it is open: with a stream in every tab, the sixth tab would leave every other
// request of the viewer waiting. So a tab holds its stream only while it is visible, and opens it
// again (and reloads its page) when it is shown; with Web Locks and BroadcastChannel, one visible
// tab per run holds the stream and passes its events to the others; it keeps the latest of each
// (one per run and per attempt) and hands them to a tab that starts following, which may have loaded
// its page before it could hear them. A stream the server refused or closed is opened again after a
// delay that grows, unless the progress route answers 4xx (the run or the session is gone): then
// the feed stops until the page follows the run again.
import { liveUrl, parseLiveEvent, progressUrl } from './model.js';

/** EventSource.CLOSED. */
const CLOSED = 2;
/** The stream's events the page reads. */
export const LIVE_EVENT_TYPES = ['run-updated', 'test-progress'] as const;
/** The first delay before opening a stream the server refused or closed, in ms; it doubles each time, up to MAX_REOPEN_DELAY_MS. */
export const REOPEN_DELAY_MS = 5000;
export const MAX_REOPEN_DELAY_MS = 60_000;
/** Latest events the tab with the stream keeps for a tab that starts following; past this, that tab reloads its page instead. */
export const MAX_KEPT_EVENTS = 4096;
/** The longest tab id a `hello` may carry. */
const MAX_TAB_ID = 64;

export type FeedState =
  /** Opening the stream, or waiting for the tab that holds it. */
  | 'connecting'
  | 'open'
  /** The stream dropped; EventSource opens it again by itself. */
  | 'reconnecting'
  /** Refused or closed by the server: opened again after a delay. */
  | 'offline'
  /** The tab is hidden: no stream until it is shown. */
  | 'paused'
  /** The run or the session is gone (4xx): not opened again. */
  | 'stopped';

const STATE_TEXT: Readonly<Record<FeedState, string>> = {
  connecting: 'Live',
  open: 'Live',
  reconnecting: 'Reconnecting…',
  offline: 'Offline',
  paused: 'Paused',
  stopped: 'Stopped',
};

/** The part of EventSource the feed uses. */
export interface EventSourceLike {
  readonly readyState: number;
  addEventListener(type: string, listener: (ev: MessageEvent) => void): void;
  close(): void;
}

/** The part of Document the feed uses. */
export interface VisibilityLike {
  readonly visibilityState: string;
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

/** The part of navigator.locks the feed uses. */
export interface LocksLike {
  request(name: string, options: { signal: AbortSignal }, callback: () => Promise<void>): Promise<unknown>;
}

/** The part of BroadcastChannel the feed uses. */
export interface ChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: 'message', listener: (ev: MessageEvent) => void): void;
  close(): void;
}

export interface FeedDeps {
  eventSource(url: string): EventSourceLike;
  /** The status of a GET of `url` (same origin, with the session cookie); rejects when the server cannot be reached. */
  status(url: string): Promise<number>;
  document: VisibilityLike;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** navigator.locks; with `channel`, one tab per run holds the stream. Without them each visible tab holds its own. */
  locks?: LocksLike;
  /** new BroadcastChannel(name). */
  channel?(name: string): ChannelLike;
}

export interface FeedHandlers {
  /** An event of the run's stream (its name and data), from this tab's stream or from the tab that holds it. */
  onEvent(runId: string, type: string, data: string): void;
  /** Show the feed's state (FeedState and its text). */
  onState(state: FeedState, text: string): void;
  /** Events may have been missed (the tab was hidden, the stream was gone, or stopped): load the page again. */
  onRefresh(runId: string): void;
}

interface RelayedEvent {
  type: string;
  data: string;
}

/** Messages between the tabs that follow one run. */
type Relay =
  | ({ kind: 'event' } & RelayedEvent)
  | { kind: 'state'; state: FeedState }
  /** A tab that starts following (`id`) asks the tab with the stream for its state and latest events. */
  | { kind: 'hello'; id: string }
  /** The answer to `id`'s hello: the latest event of the run and of each attempt; `refresh`: more were seen than kept. */
  | { kind: 'catch-up'; to: string; events: RelayedEvent[]; refresh: boolean };

const isState = (v: unknown): v is FeedState => typeof v === 'string' && Object.hasOwn(STATE_TEXT, v);
const isTabId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_TAB_ID;

function parseEvent(v: unknown): RelayedEvent | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const m = v as Record<string, unknown>;
  return (LIVE_EVENT_TYPES as readonly unknown[]).includes(m.type) && typeof m.data === 'string' ? { type: m.type as string, data: m.data } : undefined;
}

/** A message from another tab (anything may come on the channel), or undefined when it is not one of these. */
function parseRelay(v: unknown): Relay | undefined {
  if (typeof v !== 'object' || v === null) return undefined;
  const m = v as Record<string, unknown>;
  if (m.kind === 'hello') return isTabId(m.id) ? { kind: 'hello', id: m.id } : undefined;
  if (m.kind === 'state') return isState(m.state) ? { kind: 'state', state: m.state } : undefined;
  if (m.kind === 'event') {
    const e = parseEvent(m);
    return e && { kind: 'event', ...e };
  }
  if (m.kind === 'catch-up' && isTabId(m.to) && typeof m.refresh === 'boolean' && Array.isArray(m.events) && m.events.length <= MAX_KEPT_EVENTS) {
    const events = m.events.map(parseEvent);
    return events.every((e) => e !== undefined) ? { kind: 'catch-up', to: m.to, events, refresh: m.refresh } : undefined;
  }
  return undefined;
}

/** What a newer event of the same kind replaces: the run's state, or one attempt's counts. Undefined for an event the page would drop. */
function eventKey(type: string, data: string): string | undefined {
  const e = parseLiveEvent(type, data);
  if (!e) return undefined;
  return e.event === 'run-updated' ? e.event : `${e.event}\n${e.data.attempt}\n${e.data.testId}`;
}

let tabIds = 0;
const newTabId = (): string => `${Math.random().toString(36).slice(2, 12)}-${(++tabIds).toString(36)}`;

/** The lock and channel name for a run: per origin, so per report server. */
export const feedName = (runId: string): string => `apollo-live:${runId}`;

/** Follows at most one run's stream at a time; see the file comment. */
export class LiveFeed {
  private runId: string | undefined;
  private state: FeedState = 'stopped';
  /** Bumped whenever the stream, lock or channel is let go: callbacks of an older one do nothing. */
  private session = 0;
  private source: EventSourceLike | undefined;
  private retry: unknown;
  private delay = REOPEN_DELAY_MS;
  private channel: ChannelLike | undefined;
  private lock: AbortController | undefined;
  private release: (() => void) | undefined;
  /** This tab opens the stream itself: it has the lock, or there are no locks. */
  private holder = false;
  /** The holder's latest event per run and attempt (eventKey), for a tab that starts following. */
  private readonly latest = new Map<string, RelayedEvent>();
  /** More events were seen than `latest` keeps. */
  private overflow = false;

  constructor(private readonly deps: FeedDeps, private readonly on: FeedHandlers) {
    deps.document.addEventListener('visibilitychange', this.onVisibility);
  }

  /** The run followed (whatever the state), or undefined. */
  get following(): string | undefined {
    return this.runId;
  }

  get current(): FeedState {
    return this.state;
  }

  /**
   * Follow `runId`'s stream, keep following it (the same run: nothing happens), or (undefined) stop.
   * The same run after it stopped (4xx) is followed again: the page found it there after all.
   */
  follow(runId: string | undefined): void {
    if (runId === this.runId && this.state !== 'stopped') return;
    this.letGo();
    this.runId = runId;
    this.delay = REOPEN_DELAY_MS;
    if (runId === undefined) this.state = 'stopped';
    else this.start(runId, false);
  }

  /** Stop, and stop watching the tab's visibility. */
  dispose(): void {
    this.follow(undefined);
    this.deps.document.removeEventListener('visibilitychange', this.onVisibility);
  }

  private readonly onVisibility = (): void => {
    const runId = this.runId;
    if (runId === undefined || this.state === 'stopped') return;
    if (this.hidden()) {
      if (this.state === 'paused') return;
      this.letGo();
      this.setState('paused');
    } else if (this.state === 'paused') {
      this.delay = REOPEN_DELAY_MS;
      this.start(runId, true);
    }
  };

  private hidden(): boolean {
    return this.deps.document.visibilityState === 'hidden';
  }

  private start(runId: string, refresh: boolean): void {
    if (this.hidden()) {
      this.setState('paused');
      return;
    }
    const session = ++this.session;
    this.setState('connecting');
    if (refresh) this.on.onRefresh(runId);
    const { locks, channel } = this.deps;
    if (!locks || !channel) {
      this.holder = true;
      this.connect(session, runId);
      return;
    }
    const ch = channel(feedName(runId));
    this.channel = ch;
    const id = newTabId();
    ch.addEventListener('message', (ev) => {
      if (session === this.session) this.onRelay(session, runId, id, parseRelay(ev.data));
    });
    ch.postMessage({ kind: 'hello', id } satisfies Relay);
    const lock = new AbortController();
    this.lock = lock;
    locks
      .request(feedName(runId), { signal: lock.signal }, () => {
        if (session !== this.session) return Promise.resolve();
        return new Promise<void>((resolve) => {
          this.release = resolve;
          this.holder = true;
          this.setState('connecting');
          this.connect(session, runId);
        });
      })
      // Aborted: this tab let go before it got the lock.
      .catch(() => undefined);
  }

  private onRelay(session: number, runId: string, id: string, m: Relay | undefined): void {
    if (!m) return;
    if (this.holder) {
      if (m.kind !== 'hello') return;
      this.post({ kind: 'state', state: this.state });
      this.post({ kind: 'catch-up', to: m.id, events: [...this.latest.values()], refresh: this.overflow });
      return;
    }
    if (m.kind === 'event') this.on.onEvent(runId, m.type, m.data);
    else if (m.kind === 'state') {
      if (m.state === 'stopped') this.stop(runId);
      else this.setState(m.state);
    } else if (m.kind === 'catch-up' && m.to === id) {
      // What the holder heard before this tab listened (its page may be older): as if heard now.
      for (const e of m.events) {
        if (session !== this.session) return;
        this.on.onEvent(runId, e.type, e.data);
      }
      if (m.refresh && session === this.session) this.on.onRefresh(runId);
    }
  }

  /** Keep `type`'s latest event for a tab that starts following. */
  private keep(type: string, data: string): void {
    const key = eventKey(type, data);
    if (key === undefined) return;
    if (this.latest.has(key) || this.latest.size < MAX_KEPT_EVENTS) this.latest.set(key, { type, data });
    else this.overflow = true;
  }

  private connect(session: number, runId: string): void {
    const source = this.deps.eventSource(liveUrl(runId));
    this.source = source;
    for (const type of LIVE_EVENT_TYPES) {
      source.addEventListener(type, (ev) => {
        if (session !== this.session || typeof ev.data !== 'string') return;
        this.keep(type, ev.data);
        this.post({ kind: 'event', type, data: ev.data });
        this.on.onEvent(runId, type, ev.data);
      });
    }
    source.addEventListener('open', () => {
      if (session !== this.session) return;
      this.delay = REOPEN_DELAY_MS;
      this.setState('open');
    });
    source.addEventListener('error', () => {
      if (session !== this.session) return;
      if (source.readyState !== CLOSED) {
        this.setState('reconnecting');
        return;
      }
      // Refused (503: too many streams) or ended for good: ask the progress route why first.
      source.close();
      this.source = undefined;
      this.setState('offline');
      void this.afterClosed(session, runId);
    });
  }

  private async afterClosed(session: number, runId: string): Promise<void> {
    let status: number | undefined;
    try {
      status = await this.deps.status(progressUrl(runId));
    } catch {
      // Not reachable now: try again later.
    }
    if (session !== this.session) return;
    if (status !== undefined && status >= 400 && status < 500) {
      this.stop(runId);
      return;
    }
    const delay = this.delay;
    this.delay = Math.min(this.delay * 2, MAX_REOPEN_DELAY_MS);
    this.retry = this.deps.setTimeout(() => {
      this.retry = undefined;
      if (session !== this.session) return;
      this.setState('connecting');
      this.on.onRefresh(runId);
      this.connect(session, runId);
    }, delay);
  }

  /** The run or the session is gone: tell the other tabs, let go, and have the page show why. */
  private stop(runId: string): void {
    if (this.holder) this.post({ kind: 'state', state: 'stopped' });
    this.letGo();
    this.setState('stopped');
    this.on.onRefresh(runId);
  }

  private setState(state: FeedState): void {
    this.state = state;
    // The other tabs show the holder's state; it pausing is not theirs to show (one of them takes over).
    if (this.holder && state !== 'paused') this.post({ kind: 'state', state });
    this.on.onState(state, STATE_TEXT[state]);
  }

  private post(m: Relay): void {
    if (this.holder) this.channel?.postMessage(m);
  }

  /** Close the stream, cancel a reopen, give the lock back (or stop waiting for it) and close the channel. */
  private letGo(): void {
    this.session++;
    this.source?.close();
    this.source = undefined;
    if (this.retry !== undefined) this.deps.clearTimeout(this.retry);
    this.retry = undefined;
    this.lock?.abort();
    this.lock = undefined;
    this.release?.();
    this.release = undefined;
    this.channel?.close();
    this.channel = undefined;
    this.holder = false;
    this.latest.clear();
    this.overflow = false;
  }
}
