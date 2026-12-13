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
  signal?: AbortSignal;
  timeoutMs?: number;
  input?: string;
  /** Cap captured output so a chatty process cannot exhaust memory (finalrun #158). */
  maxOutputBytes?: number;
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

/**
 * The only sanctioned way to run a host process. Arguments are passed as an
 * array and never through a shell, so values such as package names or URLs
 * cannot inject commands (artemis #55, #99, #139).
 *
 * Rejects synchronously-validated bad input (NUL bytes, non-strings) with a
 * TypeError before anything is spawned. Aborting `signal` kills the child and
 * rejects with an AbortError. `timeoutMs` kills the child with SIGTERM and
 * resolves with `timedOut: true`.
 */
export function run(file: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  assertArgs(file, args);
  const max = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, signal: opts.signal, shell: false, windowsHide: true });
    const out = new CappedBuffer(max);
    const err = new CappedBuffer(max);
    let timedOut = false;
    let settled = false;
    const timer = opts.timeoutMs !== undefined && opts.timeoutMs > 0
      ? setTimeout(() => { timedOut = true; child.kill('SIGTERM'); }, opts.timeoutMs)
      : undefined;
    const finish = (fn: () => void): void => { if (settled) return; settled = true; if (timer) clearTimeout(timer); fn(); };
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => finish(() => reject(e)));
    child.on('close', (code, signal) => finish(() => resolve({
      code: code ?? -1,
      stdout: out.toString(),
      stderr: err.toString(),
      truncated: out.truncated || err.truncated,
      timedOut,
      signal,
    })));
    // A child that exits before reading stdin raises EPIPE; that is not our error.
    child.stdin.on('error', () => undefined);
    if (opts.input !== undefined) child.stdin.end(opts.input); else child.stdin.end();
  });
}

/** Like run, but rejects on a non-zero exit with the command and stderr. */
export async function runChecked(file: string, args: readonly string[], opts: RunOptions = {}): Promise<string> {
  const r = await run(file, args, opts);
  if (r.timedOut) throw new Error(`${file} ${args.join(' ')} timed out after ${opts.timeoutMs} ms`);
  if (r.code !== 0) throw new Error(`${file} ${args.join(' ')} exited ${r.code}: ${r.stderr.trim().slice(0, 2000)}`);
  return r.stdout;
}
