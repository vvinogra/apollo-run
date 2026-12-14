// When the page loads its view again, apart from the DOM so it can be tested with fake timers: soon
// after live events (once for events that come close together), later after a load the server
// could not answer for now (busy or not reachable; longer each time), and, while the tab is
// visible, every RECHECK_MS for a run that stopped writing (unfinished), which may be written to
// again. main.ts does the loading; LiveFeed follows the stream.
import type { VisibilityLike } from './live-feed.js';

/** Events that arrive within this many ms make one load. */
export const REFRESH_DELAY_MS = 200;
/** The first wait before loading again after a load the server could not answer, in ms; it doubles each time, up to MAX_RETRY_DELAY_MS. */
export const RETRY_DELAY_MS = 2000;
export const MAX_RETRY_DELAY_MS = 30_000;
/** How often an unfinished run's page asks the server again whether it is still unfinished, while the tab is visible. */
export const RECHECK_MS = 60_000;

export interface RefreshDeps {
  document: VisibilityLike;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface RefreshHandlers {
  /** Load the current view again, keeping what it shows until the new one is there. */
  load(): void;
  /** The unfinished run `runId` is about to be loaded again: drop what was fetched of its progress. */
  recheck(runId: string): void;
}

/** What the page shows after a load failed. */
export type FailedView =
  /** The view shown already stays; a load comes after `retryInMs`. */
  | { show: 'keep'; retryInMs: number }
  /** A message that the server is busy or not reachable; a load comes after `retryInMs`. */
  | { show: 'retrying'; retryInMs: number }
  /** The error: not tried again. */
  | { show: 'error' };

export class RefreshController {
  /** The load to come: soon (events) or a retry. */
  private timer: unknown;
  private timerIsRetry = false;
  private retryDelay = RETRY_DELAY_MS;
  /** The view shown was loaded from the server (not a message about an error). */
  private showing = false;
  /** The unfinished run the view shows, rechecked while the tab is visible. */
  private unfinished: string | undefined;
  private recheckTimer: unknown;

  constructor(private readonly deps: RefreshDeps, private readonly on: RefreshHandlers) {
    deps.document.addEventListener('visibilitychange', this.onVisibility);
  }

  /** Load again after `delay` ms, unless a load is due already (events close together make one). */
  soon(delay = REFRESH_DELAY_MS): void {
    if (this.timer !== undefined) return;
    this.later(delay, false);
  }

  /**
   * A view was loaded and shown: retries start over from RETRY_DELAY_MS, and one still due is
   * dropped (a load for events is not). `unfinished`: the run it shows stopped writing; while the
   * tab is visible it is loaded again every RECHECK_MS, and at once when the tab is shown again.
   */
  loaded(unfinished?: string): void {
    this.showing = true;
    this.retryDelay = RETRY_DELAY_MS;
    if (this.timerIsRetry) this.cancel();
    if (unfinished === this.unfinished && (this.recheckTimer !== undefined || this.hidden())) return;
    this.stopRecheck();
    this.unfinished = unfinished;
    this.armRecheck();
  }

  /**
   * A load failed. `transient` (busy, not reachable): load again later, waiting longer each time;
   * a refresh of a view shown already keeps it meanwhile (and its stream), anything else says it
   * is retrying. Otherwise the error is shown and nothing is tried again.
   */
  failed(transient: boolean, refresh: boolean): FailedView {
    if (!transient) {
      this.showing = false;
      this.retryDelay = RETRY_DELAY_MS;
      this.cancel();
      this.stopRecheck();
      this.unfinished = undefined;
      return { show: 'error' };
    }
    const retryInMs = this.retryDelay;
    this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_DELAY_MS);
    // A load for events due sooner would ask the busy server again at once: the retry replaces it.
    this.cancel();
    this.later(retryInMs, true);
    if (refresh && this.showing) return { show: 'keep', retryInMs };
    this.showing = false;
    return { show: 'retrying', retryInMs };
  }

  /** Stop every timer and stop watching the tab's visibility. */
  dispose(): void {
    this.cancel();
    this.stopRecheck();
    this.unfinished = undefined;
    this.deps.document.removeEventListener('visibilitychange', this.onVisibility);
  }

  private readonly onVisibility = (): void => {
    if (this.unfinished === undefined) return;
    if (this.hidden()) {
      this.stopRecheck();
    } else if (this.recheckTimer === undefined) {
      // Shown again: it may have been written to while hidden.
      this.recheckNow();
    }
  };

  private hidden(): boolean {
    return this.deps.document.visibilityState === 'hidden';
  }

  private later(delay: number, retry: boolean): void {
    this.timerIsRetry = retry;
    this.timer = this.deps.setTimeout(() => {
      this.timer = undefined;
      this.timerIsRetry = false;
      this.on.load();
    }, delay);
  }

  private cancel(): void {
    if (this.timer !== undefined) this.deps.clearTimeout(this.timer);
    this.timer = undefined;
    this.timerIsRetry = false;
  }

  private armRecheck(): void {
    if (this.unfinished === undefined || this.hidden()) return;
    this.recheckTimer = this.deps.setTimeout(() => {
      this.recheckTimer = undefined;
      this.recheckNow();
    }, RECHECK_MS);
  }

  private recheckNow(): void {
    const runId = this.unfinished;
    if (runId === undefined) return;
    this.on.recheck(runId);
    this.soon(0);
    // Armed again by loaded() once the view is there; a load that fails is retried until it is.
  }

  private stopRecheck(): void {
    if (this.recheckTimer !== undefined) this.deps.clearTimeout(this.recheckTimer);
    this.recheckTimer = undefined;
  }
}
