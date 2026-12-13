import { closeSync, createWriteStream, openSync, type WriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import type { ChildHandle, Spawner } from './process.js';
import { LineRing, attachRing, stopChild } from './process.js';

/**
 * A long-lived capture process (screen recorder, log stream). Stopping sends
 * SIGINT so the recorder can finalise its file, waits for the process to
 * exit (bounded, then SIGKILL), and only then reports done. Log output is
 * piped straight to disk, never accumulated in memory (finalrun #158), and
 * the file stream is awaited to its terminal state before stop resolves, so
 * a reader never sees a half-written log (finalrun #177).
 */
export class CaptureProcess {
  private child: ChildHandle | null = null;
  private out: WriteStream | null = null;
  private outError: Error | null = null;
  readonly diagnostics = new LineRing(20);

  constructor(private readonly spawn: Spawner, private readonly label: string) {}

  get running(): boolean { return this.child !== null && !this.child.hasExited(); }

  /** Start the process. With `pipeStdoutTo`, stdout goes to that file. */
  async start(file: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv; pipeStdoutTo?: string; settleMs?: number } = {}): Promise<void> {
    if (this.child) throw new Error(`${this.label} already running`);
    this.outError = null;
    // Open the output before spawning: an unwritable path fails start and
    // never leaves a child running (or crashes the process with an
    // unhandled stream 'error').
    let fd: number | undefined;
    if (opts.pipeStdoutTo) {
      try {
        fd = openSync(opts.pipeStdoutTo, 'w', 0o644);
      } catch (e) {
        throw new Error(`${this.label}: cannot write ${opts.pipeStdoutTo}: ${(e as Error).message}`, { cause: e });
      }
    }
    let child: ChildHandle;
    try {
      child = this.spawn(file, args, { env: opts.env });
    } catch (e) {
      if (fd !== undefined) closeSync(fd);
      throw e;
    }
    this.child = child;
    if (fd !== undefined) {
      const out = createWriteStream('', { fd, autoClose: true });
      // Attached before anything is written: a later write error (disk full,
      // device gone) stops the capture and is reported by stop().
      out.on('error', (err) => {
        this.outError ??= err;
        child.stdout?.unpipe(out);
        child.kill('SIGTERM');
      });
      this.out = out;
      child.stdout?.pipe(out);
      child.stderr?.on('data', (d: Buffer) => this.diagnostics.push(d));
    } else {
      attachRing(child, this.diagnostics);
    }
    // A recorder that dies immediately (missing tool, bad device) must fail start, not stop.
    const settle = opts.settleMs ?? 300;
    let timer: NodeJS.Timeout | undefined;
    const early = await Promise.race([
      child.exited.then(() => true),
      new Promise<boolean>((r) => { timer = setTimeout(() => r(false), settle); }),
    ]);
    clearTimeout(timer);
    if (early) {
      const detail = (this.outError as Error | null)?.message ?? child.spawnError?.()?.message ?? (this.diagnostics.recent(5).join(' | ') || `exit code ${String(child.exitCode())}`);
      await this.finishOutput();
      this.child = null;
      throw new Error(`${this.label} exited during startup: ${detail}`);
    }
  }

  /**
   * Stop and finalise. Idempotent. Returns false if the process had to be
   * killed. Throws if writing the output file failed, so a broken log or
   * recording is reported instead of looking complete.
   */
  async stop(graceMs = 5_000): Promise<boolean> {
    const child = this.child;
    if (!child) return true;
    this.child = null;
    const clean = await stopChild(child, { signal: 'SIGINT', graceMs });
    await this.finishOutput();
    const err = this.outError;
    this.outError = null;
    if (err) throw new Error(`${this.label}: writing output failed: ${err.message}`, { cause: err });
    return clean;
  }

  private async finishOutput(): Promise<void> {
    const out = this.out;
    this.out = null;
    if (!out) return;
    if (!out.writableEnded) out.end();
    try { await finished(out); } catch { /* already reported by the writer */ }
  }
}
