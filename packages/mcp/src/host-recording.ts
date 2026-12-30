/**
 * Host screen recording (`record_screen`): one recording of the session's device at a time, through the
 * driver's startRecording / stopRecording (as a run records a test's video), saved under the
 * workspace's `.apollo/recordings/` as `<session>-<n>.mp4`, never over an existing file. A
 * recording stops when `record stop` asks, at its length cap (`maxS`), and when the session ends
 * (HostSessions #giveBack); a recording stopped either way is kept and listed (`done`).
 *
 * A video cannot be masked as the element list is: whatever the screen shows is in it. Host mode
 * types no secrets, but a screen may still show one; the result says so (RECORDING_NOTE), and an
 * observation that masked a secret value while a recording ran marks it (`secretSeen`, set by
 * HostSessions #record and by the observations act and wait_for_condition take): its stop and export_bug_report
 * warn about it.
 */
import { lstat, mkdir, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_RECORDING_STOP_TIMEOUT_MS } from '@apollo-run/runner';
import { assertRealWithin } from '@apollo-run/spec';
import { HostRefusal, progressTicker, trackPending, type HostCallContext, type HostSession, type HostSessions } from './host.js';

/** The longest recording, in seconds (10 min). */
export const MAX_RECORDING_S = 600;
/** The length cap when `maxS` is not given (3 min). */
export const DEFAULT_RECORDING_S = 180;
/**
 * How long stopRecording may take before the recording is listed with a problem
 * (HostRecordings.stopTimeoutMs): as a test run waits, which is over the longest a driver takes.
 */
export const RECORDING_STOP_TIMEOUT_MS = DEFAULT_RECORDING_STOP_TIMEOUT_MS;
/** The recordings directory, under the workspace's `.apollo/`. */
export const RECORDINGS_DIR = 'recordings';
/** What every record result says about the video's content. */
export const RECORDING_NOTE = 'the video is not masked: whatever the screen showed while recording is in it; review it before sharing';
/** The warning of a recording during which an observation masked a secret value. */
export const SECRET_SEEN_WARNING = 'a secret value was on screen during this recording: the video shows it unmasked; review it before sharing';

/** Why a recording stopped. */
export type RecordingStoppedBy = 'stop' | 'length cap' | 'release';

/** A recording that has stopped: kept in the recordings directory. */
export interface DoneRecording {
  /** Workspace-relative path. */
  file: string;
  durationMs: number;
  stoppedBy: RecordingStoppedBy;
  /** The recorder did not stop cleanly or left no file: the video may be cut short, unplayable or missing. */
  problem: string | null;
  /** A `record stop` returned it. */
  reported: boolean;
  /** An observation masked a secret value while it ran: the video shows that value. */
  secretSeen: boolean;
}

interface Running {
  n: number;
  file: string;
  rel: string;
  startedMs: number;
  timer: NodeJS.Timeout;
  /** An observation masked a secret value while it ran (set by HostSessions #record). */
  secretSeen: boolean;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** Something is at `file`: a file, a directory or a symlink, even one that leads nowhere. */
const exists = (file: string): Promise<boolean> => lstat(file).then(() => true, () => false);
/** The recorder's file holds something (an empty file is the name start reserved). */
const written = (file: string): Promise<boolean> => lstat(file).then((st) => st.isFile() && st.size > 0, () => false);

/** The recordings of one session (HostSession.recordings). */
export class HostRecordings {
  current: Running | undefined;
  readonly done: DoneRecording[] = [];
  /** Recordings started: the next one's number is this plus 1 (or the first free one after it). */
  count = 0;
  #stopping: Promise<DoneRecording> | undefined;
  /**
   * The recording whose driver stop timed out and has not settled yet: record start is refused
   * until it does (the device's recorder may still be running or finishing its file).
   */
  unsettled: string | undefined;
  /** How long stopRecording may take (RECORDING_STOP_TIMEOUT_MS; tests shorten it). */
  static stopTimeoutMs = RECORDING_STOP_TIMEOUT_MS;

  constructor(private readonly session: HostSession) {}

  /** A stop (record stop, the length cap or release) is running. */
  get stopping(): boolean {
    return this.#stopping !== undefined;
  }

  /**
   * Stop the running recording (when there is one) and list it in `done`. Never rejects: a
   * recorder that fails or does not stop within stopTimeoutMs is listed with a problem, and
   * `unsettled` names it until the driver's stop settles. Called again while a stop runs (record
   * stop while the length cap stops it), it returns the same stop.
   */
  stopRunning(stoppedBy: RecordingStoppedBy, log?: (line: string) => void): Promise<DoneRecording | undefined> {
    if (this.#stopping) return this.#stopping;
    const running = this.current;
    if (!running) return Promise.resolve(undefined);
    clearTimeout(running.timer);
    const stop = (async (): Promise<DoneRecording> => {
      let problem: string | null = null;
      let timer: NodeJS.Timeout | undefined;
      let timedOut = false;
      const limitMs = HostRecordings.stopTimeoutMs;
      const driverStop = Promise.resolve().then(() => this.session.driver.stopRecording());
      // The length cap stops it outside any call: tracked as a call's driver call is, so the next
      // call waits for it (and release resets a device whose recorder has not stopped).
      if (stoppedBy === 'length cap') trackPending(this.session, `record_screen stop at the length cap of ${running.rel}`, driverStop, { recorderStop: true });
      try {
        await Promise.race([
          driverStop,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              timedOut = true;
              reject(new Error(`the recorder did not stop within ${limitMs < 1000 ? `${limitMs} ms` : `${Math.round(limitMs / 1000)} s`}`));
            }, limitMs);
            timer.unref();
          }),
        ]);
      } catch (err) {
        problem = `${messageOf(err)}; the video may be cut short or unplayable`;
      } finally {
        clearTimeout(timer);
      }
      if (timedOut) {
        // The driver's stop still runs: no new recording until it settles.
        this.unsettled = running.rel;
        const settled = (): void => {
          if (this.unsettled === running.rel) this.unsettled = undefined;
        };
        void driverStop.then(settled, settled);
      }
      if (problem === null && !(await written(running.file))) problem = 'the recorder left no video (its file is missing or empty)';
      const done: DoneRecording = { file: running.rel, durationMs: Date.now() - running.startedMs, stoppedBy, problem, reported: false, secretSeen: running.secretSeen };
      this.done.push(done);
      this.current = undefined;
      log?.(`recording ${running.rel} stopped (${stoppedBy}) and kept${problem ? `: ${problem}` : ''}`);
      return done;
    })();
    this.#stopping = stop;
    void stop.finally(() => {
      if (this.#stopping === stop) this.#stopping = undefined;
    });
    return stop;
  }
}

export interface RecordResult {
  /** Workspace-relative path of the video. */
  recording: string;
  running: boolean;
  /** How long it ran; null while it runs. */
  durationMs: number | null;
  /** Why it stopped; null while it runs. */
  stoppedBy: RecordingStoppedBy | null;
  /** The recorder did not stop cleanly or left no file. */
  problem: string | null;
  note: string;
  /** Set when a secret value was on screen during the recording (SECRET_SEEN_WARNING). */
  warnings: string[];
}

/**
 * Make `dir` (recursive) inside `root`: its containment is checked on the nearest existing parent
 * before anything is made, and again once it exists. Throws HostRefusal.
 */
export async function makeDirWithin(root: string, dir: string, what: string): Promise<void> {
  try {
    await assertRealWithin(root, dir, what);
    await mkdir(dir, { recursive: true });
    await assertRealWithin(root, dir, what);
  } catch (err) {
    throw new HostRefusal(messageOf(err));
  }
}

/**
 * Start a recording of the session's device into `.apollo/recordings/<session>-<n>.mp4` (the first
 * n at which nothing exists, not even a symlink; the name is reserved with an empty file before
 * the driver starts), stopped after `maxS` seconds. Refused while one runs or stops, while the
 * driver's stop of a recording that timed out has not returned, when the directory is not inside
 * the workspace (a symlink out), and when the driver cannot record.
 */
export function startRecording(host: HostSessions, session: HostSession, maxS: number, ctx: HostCallContext): Promise<RecordResult> {
  return host.run(session, ctx, 'record_screen start', async ({ signal, scrub, device }) => {
    const recs = (session.recordings ??= new HostRecordings(session));
    if (recs.current && recs.stopping) throw new HostRefusal(`recording ${recs.current.rel} is stopping: try again in a moment`);
    if (recs.current) throw new HostRefusal(`a recording is already running (${recs.current.rel}): one at a time; call record_screen with command "stop" first`);
    if (recs.unsettled !== undefined) {
      throw new HostRefusal(
        `the recorder of ${recs.unsettled} did not stop in time and its stop has not returned yet: no new recording until it does; ` +
          'try again in a moment, or release_device gives the device back',
      );
    }
    if (typeof session.driver.startRecording !== 'function') {
      throw new HostRefusal(`the ${session.device.platform} driver of ${session.device.id} cannot record the screen`);
    }
    const workspace = await ctx.workspace();
    const dir = path.join(workspace.apolloDir, RECORDINGS_DIR);
    await makeDirWithin(workspace.root, dir, 'recordings directory');
    let file: string;
    let n: number;
    for (;;) {
      n = ++recs.count;
      file = path.join(dir, `${session.id}-${n}.mp4`);
      if (await exists(file)) continue;
      try {
        // Reserved: O_EXCL fails on anything at the name, a dangling symlink included.
        await (await open(file, 'wx')).close();
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw new HostRefusal(`the recording file could not be made: ${messageOf(err)}`);
      }
    }
    const rel = path.relative(workspace.root, file).split(path.sep).join('/');
    const driver = session.driver;
    const startedMs = Date.now();
    const keep = (): void => {
      const timer = setTimeout(() => void recs.stopRunning('length cap'), maxS * 1000);
      timer.unref();
      recs.current = { n, file, rel, startedMs, timer, secretSeen: false };
    };
    try {
      await device(() => driver.startRecording(file));
    } catch (err) {
      if (signal.aborted) {
        // The recorder may still start: kept as running, so record stop, the cap or release stops it.
        keep();
        throw err;
      }
      // It did not start: the file reserved for it (and whatever it wrote there) is removed.
      await rm(file, { force: true }).catch(() => undefined);
      throw new HostRefusal(`the recording did not start on ${session.device.id}: ${messageOf(err)}`);
    }
    keep();
    return { recording: scrub.text(rel), running: true, durationMs: null, stoppedBy: null, problem: null, note: RECORDING_NOTE, warnings: [] };
  });
}

/**
 * Stop the running recording and return its file (while the length cap stops it, that stop). With
 * none running, the last recording the length cap stopped and no stop returned yet is returned;
 * else refused. Warns when a secret value was on screen during it.
 */
export async function stopRecording(host: HostSessions, session: HostSession, ctx: HostCallContext): Promise<RecordResult> {
  // A recorder that hangs is waited for almost as long as a client waits for a call (60 s): say that it goes on.
  const progress = progressTicker(ctx.progress, host.progressMs, 'stopping the recording');
  try {
    return await stopAndReport(host, session, ctx);
  } finally {
    progress.stop();
  }
}

function stopAndReport(host: HostSessions, session: HostSession, ctx: HostCallContext): Promise<RecordResult> {
  return host.run(session, ctx, 'record_screen stop', async ({ scrub }) => {
    const recs = session.recordings;
    let done = recs?.current ? await recs.stopRunning('stop') : undefined;
    done ??= recs?.done.find((d) => !d.reported && d.stoppedBy === 'length cap');
    if (!done) throw new HostRefusal('no recording is running: call record_screen with command "start" first');
    done.reported = true;
    return {
      recording: scrub.text(done.file),
      running: false,
      durationMs: done.durationMs,
      stoppedBy: done.stoppedBy,
      problem: done.problem && scrub.message(done.problem),
      note: RECORDING_NOTE,
      warnings: done.secretSeen ? [SECRET_SEEN_WARNING] : [],
    };
  });
}
