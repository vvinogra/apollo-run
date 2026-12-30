import { closeSync, createWriteStream, openSync, type WriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import { DriverActionError, type RecordingStop } from '../types.js';
import type { CleanupStack } from './cleanup.js';
import type { ChildHandle, Spawner } from './process.js';
import { LineRing, attachRing, endChild } from './process.js';

/**
 * A long-lived capture process (screen recorder, log stream). Stopping sends
 * SIGINT so the recorder can finalise its file, waits for the process to
 * exit (bounded, then SIGKILL), and only then reports done. Log output is
 * piped straight to disk, never accumulated in memory, and
 * the file stream is awaited to its terminal state before stop resolves, so
 * a reader never sees a half-written log.
 */
export class CaptureProcess {
  private child: ChildHandle | null = null;
  private out: WriteStream | null = null;
  private outError: Error | null = null;
  /** The stop in progress or done, shared by every stop() call until the next start. */
  private stopping: Promise<boolean> | null = null;
  readonly diagnostics = new LineRing(20);
  /** Why the last stop was not clean, for the error message. */
  ending = '';
  /** The `readyText` of this run and the promise of it being printed; none without one. */
  private awaited: { text: string; printed: Promise<void>; seen: boolean } | null = null;
  /** The process of a stop in progress. */
  private leaving: ChildHandle | null = null;
  /** `killAfter` had to end the process. */
  private cut = false;

  constructor(private readonly spawn: Spawner, readonly label: string) {}

  get running(): boolean { return this.child !== null && !this.child.hasExited(); }

  /**
   * Start the process. With `pipeStdoutTo`, stdout goes to that file. With `readyText`, the start
   * waits until the process prints it, at most `readyTimeoutMs`, instead of `settleMs`.
   */
  async start(file: string, args: readonly string[], opts: { env?: NodeJS.ProcessEnv; pipeStdoutTo?: string; settleMs?: number; readyText?: string; readyTimeoutMs?: number } = {}): Promise<void> {
    if (this.child) throw new Error(`${this.label} already running`);
    this.outError = null;
    this.stopping = null;
    this.awaited = null;
    this.cut = false;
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
    if (opts.readyText !== undefined) {
      let printed!: () => void;
      const awaited = { text: opts.readyText, printed: new Promise<void>((r) => { printed = r; }), seen: false };
      whenPrinted(child, opts.readyText, () => { awaited.seen = true; printed(); });
      this.awaited = awaited;
    }
    // A recorder that dies immediately (missing tool, bad device) must fail start, not stop.
    const settle = opts.readyText === undefined ? opts.settleMs ?? 300 : opts.readyTimeoutMs ?? READY_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const early = await Promise.race([
      child.exited.then(() => true),
      new Promise<boolean>((r) => {
        timer = setTimeout(() => r(false), settle);
        void this.awaited?.printed.then(() => r(false));
      }),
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
   * Stop and finalise. Idempotent: a call while a stop is in progress waits for that stop and gets
   * its answer. Returns true only for a clean end: the process exited with code 0, on SIGINT within
   * `graceMs` (a recorder that handles SIGINT finalises its file and exits 0: scrcpy and simctl
   * recordVideo do) or before the stop. False when it exited on SIGINT with another code or by the
   * signal itself (its handler did not run, so a file may not be finalised), had to be killed
   * (SIGKILL), would not die, or had already ended on its own with an error or a signal. Throws if
   * writing the output file failed, so a broken log or recording is reported instead of looking
   * complete.
   *
   * A process that has not printed its `readyText` yet is not signalled before it does, or ends, or
   * `readyWaitMs` pass: SIGINT would reach it before it handles it.
   */
  stop(graceMs = 5_000, readyWaitMs = 0): Promise<boolean> {
    if (this.stopping) return this.stopping;
    const child = this.child;
    if (!child) return Promise.resolve(true);
    this.child = null;
    this.leaving = child;
    this.stopping = (async () => {
      const awaited = this.awaited;
      if (awaited && !awaited.seen && !child.hasExited() && readyWaitMs > 0) await within(Promise.race([awaited.printed, child.exited]), readyWaitMs);
      const end = await endChild(child, { signal: 'SIGINT', graceMs });
      const code = child.exitCode();
      this.ending = this.cut ? 'it was killed, as cleanup could not wait longer'
        : end === 'killed' || end === 'stuck' ? `it had to be killed ${graceMs} ms after SIGINT`
          : code === null || code === undefined ? 'the stop signal ended it before it could finish'
            : `it ${end === 'already-exited' ? 'had already ended' : 'ended'} with code ${code}`;
      // Ended by the signal before saying so: that is why it wrote nothing.
      if (awaited && !awaited.seen && (code === null || code === undefined)) this.ending += `, and it never said "${awaited.text}"`;
      const said = this.diagnostics.recent(3).join(' | ');
      if (said) this.ending += `; it said: ${said}`;
      await this.finishOutput();
      const err = this.outError;
      this.outError = null;
      if (err) throw new Error(`${this.label}: writing output failed: ${err.message}`, { cause: err });
      return (end === 'exited' || end === 'already-exited') && child.exitCode() === 0;
    })();
    return this.stopping;
  }

  /** SIGKILL the process if it is still there `ms` from now: for a cleanup that has only so long. */
  killAfter(ms: number): void {
    const child = this.child ?? this.leaving;
    if (!child || child.hasExited()) return;
    const timer = setTimeout(() => {
      this.cut = true;
      child.kill('SIGKILL');
    }, ms);
    void child.exited.then(() => clearTimeout(timer));
  }

  private async finishOutput(): Promise<void> {
    const out = this.out;
    this.out = null;
    if (!out) return;
    if (!out.writableEnded) out.end();
    try { await finished(out); } catch { /* already reported by the writer */ }
  }
}

/** How long a recorder with a `readyText` is waited for; under the runner's limit for a start. */
const READY_TIMEOUT_MS = 8_000;

/**
 * How long a recording's cleanup lets its recorder be: half of the time a signal leaves before the
 * process ends, so that the rest of the cleanup still runs and no recorder is left running.
 */
const CLEANUP_LIMIT_MS = 5_000;

/** Wait for `p`, at most `ms`. */
async function within(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([p, new Promise((r) => { timer = setTimeout(r, ms); })]);
  clearTimeout(timer);
}

/** Call `ready` once the process has printed `text`, on either stream. */
function whenPrinted(child: ChildHandle, text: string, ready: () => void): void {
  let seen = '';
  const look = (data: Buffer): void => {
    seen = (seen + data.toString()).slice(-1_000);
    if (seen.includes(text)) ready();
  };
  child.stdout?.on('data', look);
  child.stderr?.on('data', look);
}

/**
 * One screen recording of a driver (scrcpy, simctl recordVideo). Its recorder is known from the
 * moment the start is asked for, so a stop that comes while the start is still settling waits for
 * it and then stops the recorder, instead of finding nothing to stop and leaving it running (a
 * caller that gave up waiting for the start still stops it). Registered with the driver's cleanup
 * stack as `recording` from the start, so dispose and a signal stop it too.
 *
 * `stop` throws a DriverActionError when the recorder did not end cleanly (see CaptureProcess.stop):
 * a recorder that needed SIGKILL, exited with an error code, or had already ended on its own leaves
 * a file that may be cut short or unplayable, and a caller must not keep it. Dispose stops it
 * without throwing. A clean stop reports `stopSentAt`, when the recorder was first told to stop:
 * dispose or a signal's cleanup may have stopped it long before `stop` was called.
 */
export class ScreenRecording {
  private readonly rec: CaptureProcess;
  private readonly unregister: () => void;
  private readonly stopGraceMs: number | undefined;
  private readonly readyAtStopMs: number | undefined;
  private pending = true;
  /** When the recorder was first told to stop (stop, dispose or a signal's cleanup), epoch ms. */
  private stopSentAt: number | undefined;
  /** Settles as the start does: rejects with its error. */
  readonly started: Promise<void>;

  constructor(opts: { spawn: Spawner; label: string; cleanup: CleanupStack; file: string; args: readonly string[]; env?: NodeJS.ProcessEnv | undefined; stopGraceMs?: number; readyText?: string; readyTimeoutMs?: number; readyAtStopMs?: number }) {
    this.rec = new CaptureProcess(opts.spawn, opts.label);
    this.stopGraceMs = opts.stopGraceMs;
    this.readyAtStopMs = opts.readyAtStopMs;
    this.unregister = opts.cleanup.add('recording', () => {
      const stopped = this.stopRecorder();
      this.rec.killAfter(CLEANUP_LIMIT_MS);
      return stopped.then(() => undefined);
    });
    this.started = this.rec.start(opts.file, opts.args, { env: opts.env, readyText: opts.readyText, readyTimeoutMs: opts.readyTimeoutMs });
    this.started.then(
      () => { this.pending = false; },
      () => {
        this.pending = false;
        this.unregister();
      },
    );
  }

  get label(): string {
    return this.rec.label;
  }

  /** Its start has not settled yet, or its recorder is running. */
  get active(): boolean {
    return this.pending || this.rec.running;
  }

  /**
   * Wait for a pending start, then stop the recorder; resolves with when it was first told to stop.
   * A start that failed has nothing to stop (its caller got the error).
   */
  async stop(): Promise<RecordingStop> {
    try {
      await this.started;
    } catch {
      return {};
    }
    // Registered until it has stopped: a dispose or a signal meanwhile waits for it, or ends it.
    try {
      if (!(await this.stopRecorder())) {
        throw new DriverActionError('stopRecording', `${this.rec.label} did not stop cleanly (${this.rec.ending}): the video may be cut short or unplayable`);
      }
    } finally {
      this.unregister();
    }
    return this.stopSentAt === undefined ? {} : { stopSentAt: this.stopSentAt };
  }

  /** Send SIGINT (once; a later call shares that stop) and remember when it was first sent. */
  private stopRecorder(): Promise<boolean> {
    this.stopSentAt ??= Date.now();
    return this.rec.stop(this.stopGraceMs, this.readyAtStopMs);
  }
}

/**
 * A driver's one screen recording at a time (startRecording / stopRecording). A stop forgets the
 * recording at once, but a start waits until that stop has finished before it launches the next
 * recorder: the last one may still be finalising its file, and two recorders must never run at
 * once on one device. A start that waited gives up (throws) when another stop came meanwhile:
 * whoever called that stop expects no recording to be running. The driver's `make` checks that
 * the driver is still alive (dispose or a signal may also have come meanwhile).
 */
export class RecordingSlot {
  private current: ScreenRecording | null = null;
  /** The stop in progress, until it settles. */
  private stopping: Promise<RecordingStop> | null = null;
  /** Stops asked for so far: a start that waited compares it to the count it saw. */
  private stops = 0;

  /** Start the recording `make` creates (once the last stop finished). Throws when one is running or starting, or a stop came while it waited. */
  async start(make: () => ScreenRecording): Promise<void> {
    if (this.current?.active) throw new DriverActionError('startRecording', 'a recording is already running');
    const stops = this.stops;
    // Only a new stop sets `stopping` again, and this start then gives up; another start that
    // waited for the same stop may have taken the slot first.
    while (this.stopping) {
      await this.stopping.catch(() => undefined);
      if (this.stops !== stops) throw new DriverActionError('startRecording', 'stopRecording was called while this start waited for the last recording to stop: nothing was started');
      if (this.current?.active) throw new DriverActionError('startRecording', 'a recording is already running');
    }
    const recording = make();
    this.current = recording;
    try {
      await recording.started;
    } catch (err) {
      if (this.current === recording) this.current = null;
      throw err;
    }
  }

  /**
   * Stop the recording, if there is one (see ScreenRecording.stop), and say when its recorder was
   * first told to stop; with none, wait for a stop still in progress. Either way a start still
   * waiting for the last stop gives up.
   */
  async stop(): Promise<RecordingStop> {
    this.stops++;
    const recording = this.current;
    if (!recording) {
      await this.stopping?.catch(() => undefined);
      return {};
    }
    this.current = null;
    const stop = recording.stop();
    this.stopping = stop;
    try {
      return await stop;
    } finally {
      if (this.stopping === stop) this.stopping = null;
    }
  }
}
