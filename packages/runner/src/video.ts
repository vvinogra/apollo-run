// Screen recording of one attempt (`RunTestInput.recordVideo`): one video per device, started
// before the first step and stopped after teardown. Recording never changes a test's result: a
// device that cannot record (a real iOS device), a recorder that fails or does not answer in time,
// or no dir to record into is a `recording` warning event, and the test goes on.
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import type { Driver } from '@appolo/devices';
import type { Clock } from './budget.js';

/** The video of a one-device test, next to its events.jsonl. */
export const VIDEO_FILE = 'video.mp4';
/** How long one startRecording or stopRecording call may take before runTest stops waiting for it. */
export const DEFAULT_RECORDING_TIMEOUT_MS = 10_000;

/** `video.mp4`, or `video-<role>.mp4` for a role of a multi-device test (a role name is a safe file name part). */
export const videoFileName = (role?: string): string => (role ? `video-${role}.mp4` : VIDEO_FILE);

/**
 * A recording that ended cleanly, emitted after it stopped (after teardown, before the result):
 * its file in the attempt's dir, the role (multi-device), and when it started and stopped on the
 * budget's clock (epoch ms with the real clock), the same clock as each `step-start`'s `at`.
 * `startedAt` is taken when `startRecording` resolved: the first frame can be a few hundred ms
 * either side of it.
 */
export interface VideoEvent {
  type: 'video';
  file: string;
  device?: string;
  startedAt: number;
  stoppedAt: number;
}

/** A recording that did not start or did not stop cleanly (no `video` event for it then). Never fails the test. */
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
  emit(event: VideoEvent | RecordingEvent): void;
  /** Masks secret values in warning messages. */
  scrub(text: string): string;
}

export interface Recordings {
  /** Stop every recording that was started (or whose start did not answer in time), each bounded by `timeoutMs`. Never rejects. */
  stop(): Promise<void>;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** `call()`, or a failure once `ms` have passed on `clock`. Never rejects. */
async function bounded(call: () => Promise<unknown>, clock: Clock, ms: number): Promise<{ ok: true } | { ok: false; why: string; timedOut: boolean }> {
  let timer: unknown;
  // The real clock's timers are unref'd: hold the process while waiting on one.
  const keepAlive = clock.real ? setInterval(() => {}, 2 ** 31 - 1) : undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(call).then(() => ({ ok: true as const }), (err: unknown) => ({ ok: false as const, why: messageOf(err), timedOut: false })),
      new Promise<{ ok: false; why: string; timedOut: boolean }>((resolve) => {
        timer = clock.setTimeout(() => resolve({ ok: false, why: `no answer after ${ms} ms`, timedOut: true }), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clock.clearTimeout(timer);
    if (keepAlive) clearInterval(keepAlive);
  }
}

const describe = (t: RecordingTarget): string => {
  const id = t.driver.device?.id ?? 'the device';
  return t.role ? `role ${t.role} (${id})` : id;
};

/**
 * Start recording every target into `dir`, at once. Resolves when each start has answered or
 * timed out; a failed one is a `recording` warning.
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
  try {
    await mkdir(dir, { recursive: true });
  } catch (err) {
    warn('start', `screen recording did not start: the artifacts dir could not be created: ${messageOf(err)}`);
    return none;
  }
  // One recording per driver: two roles leased the same device only in a misconfigured pool.
  const targets = opts.targets.filter((t, i) => opts.targets.findIndex((o) => o.driver === t.driver) === i);
  const started = await Promise.all(targets.map(async (t) => {
    const file = videoFileName(t.role);
    const out = await bounded(() => t.driver.startRecording(path.join(dir, file)), clock, timeoutMs);
    if (!out.ok) warn('start', `screen recording did not start on ${describe(t)}: ${out.why}`, t.role);
    // A start that timed out may still begin: it is stopped too, but has no video event.
    return { target: t, file, startedAt: out.ok ? clock.now() : undefined, stop: out.ok || out.timedOut };
  }));
  return {
    stop: async () => {
      await Promise.all(started.filter((s) => s.stop).map(async (s) => {
        const out = await bounded(() => s.target.driver.stopRecording(), clock, timeoutMs);
        if (s.startedAt === undefined) return;
        if (!out.ok) {
          warn('stop', `screen recording did not stop cleanly on ${describe(s.target)}: ${out.why}; its video is left out`, s.target.role);
          return;
        }
        emit({ type: 'video', file: s.file, ...(s.target.role ? { device: s.target.role } : {}), startedAt: s.startedAt, stoppedAt: clock.now() });
      }));
    },
  };
}
