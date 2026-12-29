import { rerunningSignalled } from '@apollo-run/security';

/**
 * Resource cleanup for drivers: port forwards, recordings, child processes,
 * temp files. Every resource is registered the moment it exists, so success,
 * failure and SIGINT all run the same disposers. No blind sleeps: disposers wait on real conditions.
 */
export type Disposer = () => Promise<void> | void;

export interface LeftOver { name: string; why: string }

export class CleanupStack {
  private entries: { name: string; fn: Disposer }[] = [];
  private running: Promise<Error[]> | null = null;
  private readonly underWay: string[] = [];
  private readonly failed: LeftOver[] = [];

  /** `abortOnRun` is aborted before any disposer runs, so in-flight setup stops creating resources. */
  constructor(private readonly abortOnRun?: AbortController) {}

  get size(): number { return this.entries.length; }
  names(): string[] { return this.entries.map((e) => e.name); }

  /** For a process about to exit: the disposers that failed, then those that have not finished. */
  leftOver(): LeftOver[] {
    return [...this.failed, ...[...this.underWay, ...this.names().reverse()].map((name) => ({ name, why: 'not finished' }))];
  }

  private async dispose(name: string, fn: Disposer): Promise<void> {
    this.underWay.push(name);
    try {
      await rerunningSignalled(() => fn());
    } catch (e) {
      this.failed.push({ name, why: e instanceof Error ? e.message : String(e) });
      throw e;
    } finally {
      this.underWay.splice(this.underWay.indexOf(name), 1);
    }
  }

  /** Register a disposer; returns a function that unregisters it without running it. */
  add(name: string, fn: Disposer): () => void {
    const entry = { name, fn };
    this.entries.push(entry);
    return () => { this.entries = this.entries.filter((e) => e !== entry); };
  }

  /** Run one named disposer now (if registered) and drop it. */
  async runOne(name: string): Promise<void> {
    const idx = this.entries.map((e) => e.name).lastIndexOf(name);
    if (idx < 0) return;
    const [entry] = this.entries.splice(idx, 1);
    if (entry) await this.dispose(entry.name, entry.fn);
  }

  /** Run all disposers in reverse order. Never throws; returns the errors. Concurrent calls share one run. */
  runAll(): Promise<Error[]> {
    if (this.running) return this.running;
    if (this.abortOnRun && !this.abortOnRun.signal.aborted) this.abortOnRun.abort(new Error('cleanup started'));
    this.running = (async () => {
      const errors: Error[] = [];
      while (this.entries.length > 0) {
        const entry = this.entries.pop()!;
        try {
          await this.dispose(entry.name, entry.fn);
        } catch (e) {
          errors.push(new Error(`cleanup ${entry.name}: ${e instanceof Error ? e.message : String(e)}`, { cause: e }));
        }
      }
      return errors;
    })().finally(() => { this.running = null; });
    return this.running;
  }
}

interface SignalTarget {
  on(event: 'SIGINT' | 'SIGTERM', fn: (signal: NodeJS.Signals) => void): unknown;
  off(event: 'SIGINT' | 'SIGTERM', fn: (signal: NodeJS.Signals) => void): unknown;
}

/**
 * Runs registered cleanup stacks on SIGINT/SIGTERM. A listener is installed
 * only while something is registered, so an idle process keeps Node's default
 * Ctrl-C behaviour. After cleanup, `onSignal` decides what happens next; the
 * default exits with 130 (SIGINT) or 143 (SIGTERM).
 */
export class SignalCleanup {
  private readonly stacks = new Set<CleanupStack>();
  private installed = false;
  private readonly kills = new Set<() => void>();
  private readonly tellers = new Set<() => string[]>();
  private handling: Promise<void> | null = null;
  private readonly listener = (signal: NodeJS.Signals): void => { void this.handle(signal); };

  private onSignal: (signal: NodeJS.Signals) => void;
  private deadline: number | undefined;
  private readonly again = new AbortController();
  /** Aborted by `hurry`: no driver is replaced, and one that hangs is soon given up. */
  readonly hurried: AbortSignal = this.again.signal;
  /** How long a cleanup has before a signal ends the process; undefined where the signal ends nothing. */
  get exitAfterMs(): number | undefined { return this.deadline; }

  constructor(
    private readonly target: SignalTarget = process,
    onSignal?: (signal: NodeJS.Signals) => void,
    private readonly timeoutMs = 10_000,
    /** Gets what a cleanup run by a signal could not do: nothing else would say it. */
    private readonly report: (message: string) => void = (message) => { process.stderr.write(`apollo-run: ${message}\n`); },
  ) {
    this.onSignal = onSignal ?? ((s) => process.exit(s === 'SIGINT' ? 130 : 143));
    this.deadline = onSignal ? undefined : timeoutMs;
  }

  /**
   * For a process that ends itself once it has wound down, as the MCP server does: a signal still
   * runs the cleanups, and the exit is the owner's.
   */
  leaveExitToOwner(): void {
    this.onSignal = () => {};
    this.deadline = undefined;
  }

  /** For a second signal: the process is about to end, so a cleanup stops waiting for a driver. */
  hurry(): void {
    this.again.abort(new Error('a signal asked to stop now'));
  }

  /**
   * For a process this one started and that must not outlive it: `killNow` runs `kill`, which must
   * be synchronous. Returns its removal, for once the process has exited.
   */
  atExit(kill: () => void): () => void {
    this.kills.add(kill);
    return () => { this.kills.delete(kill); };
  }

  /** `tell` lists what a release of its owner has not put back or stopped. Returns its removal. */
  tellsWhatIsLeft(tell: () => string[]): () => void {
    this.tellers.add(tell);
    return () => { this.tellers.delete(tell); };
  }

  /** For a process about to exit: what the releases under way have not put back or stopped. */
  whatIsLeft(): string[] {
    return [...this.tellers].flatMap((tell) => tell());
  }

  /** Right before the process exits: kills what a cleanup has not ended yet. It waits for nothing. */
  killNow(): void {
    for (const kill of this.kills) {
      try { kill(); } catch { /* the others must still be killed */ }
    }
    this.kills.clear();
  }

  register(stack: CleanupStack): () => void {
    this.stacks.add(stack);
    this.install();
    return () => {
      this.stacks.delete(stack);
      if (this.stacks.size === 0) this.uninstall();
    };
  }

  /** Exposed for tests and for callers that want to trigger the same path. */
  handle(signal: NodeJS.Signals): Promise<void> {
    if (this.handling) return this.handling;
    this.handling = (async () => {
      const all = Promise.all([...this.stacks].map(async (s) => {
        for (const error of await s.runAll()) this.report(error.message);
      }));
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([all, new Promise((r) => { timer = setTimeout(r, this.timeoutMs); })]);
      clearTimeout(timer);
      this.stacks.clear();
      this.uninstall();
      this.onSignal(signal);
    })().finally(() => { this.handling = null; });
    return this.handling;
  }

  private install(): void {
    if (this.installed) return;
    this.target.on('SIGINT', this.listener);
    this.target.on('SIGTERM', this.listener);
    this.installed = true;
  }

  private uninstall(): void {
    if (!this.installed) return;
    this.target.off('SIGINT', this.listener);
    this.target.off('SIGTERM', this.listener);
    this.installed = false;
  }
}

let shared: SignalCleanup | undefined;
/** Process-wide registry used by drivers unless one is injected. */
export function sharedSignalCleanup(): SignalCleanup {
  if (!shared) {
    const cleanup = new SignalCleanup();
    // However the process comes to exit (a cleanup out of time, or an owner with its own exit, as
    // the MCP server), what its drivers still run must not outlive it.
    process.on('exit', () => cleanup.killNow());
    shared = cleanup;
  }
  return shared;
}
