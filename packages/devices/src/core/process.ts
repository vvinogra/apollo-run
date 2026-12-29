import { spawn as nodeSpawn } from 'node:child_process';
import type { Readable } from 'node:stream';
import { killGroupWithProcess, run as securityRun, type RunOptions, type RunResult } from '@apollo-run/security';

/**
 * Process seams for the device adapters. Short commands go through
 * `@apollo-run/security` run() (argument arrays, no shell, capped output).
 * Long-lived children (instrumentation, recorders, log streams) need live
 * streams, so they use `Spawner`, which also refuses a shell.
 * Tests inject fakes for both.
 */
export type Runner = (file: string, args: readonly string[], opts?: RunOptions) => Promise<RunResult>;

export interface ChildHandle {
  readonly pid?: number;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  /** Resolves once the process has exited (never rejects). */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** null while running. */
  exitCode(): number | null | undefined;
  hasExited(): boolean;
  /** Why the process could not be started (e.g. ENOENT for a missing tool), if it could not. */
  spawnError?(): Error | undefined;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface SpawnOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /**
   * `pipe`: the child's stdin is a pipe this process holds open and never writes to, so the child
   * sees end of file when this process exits, even by SIGKILL (default `ignore`).
   */
  stdin?: 'ignore' | 'pipe';
}
export type Spawner = (file: string, args: readonly string[], opts?: SpawnOptions) => ChildHandle;

export interface HostProcess { run: Runner; spawn: Spawner }

export const defaultRunner: Runner = (file, args, opts) => securityRun(file, args, opts);

export const defaultSpawner: Spawner = (file, args, opts = {}) => {
  for (const a of [file, ...args]) {
    if (typeof a !== 'string' || a.includes('\0')) throw new TypeError(`invalid argument: ${JSON.stringify(a)}`);
  }
  // Its own process group on POSIX: a terminal's Ctrl-C, or its closing, signals this process's
  // group and must not reach the instrumentation or the runner, which the restores still need.
  const detached = process.platform !== 'win32';
  const child = nodeSpawn(file, args, { cwd: opts.cwd, env: opts.env, shell: false, windowsHide: true, detached, stdio: [opts.stdin ?? 'ignore', 'pipe', 'pipe'] });
  const release = detached && child.pid !== undefined ? killGroupWithProcess(child.pid) : () => {};
  // Never written to; an EPIPE once the child has gone must not throw.
  child.stdin?.on('error', () => undefined);
  let exited = false;
  let code: number | null | undefined;
  let startError: Error | undefined;
  const done = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('error', (err) => { release(); startError = err; exited = true; code = -1; resolve({ code: -1, signal: null }); });
    child.once('exit', (c, s) => { release(); exited = true; code = c; resolve({ code: c, signal: s }); });
  });
  return {
    pid: child.pid,
    stdout: child.stdout,
    stderr: child.stderr,
    exited: done,
    exitCode: () => code,
    hasExited: () => exited,
    spawnError: () => startError,
    kill: (sig) => (exited ? false : child.kill(sig)),
  };
};

export const defaultHost: HostProcess = { run: defaultRunner, spawn: defaultSpawner };

/** Bounded ring of recent output lines, so a chatty child cannot grow memory. */
export class LineRing {
  private readonly lines: string[] = [];
  private partial = '';
  /** `onLine` is told of each line as it is kept, for what must outlast the ring. */
  constructor(private readonly max = 50, private readonly maxLineLength = 2000, private readonly onLine?: (line: string) => void) {}

  push(chunk: Buffer | string): void {
    const text = this.partial + chunk.toString();
    const parts = text.split('\n');
    this.partial = (parts.pop() ?? '').slice(-this.maxLineLength);
    for (const raw of parts) {
      const line = raw.trim();
      if (!line) continue;
      this.lines.push(line.slice(0, this.maxLineLength));
      this.onLine?.(line.slice(0, this.maxLineLength));
      if (this.lines.length > this.max) this.lines.shift();
    }
  }

  recent(n = this.max): string[] { return this.lines.slice(-n); }
}

export function attachRing(child: ChildHandle, ring: LineRing): void {
  child.stdout?.on('data', (d: Buffer) => ring.push(d));
  child.stderr?.on('data', (d: Buffer) => ring.push(d));
}

/** The grace a child still gets once `hurried` aborts: the caller's process is about to end. */
const HURRIED_GRACE_MS = 300;

export interface EndOptions {
  signal?: NodeJS.Signals;
  graceMs?: number;
  /** Once aborted, SIGKILL follows within `HURRIED_GRACE_MS`, whatever `graceMs` allows. */
  hurried?: AbortSignal;
}

/** Kill a child and wait (bounded) for it to exit. SIGTERM first, SIGKILL after `graceMs`. True once it exited. */
export async function stopChild(child: ChildHandle, opts: EndOptions = {}): Promise<boolean> {
  return (await endChild(child, opts)) !== 'stuck';
}

/**
 * How `endChild` ended a child: it had exited already, it exited on the signal within `graceMs`,
 * it exited only after SIGKILL, or it was still running 2 s after SIGKILL.
 */
export type ChildEnd = 'already-exited' | 'exited' | 'killed' | 'stuck';

/** stopChild, saying how the child ended: a recorder that needed SIGKILL never finalised its file. */
export async function endChild(child: ChildHandle, opts: EndOptions = {}): Promise<ChildEnd> {
  if (child.hasExited()) return 'already-exited';
  child.kill(opts.signal ?? 'SIGTERM');
  if (await raceTimeout(child.exited, opts.graceMs ?? 3000, opts.hurried)) return 'exited';
  child.kill('SIGKILL');
  return (await raceTimeout(child.exited, KILL_WAIT_MS)) ? 'killed' : 'stuck';
}

/** How long endChild waits for a process it has sent SIGKILL. */
export const KILL_WAIT_MS = 2_000;

async function raceTimeout(p: Promise<unknown>, ms: number, hurried?: AbortSignal): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  let cut = (): void => {};
  const timeout = new Promise<false>((r) => {
    timer = setTimeout(r, ms, false);
    cut = () => { clearTimeout(timer); timer = setTimeout(r, Math.min(ms, HURRIED_GRACE_MS), false); };
  });
  if (hurried?.aborted) cut();
  else hurried?.addEventListener('abort', cut, { once: true });
  try {
    return await Promise.race([p.then(() => true as const), timeout]);
  } finally {
    clearTimeout(timer);
    hurried?.removeEventListener('abort', cut);
  }
}

/** Abortable sleep. Rejects with the signal's reason when aborted. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError(signal)); return; }
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = (): void => { clearTimeout(t); reject(abortError(signal)); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function abortError(signal?: AbortSignal): Error {
  const reason: unknown = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === 'string' ? reason : 'aborted');
  err.name = 'AbortError';
  return err;
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError(signal);
}
