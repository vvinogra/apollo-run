// Screen recording of one attempt (`RunTestInput.recordVideo`): one video per device, started
// before the first step and stopped after teardown. Recording never changes a test's result: a
// device that cannot record (a real iOS device), a recorder that fails or does not answer in time,
// or no dir to record into is a `recording` warning event, and the test goes on.
//
// A video can show a secret, and pixels cannot be scrubbed, so a recording is only ever written
// under a dot-name (`.video.mp4.part`, see videoPartFileName) that the report server never serves.
// It becomes `video.mp4` only when the sink keeps it after a clean `video` event (jsonlSink in
// sink.ts, which deletes it as soon as a line of the attempt holds a secret). Only a sink that
// says it does that (`ArtifactSink.handlesVideo`) gets a recording: with any other sink, or none,
// runTest records nothing and says so in a `recording` warning. Every recording that does not end
// with a `video` event (a failed or timed-out start or stop) has its file deleted here. One that
// never reaches the sink at all (the process exited first) stays a dot-file, and the sink deletes
// it when the attempt's dir is used again.
//
// Windows: a dot-name does not hide a file there (only the report server refuses it), and a file
// the recorder still has open cannot be deleted (EBUSY): the sink warns and deletes it at `finish`.
//
// iOS simulators: a recording counts as stopped cleanly when `xcrun simctl io recordVideo` exits 0
// on SIGINT (IosSimulatorDriver, ScreenRecording). That it does is assumed, not verified on macOS
// here: if it exits with another code, every simulator video is dropped with a `recording` warning
// (never kept broken). No CI job records a simulator yet, so confirm it on a Mac.
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { IOS_RECORDING_STOP_MAX_MS, type Driver } from '@apollo-run/devices';
import type { CompiledTest } from '@apollo-run/spec';
import type { Clock } from './budget.js';

/** The video of a one-device test, next to its events.jsonl. */
export const VIDEO_FILE = 'video.mp4';
/** How long one startRecording call may take before runTest stops waiting for it. */
export const DEFAULT_RECORDING_TIMEOUT_MS = 10_000;
/** The same for stopRecording: over the longest a driver takes (an iOS simulator's). */
export const DEFAULT_RECORDING_STOP_TIMEOUT_MS = IOS_RECORDING_STOP_MAX_MS + 3_000;
/** The `recording` warning of a test that is not recorded because it uses secrets. */
export const SECRET_TEST_NOT_RECORDED = 'not recorded: the test uses secrets';
/** The `recording` warning of a test that is not recorded because its sink does not keep videos (`ArtifactSink.handlesVideo`). */
export const SINK_KEEPS_NO_VIDEO = 'not recorded: the artifact sink does not keep videos';

/** `video.mp4`, or `video-<role>.mp4` for a role of a multi-device test (a role name is a safe file name part). */
export const videoFileName = (role?: string): string => (role ? `video-${role}.mp4` : VIDEO_FILE);

/**
 * The name `file` (a videoFileName) is recorded under until a sink keeps it: `.video.mp4.part`. A
 * dot-name, which the report server refuses to serve, and not an `.mp4`.
 */
export const videoPartFileName = (file: string): string => `.${file}.part`;

/** A recording's file before a sink kept it (videoPartFileName of a videoFileName). */
export const VIDEO_PART_FILE = /^\.video(-[a-z][a-z0-9_-]*)?\.mp4\.part$/;

/**
 * The test uses secrets the vault holds (`${secrets.x}` in a step, a TOTP seed or inbox
 * credentials a device step reads, or a one-time code it saves): it is not recorded, since every
 * frame of the attempt would be kept and a secret may be on screen.
 */
export const usesSecrets = (test: Pick<CompiledTest, 'secrets' | 'deviceSecrets' | 'runtimeSecrets'>): boolean =>
  test.secrets.length > 0 || !!test.deviceSecrets?.length || !!test.runtimeSecrets?.length;

/**
 * A recording that ended cleanly, emitted after it stopped (after teardown, before the result):
 * its file in the attempt's dir (recorded as videoPartFileName(file) until the sink keeps it),
 * the role (multi-device), and times on the budget's clock (epoch ms with the real clock), the
 * same clock as each `step-start`'s `at`:
 *
 *   - `startRequestedAt`: just before `startRecording` was called. No frame is earlier.
 *   - `startedAt`: when `startRecording` resolved. That is no bound of the first frame: a
 *     recorder's start answers once it survived a short startup check (300 ms), and scrcpy's first
 *     frame can come up to about a second after it launched, so after `startedAt`.
 *   - `stopRequestedAt`: just before `stopRecording` was called, or when the driver says its
 *     recorder was told to stop (`RecordingStop.stopSentAt`) if that is earlier: dispose or a
 *     signal's cleanup may have stopped it first (one Ctrl-C does, long before the runner's stop).
 *     The last frame is at or just after it, so `stopRequestedAt - duration` is the video's start,
 *     within the stop's own delay. A viewer uses it when it lies between `startRequestedAt` and
 *     `startedAt` + 2 s, and `startedAt` otherwise (a video cut short, or an older runner that
 *     wrote neither field).
 *   - `stoppedAt`: when `stopRecording` resolved.
 */
export interface VideoEvent {
  type: 'video';
  file: string;
  device?: string;
  startRequestedAt?: number;
  startedAt: number;
  stopRequestedAt?: number;
  stoppedAt: number;
}

/** A recording that did not start or did not stop cleanly, or was not made (no `video` event for it then). Never fails the test. */
export interface RecordingEvent {
  type: 'recording';
  phase: 'start' | 'stop';
  device?: string;
  message: string;
}

/** A device to record: its raw driver (never runTest's tracked one: a hung recorder must not count as a step still running). */
export interface RecordingTarget {
  driver: Driver;
  role?: string;
}

export interface RecordingOptions {
  targets: readonly RecordingTarget[];
  /** The attempt's artifacts dir; created if missing. Undefined: nothing is recorded (one warning). */
  dir: string | undefined;
  clock: Clock;
  timeoutMs: number;
  /** The limit of a stop; `timeoutMs` without it. */
  stopTimeoutMs?: number;
  /** The test's signal: once it fires, a start still pending is given up (and stopped later, like one that timed out). */
  signal?: AbortSignal;
  /** Stops the test's timeout clock while recordings start or stop; returns the resume (TestBudget.pauseTimeout). */
  pauseTimeout?: () => () => void;
  emit(event: VideoEvent | RecordingEvent): void;
  /** Masks secret values in warning messages. */
  scrub(text: string): string;
}

export interface Recordings {
  /** Stop every recording that was started (or whose start did not answer in time), each bounded by `stopTimeoutMs`. Never rejects. */
  stop(): Promise<void>;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

type Bounded<T> = { ok: true; value: T } | { ok: false; why: string; timedOut: boolean };

/** `call()`'s value, or a failure once `ms` have passed on `clock` or `signal` fired. Never rejects. */
async function bounded<T>(call: () => Promise<T>, clock: Clock, ms: number, signal?: AbortSignal): Promise<Bounded<T>> {
  let timer: unknown;
  let onAbort: (() => void) | undefined;
  // The real clock's timers are unref'd: hold the process while waiting on one.
  const keepAlive = clock.real ? setInterval(() => {}, 2 ** 31 - 1) : undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(call).then((value): Bounded<T> => ({ ok: true, value }), (err: unknown): Bounded<T> => ({ ok: false, why: messageOf(err), timedOut: false })),
      new Promise<Bounded<T>>((resolve) => {
        timer = clock.setTimeout(() => resolve({ ok: false, why: `no answer after ${ms} ms`, timedOut: true }), ms);
      }),
      new Promise<Bounded<T>>((resolve) => {
        if (!signal) return;
        // Given up, not failed: the call may still succeed, so it is treated as timed out.
        onAbort = () => resolve({ ok: false, why: `the test stopped first: ${messageOf(signal.reason)}`, timedOut: true });
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer !== undefined) clock.clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    if (keepAlive) clearInterval(keepAlive);
  }
}

/**
 * `epochMs` (a driver's `Date.now()` time) on `clock`: itself on the real clock; on another, as
 * long before `clock.now()` as it is before `Date.now()`.
 */
const onClock = (clock: Clock, epochMs: number): number => (clock.real ? epochMs : clock.now() - Math.max(0, Date.now() - epochMs));

const describe = (t: RecordingTarget): string => {
  const id = t.driver.device?.id ?? 'the device';
  return t.role ? `role ${t.role} (${id})` : id;
};

/**
 * Start recording every target into `dir`, at once, each into its part file. Resolves when each
 * start has answered, timed out or been given up (the test's signal); a failed one is a
 * `recording` warning. The test's timeout clock is paused meanwhile (`pauseTimeout`), and again
 * while they stop.
 */
export async function startRecordings(opts: RecordingOptions): Promise<Recordings> {
  const { clock, timeoutMs, emit, scrub } = opts;
  const warn = (phase: RecordingEvent['phase'], message: string, role?: string): void => {
    emit({ type: 'recording', phase, ...(role ? { device: role } : {}), message: scrub(message) });
  };
  const none: Recordings = { stop: async () => undefined };
  if (opts.dir === undefined) {
    warn('start', 'screen recording is on but there is no artifacts dir to record into');
    return none;
  }
  const dir = opts.dir;
  /** Delete a part file that will get no `video` event: it may be cut short, and a sink never sees it. */
  const discard = async (file: string, role?: string): Promise<void> => {
    try {
      await rm(path.join(dir, videoPartFileName(file)), { force: true });
    } catch (err) {
      warn('stop', `the unfinished recording ${videoPartFileName(file)} could not be deleted: ${messageOf(err)}`, role);
    }
  };
  const paused = async <T>(work: () => Promise<T>): Promise<T> => {
    const resume = opts.pauseTimeout?.();
    try {
      return await work();
    } finally {
      resume?.();
    }
  };
  // One recording per driver: two roles leased the same device only in a misconfigured pool.
  const targets = opts.targets.filter((t, i) => opts.targets.findIndex((o) => o.driver === t.driver) === i);
  const started = await paused(async () => {
    try {
      await mkdir(dir, { recursive: true });
    } catch (err) {
      warn('start', `screen recording did not start: the artifacts dir could not be created: ${messageOf(err)}`);
      return undefined;
    }
    // A test stopped before its recordings start (a run cancel) starts none.
    if (opts.signal?.aborted) return [];
    return Promise.all(targets.map(async (t) => {
      const file = videoFileName(t.role);
      const startRequestedAt = clock.now();
      const out = await bounded(() => t.driver.startRecording(path.join(dir, videoPartFileName(file))), clock, timeoutMs, opts.signal);
      if (!out.ok) warn('start', `screen recording did not start on ${describe(t)}: ${out.why}`, t.role);
      // A start that timed out may still begin: it is stopped too, but has no video event. One that
      // failed may have left a file behind.
      if (!out.ok && !out.timedOut) await discard(file, t.role);
      return { target: t, file, startRequestedAt, startedAt: out.ok ? clock.now() : undefined, stop: out.ok || out.timedOut };
    }));
  });
  if (!started) return none;
  return {
    stop: () => paused(async () => {
      await Promise.all(started.filter((s) => s.stop).map(async (s) => {
        const calledAt = clock.now();
        const out = await bounded(() => s.target.driver.stopRecording(), clock, opts.stopTimeoutMs ?? timeoutMs);
        if (s.startedAt === undefined || !out.ok) {
          if (s.startedAt !== undefined && !out.ok) {
            warn('stop', `screen recording did not stop cleanly on ${describe(s.target)}: ${out.why}; its video is left out`, s.target.role);
          }
          await discard(s.file, s.target.role);
          return;
        }
        // A signal's cleanup or dispose may have stopped the recorder before this call: its last frame is from then.
        const sentAt = out.value?.stopSentAt;
        const stopRequestedAt = typeof sentAt === 'number' && Number.isFinite(sentAt) ? Math.min(calledAt, onClock(clock, sentAt)) : calledAt;
        emit({
          type: 'video', file: s.file, ...(s.target.role ? { device: s.target.role } : {}),
          startRequestedAt: s.startRequestedAt, startedAt: s.startedAt, stopRequestedAt, stoppedAt: clock.now(),
        });
      }));
    }),
  };
}
