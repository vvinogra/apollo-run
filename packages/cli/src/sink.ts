import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { ArtifactSink } from '@appolo/runner';

export interface JsonlSinkOptions {
  /** Masks secret values; applied to every line written. */
  scrub?: (text: string) => string;
  /** Artifact paths are reported relative to this directory when they are inside it. */
  relativeTo?: string;
}

export const EVENTS_FILE = 'events.jsonl';

/** A `${secrets.x}` placeholder: in a step's text, or where `scrub` masked a secret value. */
const SECRET_PLACEHOLDER = /\$\{secrets\.[A-Za-z0-9_-]+\}/;

/**
 * A per-test artifact sink: every event, then the result, as one JSON line each in
 * `<dir>/events.jsonl`. Screenshots are written next to it as `screenshot-0001.png`, ... and the
 * event keeps `{ file, bytes }` instead of the bytes; other binary fields keep only `{ bytes }`.
 * Each line goes through `scrub`, so a secret that leaked into screen text or a message is masked.
 * Creates `dir`.
 *
 * Screenshots are pixels and cannot be scrubbed. Once a written line holds a `${secrets.x}`
 * placeholder (a step whose text references a secret, a typed secret, or a secret value that
 * `scrub` masked), every later screenshot of the test is omitted: the event keeps
 * `{ omitted: 'secret', bytes }` and no file is written, since the secret may stay on screen.
 * Limitation: a secret the app shows without the test referencing or typing it, and without its
 * value appearing in any text the sink sees, is not detected, and such screenshots are kept.
 */
export function jsonlSink(dir: string, opts: JsonlSinkOptions = {}): ArtifactSink {
  const scrub = opts.scrub ?? ((s: string) => s);
  mkdirSync(dir, { recursive: true });
  const events = path.join(dir, EVENTS_FILE);
  writeFileSync(events, '');
  const files = [events];
  let shots = 0;
  let secretSeen = false;
  const replacer = (key: string, value: unknown): unknown => {
    if (!(value instanceof Uint8Array)) return value;
    if (key !== 'screenshot') return { bytes: value.byteLength };
    if (secretSeen) return { omitted: 'secret', bytes: value.byteLength };
    const name = `screenshot-${String(++shots).padStart(4, '0')}.png`;
    writeFileSync(path.join(dir, name), value);
    files.push(path.join(dir, name));
    return { file: name, bytes: value.byteLength };
  };
  const write = (record: unknown): void => {
    const line = scrub(JSON.stringify(record, replacer));
    if (SECRET_PLACEHOLDER.test(line)) secretSeen = true;
    appendFileSync(events, `${line}\n`);
  };
  const shown = (file: string): string => {
    if (!opts.relativeTo) return file;
    const rel = path.relative(opts.relativeTo, file);
    return rel.startsWith('..') || path.isAbsolute(rel) ? file : rel.split(path.sep).join('/');
  };
  return {
    onEvent: (event) => write(event),
    finish: (result) => write({ type: 'result', result }),
    artifacts: () => files.map(shown),
  };
}
