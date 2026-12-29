import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** True when stdout or stderr was cut at `maxOutputBytes`. */
  truncated?: boolean;
  /** True when the process was killed because `timeoutMs` elapsed. */
  timedOut?: boolean;
  /** The signal that ended the process, if any. */
  signal?: NodeJS.Signals | null;
}
export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Aborting kills the whole process tree and rejects with an AbortError. */
  signal?: AbortSignal;
  /** Kills the whole process tree and resolves with `timedOut: true`. */
  timeoutMs?: number;
  input?: string;
  /** Cap captured output so a chatty process cannot exhaust memory. */
  maxOutputBytes?: number;
  /**
   * After a timeout or abort, how long the tree gets to exit on SIGTERM before
   * it is sent SIGKILL (default 2000 ms). POSIX only; Windows kills at once.
   */
  killGraceMs?: number;
  /**
   * `runChecked` only: applied to the command line and stderr it puts in its
   * error message, e.g. `createRedactor(secrets)` so `input text <password>`
   * does not reach logs. Without it each argument is cut to 200 characters.
   */
  redactor?: (text: string) => string;
}

const DEFAULT_MAX_OUTPUT = 16 * 1024 * 1024;

/** Collects at most `max` bytes, then drops the rest. */
class CappedBuffer {
  private chunks: Buffer[] = [];
  private size = 0;
  truncated = false;
  constructor(private readonly max: number) {}
  push(d: Buffer): void {
    const room = this.max - this.size;
    if (room <= 0) { if (d.length > 0) this.truncated = true; return; }
    const part = d.length > room ? d.subarray(0, room) : d;
    if (part.length < d.length) this.truncated = true;
    this.chunks.push(part);
    this.size += part.length;
  }
  toString(): string { return Buffer.concat(this.chunks).toString('utf8'); }
}

function assertArgs(file: string, args: readonly string[]): void {
  if (!Array.isArray(args)) throw new TypeError('args must be an array of strings');
  for (const a of [file, ...args]) {
    if (typeof a !== 'string' || a.includes('\0')) throw new TypeError(`invalid argument: ${JSON.stringify(a)}`);
  }
  if (file.length === 0) throw new TypeError('invalid argument: empty command');
}

const IS_WINDOWS = process.platform === 'win32';
/** After the tree has been killed, how long to wait for stdout/stderr to close. */
const DRAIN_MS = 500;
const DEFAULT_KILL_GRACE_MS = 2000;

/**
 * Process groups of children still running. Children are spawned detached
 * (their own group) so the whole tree can be killed; that also means a
 * terminal Ctrl+C no longer reaches them directly. So, while any group is
 * tracked:
 *
 * - on `exit`, every group is SIGKILLed;
 * - on SIGINT, SIGTERM or SIGHUP, if nothing else listens for that signal,
 *   every group is SIGKILLed and the signal is re-raised with its default
 *   action (this process dies of it, as it would have without us);
 * - if the application has its own listener, nothing is killed: what stops,
 *   and when the process exits, are its own. A kill here would also end the
 *   commands it runs to clean up, those its listener has just started and
 *   those under way when a signal comes again.
 *
 * So an application with a listener aborts its AbortSignal to stop commands.
 */
const liveGroups = new Set<number>();
let exitHookInstalled = false;
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;
type ForwardedSignal = (typeof FORWARDED_SIGNALS)[number];
const signalHandlers = new Map<ForwardedSignal, () => void>();

function killGroups(): void {
  for (const g of liveGroups) { try { process.kill(-g, 'SIGKILL'); } catch { /* already gone */ } }
  liveGroups.clear();
}

function onSignal(sig: ForwardedSignal): void {
  const own = signalHandlers.get(sig);
  if (process.listeners(sig).some((l) => l !== own)) return;
  // Nobody else handles it: die of the signal, as the default action would have.
  killGroups();
  uninstallSignalHandlers();
  process.kill(process.pid, sig);
}

function installSignalHandlers(): void {
  if (IS_WINDOWS || signalHandlers.size > 0) return;
  for (const sig of FORWARDED_SIGNALS) {
    const h = (): void => onSignal(sig);
    signalHandlers.set(sig, h);
    // First in line: a `once` listener of the application's is off the list by the time it runs.
    process.prependListener(sig, h);
  }
}

function uninstallSignalHandlers(): void {
  for (const [sig, h] of signalHandlers) process.removeListener(sig, h);
  signalHandlers.clear();
}

function trackGroup(pid: number): void {
  liveGroups.add(pid);
  installSignalHandlers();
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', killGroups);
}

function untrackGroup(pid: number): void {
  liveGroups.delete(pid);
  if (liveGroups.size === 0) uninstallSignalHandlers();
}

/**
 * For a long-lived child the caller started in a process group of its own (`detached`), so that a
 * signal sent to this process's group does not reach it: its group is killed when this process
 * exits, or dies of a signal nothing handles. Returns what to call once the child has exited.
 */
export function killGroupWithProcess(pid: number): () => void {
  if (IS_WINDOWS) return () => {};
  trackGroup(pid);
  return () => untrackGroup(pid);
}

/** Kill `pid` and every descendant in its process group (POSIX) or tree (Windows). */
function killTree(pid: number | undefined, sig: NodeJS.Signals, fallback: () => void): void {
  if (pid === undefined) return;
  if (IS_WINDOWS) {
    // Argument array, no shell. /T kills the tree, /F forces.
    const k = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { shell: false, windowsHide: true, stdio: 'ignore' });
    k.on('error', fallback);
    return;
  }
  try { process.kill(-pid, sig); } catch { fallback(); }
}

function abortError(signal: AbortSignal): Error {
  const e = new Error('The operation was aborted', { cause: signal.reason });
  e.name = 'AbortError';
  (e as NodeJS.ErrnoException).code = 'ABORT_ERR';
  return e;
}

/**
 * The only sanctioned way to run a host process. Arguments are passed as an
 * array and never through a shell, so values such as package names or URLs
 * cannot inject commands.
 *
 * Rejects synchronously-validated bad input (NUL bytes, non-strings) with a
 * TypeError before anything is spawned. Aborting `signal` kills the child's
 * whole process tree and rejects with an AbortError. `timeoutMs` kills the
 * tree and resolves with `timedOut: true`. In both cases the tree gets
 * SIGTERM, then SIGKILL after `killGraceMs`, and the promise settles at most
 * ~`killGraceMs + 500 ms` later even if an escaped grandchild still holds
 * stdout open (its streams are destroyed).
 *
 * Within `rerunningSignalled`, a command that a stop signal ends is started again.
 */
export function run(file: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  return rerunning.getStore() ? runUntilNotSignalled(file, args, opts) : runOnce(file, args, opts);
}

/** How often a command is started while stop signals keep ending it. */
const SIGNALLED_ATTEMPTS = 3;
const rerunning = new AsyncLocalStorage<true>();

/**
 * Runs `work`, where a command that `run` starts and SIGHUP, SIGINT or SIGTERM ends is started
 * again. For work that puts something back, whose commands are safe to repeat: a child leaves this
 * process's group only as it starts, so a signal sent to the group in that moment still ends it,
 * although the application handles that signal.
 */
export function rerunningSignalled<T>(work: () => T): T {
  return rerunning.run(true, work);
}

async function runUntilNotSignalled(file: string, args: readonly string[], opts: RunOptions): Promise<RunResult> {
  let result = await runOnce(file, args, opts);
  for (let attempt = 1; attempt < SIGNALLED_ATTEMPTS && endedByStopSignal(result); attempt++) result = await runOnce(file, args, opts);
  return result;
}

/** A stop signal that is not the one of its own time limit ended it (a cancel rejects instead). */
function endedByStopSignal({ signal, timedOut }: RunResult): boolean {
  return !timedOut && (FORWARDED_SIGNALS as readonly string[]).includes(signal ?? '');
}

function runOnce(file: string, args: readonly string[], opts: RunOptions): Promise<RunResult> {
  assertArgs(file, args);
  const max = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  const grace = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const signal = opts.signal;
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    // detached: own process group on POSIX, so kill(-pid) reaches grandchildren.
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, shell: false, windowsHide: true, detached: !IS_WINDOWS });
    const pid = child.pid;
    if (pid !== undefined && !IS_WINDOWS) trackGroup(pid);
    const out = new CappedBuffer(max);
    const err = new CappedBuffer(max);
    let timedOut = false;
    let aborted = false;
    let killing = false;
    let settled = false;
    let exitCode: number | null = null;
    let exitSignal: NodeJS.Signals | null = null;
    const timers: NodeJS.Timeout[] = [];
    let drainTimer: NodeJS.Timeout | undefined;

    const finish = (code: number | null, sig: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      if (drainTimer) clearTimeout(drainTimer);
      signal?.removeEventListener('abort', onAbort);
      if (pid !== undefined) untrackGroup(pid);
      if (aborted && signal) { reject(abortError(signal)); return; }
      resolve({ code: code ?? -1, stdout: out.toString(), stderr: err.toString(), truncated: out.truncated || err.truncated, timedOut, signal: sig });
    };
    // After a kill, give the pipes a short time to close, then stop waiting
    // for them: an escaped grandchild may hold them open for ever.
    const startDrain = (): void => {
      if (drainTimer || settled) return;
      drainTimer = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        finish(exitCode, exitSignal);
      }, DRAIN_MS);
    };
    const terminate = (): void => {
      if (killing || settled) return;
      killing = true;
      const fallback = (): void => { try { child.kill('SIGKILL'); } catch { /* gone */ } };
      killTree(pid, 'SIGTERM', fallback);
      timers.push(setTimeout(() => {
        if (!IS_WINDOWS) killTree(pid, 'SIGKILL', fallback);
        startDrain();
      }, IS_WINDOWS ? 0 : grace));
      if (exitCode !== null || exitSignal !== null) startDrain();
    };
    function onAbort(): void { aborted = true; terminate(); }

    if (opts.timeoutMs !== undefined && opts.timeoutMs > 0) {
      timers.push(setTimeout(() => { timedOut = true; terminate(); }, opts.timeoutMs));
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      if (drainTimer) clearTimeout(drainTimer);
      signal?.removeEventListener('abort', onAbort);
      if (pid !== undefined) untrackGroup(pid);
      reject(e);
    });
    child.on('exit', (code, sig) => {
      exitCode = code;
      exitSignal = sig;
      if (killing) startDrain();
    });
    child.on('close', (code, sig) => finish(code, sig));
    // A child that exits before reading stdin raises EPIPE; that is not our error.
    child.stdin.on('error', () => undefined);
    if (opts.input !== undefined) child.stdin.end(opts.input); else child.stdin.end();
  });
}

const MAX_ARG_IN_ERROR = 200;

function describe(file: string, args: readonly string[], redactor?: (t: string) => string): string {
  const line = [file, ...args].map((a) => (a.length > MAX_ARG_IN_ERROR ? `${a.slice(0, MAX_ARG_IN_ERROR)}…` : a)).join(' ');
  return redactor ? redactor(line) : line;
}

/**
 * Like run, but rejects on a non-zero exit with the command and stderr. Pass
 * `redactor` when an argument may hold a secret (e.g. `input text <password>`).
 */
export async function runChecked(file: string, args: readonly string[], opts: RunOptions = {}): Promise<string> {
  const r = await run(file, args, opts);
  const cmd = describe(file, args, opts.redactor);
  if (r.timedOut) throw new Error(`${cmd} timed out after ${opts.timeoutMs} ms`);
  if (r.code !== 0) {
    const stderr = r.stderr.trim().slice(0, 2000);
    throw new Error(`${cmd} exited ${r.code}: ${opts.redactor ? opts.redactor(stderr) : stderr}`);
  }
  return r.stdout;
}
