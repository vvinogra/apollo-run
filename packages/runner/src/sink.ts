import { appendFileSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ArtifactSink, TestResult } from './run-test.js';

export interface JsonlSinkOptions {
  /** Masks secret values; applied to every line written. */
  scrub?: (text: string) => string;
  /** Artifact paths are reported relative to this directory when they are inside it. */
  relativeTo?: string;
  /** Other files of the test that its result says were written (absolute), listed by `artifacts()` after the sink's own. */
  resultArtifacts?: (result: TestResult) => readonly string[];
}

export const EVENTS_FILE = 'events.jsonl';

/** The videos runTest records next to events.jsonl (`recordVideo`): `video.mp4`, `video-<role>.mp4`. */
const VIDEO_FILE = /^video(-[a-z][a-z0-9_-]*)?\.mp4$/;

/** A `${secrets.x}` placeholder: in a step's text, or where `scrub` masked a secret value. */
const SECRET_PLACEHOLDER = /\$\{secrets\.[A-Za-z0-9_-]+\}/;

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
 * Videos (`--record-video`): runTest records them into `dir` and emits a `video` event once one
 * stopped cleanly, after the attempt's last step. The file is listed in `artifacts()`. A video
 * holds every frame of the attempt, so when any line of the attempt held a secret placeholder the
 * file is deleted and the event keeps `{ omitted: 'secret' }` instead of `file`.
 */
export function jsonlSink(dir: string, opts: JsonlSinkOptions = {}): ArtifactSink {
  const scrub = opts.scrub ?? ((s: string) => s);
  mkdirSync(dir, { recursive: true });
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
  /** A `video` event: its file listed, or deleted and left out after a secret. */
  const video = (record: { file?: unknown }): unknown => {
    const file = typeof record.file === 'string' && VIDEO_FILE.test(record.file) ? path.join(dir, record.file) : undefined;
    if (file === undefined) return record;
    if (secretSeen) {
      rmSync(file, { force: true });
      const { file: _left, ...rest } = record;
      return { ...rest, omitted: 'secret' };
    }
    if (existsSync(file)) files.push(file);
    return record;
  };
  const write = (record: unknown): void => {
    if (!secretSeen && SECRET_PLACEHOLDER.test(scrub(JSON.stringify(record, sizes)))) secretSeen = true;
    if (typeof record === 'object' && record !== null && (record as { type?: unknown }).type === 'video') record = video(record);
    const line = scrub(JSON.stringify(record, replacer));
    appendFileSync(events, `${line}\n`);
  };
  const shown = (file: string): string => {
    if (!opts.relativeTo) return file;
    const rel = path.relative(opts.relativeTo, file);
    return rel.startsWith('..') || path.isAbsolute(rel) ? file : rel.split(path.sep).join('/');
  };
  return {
    onEvent: (event) => write(event),
    finish: (result) => {
      extra = opts.resultArtifacts?.(result) ?? [];
      write({ type: 'result', result });
    },
    artifacts: () => [...files, ...extra].map(shown),
  };
}
