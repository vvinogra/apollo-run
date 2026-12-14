import { appendFileSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ArtifactSink, TestResult } from './run-test.js';
import { VIDEO_PART_FILE, videoPartFileName } from './video.js';

export interface JsonlSinkOptions {
  /** Masks secret values; applied to every line written. */
  scrub?: (text: string) => string;
  /** Artifact paths are reported relative to this directory when they are inside it. */
  relativeTo?: string;
  /** Other files of the test that its result says were written (absolute), listed by `artifacts()` after the sink's own. */
  resultArtifacts?: (result: TestResult) => readonly string[];
  /** A video file that could not be renamed or deleted (scrubbed by the caller). Default: ignored. */
  warn?: (message: string) => void;
}

export const EVENTS_FILE = 'events.jsonl';

/** The videos runTest records next to events.jsonl (`recordVideo`): `video.mp4`, `video-<role>.mp4`. */
const VIDEO_FILE = /^video(-[a-z][a-z0-9_-]*)?\.mp4$/;

/** A `${secrets.x}` placeholder: in a step's text, or where `scrub` masked a secret value. */
const SECRET_PLACEHOLDER = /\$\{secrets\.[A-Za-z0-9_-]+\}/;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * A per-test artifact sink: every event, then the result, as one JSON line each in
 * `<dir>/events.jsonl`. Screenshots are written next to it as `screenshot-0001.png`, ... and the
 * event keeps `{ file, bytes }` instead of the bytes; other binary fields keep only `{ bytes }`.
 * Each line goes through `scrub`, so a secret that leaked into screen text or a message is masked.
 * Creates `dir`.
 *
 * Screenshots are pixels and cannot be scrubbed. Once a line holds a `${secrets.x}` placeholder
 * (a step whose text references a secret, a typed secret, or a secret value that `scrub` masked),
 * that line's own screenshot and every later one of the test is omitted: the event keeps
 * `{ omitted: 'secret', bytes }` and no file is written, since the secret may stay on screen.
 * Limitation: a secret the app shows without the test referencing or typing it, and without its
 * value appearing in any text the sink sees, is not detected, and such screenshots are kept.
 *
 * Videos (`--record-video`, `handlesVideo`): runTest does not record a test that uses secrets,
 * records the others into `dir` under a dot-name (`.video.mp4.part`, which the report server never
 * serves) and emits a `video` event once one stopped cleanly, after the attempt's last step. The
 * sink holds that event until `finish`, so the result line is checked for a secret too, then keeps
 * the video only when no line of the attempt held a secret placeholder: it renames the file to
 * `video.mp4` and lists it in `artifacts()`. Otherwise the event keeps `{ omitted: 'secret' }`
 * instead of `file`, and the file is already gone: the first line that holds a secret deletes the
 * attempt's part files at once, while they are still being recorded (on POSIX the recorder goes on
 * writing to a file no name reaches, which is freed when it stops), so no later exit can leave
 * them behind. A rename that fails is a warning and the event keeps `{ omitted: 'error', message }`:
 * its line is always written. `finish` also deletes every part file still in `dir` (a recording
 * that never got its event). One left by a process that exited before `finish` (a second Ctrl-C)
 * stays a dot-file and is deleted when a sink is next created for the same dir, as are the videos
 * an earlier run kept there: a video in the dir is always this attempt's.
 *
 * Windows: the dot-name does not hide a part file there (only the report server refuses to serve
 * it), and one the recorder still has open cannot be deleted (EBUSY): that is a warning, and
 * `finish`, after the recorder stopped, deletes it.
 */
export function jsonlSink(dir: string, opts: JsonlSinkOptions = {}): ArtifactSink {
  const scrub = opts.scrub ?? ((s: string) => s);
  const warn = (message: string): void => opts.warn?.(scrub(message));
  mkdirSync(dir, { recursive: true });
  /**
   * Delete `name` in `dir`; false (and a warning) when that failed. `busy`: what to add when the
   * file is open elsewhere (EBUSY, Windows: a recorder still writing it).
   */
  const remove = (name: string, busy?: string): boolean => {
    try {
      rmSync(path.join(dir, name), { force: true });
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      warn(`${path.join(dir, name)} could not be deleted: ${messageOf(err)}${busy !== undefined && code === 'EBUSY' ? `; ${busy}` : ''}`);
      return false;
    }
  };
  /** Delete the part files in `dir` (and, `videos`, the kept videos too). */
  const sweep = (videos: boolean, busy?: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      warn(`${dir} could not be listed to delete its unkept recordings: ${messageOf(err)}`);
      return;
    }
    for (const name of names) {
      if (VIDEO_PART_FILE.test(name) || (videos && VIDEO_FILE.test(name))) remove(name, busy);
    }
  };
  // A recording an earlier run left unkept (its process exited before the sink finished), and the
  // videos an earlier run kept: this attempt keeps its own or none.
  sweep(true);
  const events = path.join(dir, EVENTS_FILE);
  writeFileSync(events, '');
  const files = [events];
  let extra: readonly string[] = [];
  let shots = 0;
  let secretSeen = false;
  // Pass 1 writes no files: every binary field becomes `{ bytes }`, so the scrubbed text can be
  // checked for a secret placeholder before deciding whether this event's own screenshot is kept.
  const sizes = (_key: string, value: unknown): unknown =>
    value instanceof Uint8Array ? { bytes: value.byteLength } : value;
  // Pass 2 writes or omits screenshots, using the decision from pass 1.
  const replacer = (key: string, value: unknown): unknown => {
    if (!(value instanceof Uint8Array)) return value;
    if (key !== 'screenshot') return { bytes: value.byteLength };
    if (secretSeen) return { omitted: 'secret', bytes: value.byteLength };
    const name = `screenshot-${String(++shots).padStart(4, '0')}.png`;
    writeFileSync(path.join(dir, name), value);
    files.push(path.join(dir, name));
    return { file: name, bytes: value.byteLength };
  };
  /** A held `video` event, at `finish`: its file kept and listed, or deleted and left out. */
  const video = (record: { file?: unknown }): unknown => {
    const name = typeof record.file === 'string' && VIDEO_FILE.test(record.file) ? record.file : undefined;
    if (name === undefined) return record;
    const { file: _left, ...rest } = record;
    const part = videoPartFileName(name);
    if (secretSeen) {
      remove(part);
      remove(name);
      return { ...rest, omitted: 'secret' };
    }
    try {
      renameSync(path.join(dir, part), path.join(dir, name));
    } catch (err) {
      warn(`the video ${path.join(dir, name)} could not be kept: ${messageOf(err)}`);
      remove(part);
      // The line names no path: the code (ENOENT, ...) is enough to say why.
      return { ...rest, omitted: 'error', message: `the video could not be kept: ${(err as NodeJS.ErrnoException).code ?? messageOf(err)}` };
    }
    files.push(path.join(dir, name));
    return record;
  };
  const noteSecret = (record: unknown): void => {
    if (secretSeen || !SECRET_PLACEHOLDER.test(scrub(JSON.stringify(record, sizes)))) return;
    secretSeen = true;
    // The recording may show it: deleted now, while it is still being recorded, so that no exit
    // before `finish` can leave it behind. One the recorder holds open on Windows goes at `finish`.
    sweep(false, 'it is deleted when the test finishes');
  };
  const write = (record: unknown): void => {
    noteSecret(record);
    const line = scrub(JSON.stringify(record, replacer));
    appendFileSync(events, `${line}\n`);
  };
  const isVideo = (record: unknown): record is { type: 'video'; file?: unknown } =>
    typeof record === 'object' && record !== null && (record as { type?: unknown }).type === 'video';
  /** `video` events, held until `finish`. */
  const held: { type: 'video'; file?: unknown }[] = [];
  const shown = (file: string): string => {
    if (!opts.relativeTo) return file;
    const rel = path.relative(opts.relativeTo, file);
    return rel.startsWith('..') || path.isAbsolute(rel) ? file : rel.split(path.sep).join('/');
  };
  return {
    handlesVideo: true,
    onEvent: (event) => {
      if (isVideo(event)) held.push(event);
      else write(event);
    },
    finish: (result) => {
      extra = opts.resultArtifacts?.(result) ?? [];
      const last = { type: 'result', result };
      // The result can reveal a secret too: known before any video is kept.
      noteSecret(last);
      for (const v of held.splice(0)) {
        noteSecret(v);
        write(video(v));
      }
      write(last);
      // Whatever recording of the attempt is still here was not kept; after a secret, none is.
      sweep(secretSeen);
    },
    artifacts: () => [...files, ...extra].map(shown),
  };
}
