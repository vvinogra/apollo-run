import { appendFileSync, closeSync, createReadStream, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { redactDeep } from './memory.js';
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

/** Where the masked copy of events.jsonl is written before it replaces it (a dot-name, never served). */
const EVENTS_REWRITE_FILE = `.${EVENTS_FILE}.part`;

/** A screenshot the sink wrote (`screenshot-0001.png`, ...). */
const SHOT_FILE = /^screenshot-\d{4,}\.png$/;

/** The network capture's HAR next to events.jsonl, as `TestResult.network.har` names it (`network.har`). */
const HAR_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*\.har$/;
/** The name @apollo-run/network writes it under (NETWORK_HAR_FILE). */
const DEFAULT_HAR = 'network.har';

/** The videos runTest records next to events.jsonl (`recordVideo`): `video.mp4`, `video-<role>.mp4`. */
const VIDEO_FILE = /^video(-[a-z][a-z0-9_-]*)?\.mp4$/;

/** A `${secrets.x}` placeholder: in a step's text, or where `scrub` masked a secret value. */
const SECRET_PLACEHOLDER = /\$\{secrets\.[A-Za-z0-9_-]+\}/;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Write all of `text` at `fd`'s position: writeSync may write fewer bytes than asked. */
function writeAll(fd: number, text: string): void {
  const data = Buffer.from(text, 'utf8');
  for (let at = 0; at < data.length;) {
    const n = writeSync(fd, data, at, data.length - at);
    if (!(n > 0)) throw new Error(`a write of ${data.length - at} bytes wrote nothing`);
    at += n;
  }
}

/** `value` with `f` applied to every string in it, through arrays and plain objects (a parsed HAR). */
function mapAllStrings(value: unknown, f: (s: string) => string): unknown {
  if (typeof value === 'string') return f(value);
  if (Array.isArray(value)) return value.map((v) => mapAllStrings(v, f));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapAllStrings(v, f)]));
  return value;
}

/** Whether `redact` (applied as redactDeep applies it) changes any string of `value`. */
function holdsValue(value: unknown, redact: (text: string) => string): boolean {
  let hit = false;
  redactDeep(value, (text) => {
    if (!hit && redact(text) !== text) hit = true;
    return text;
  });
  return hit;
}

/**
 * The observations in `value` (objects with a written `screenshot` and a `hierarchy`) whose
 * hierarchy holds a value `redact` masks: each screenshot becomes `{ omitted: 'memory', bytes }`
 * in place, and its file name is added to `withheld`.
 */
function withholdShots(value: unknown, redact: (text: string) => string, withheld: string[]): void {
  if (Array.isArray(value)) {
    for (const v of value) withholdShots(v, redact, withheld);
    return;
  }
  if (!isRecord(value)) return;
  const shot = value.screenshot;
  if (isRecord(shot) && typeof shot.file === 'string' && SHOT_FILE.test(shot.file) && 'hierarchy' in value && holdsValue(value.hierarchy, redact)) {
    withheld.push(shot.file);
    value.screenshot = { omitted: 'memory', ...(typeof shot.bytes === 'number' ? { bytes: shot.bytes } : {}) };
  }
  for (const [key, v] of Object.entries(value)) if (key !== 'screenshot') withholdShots(v, redact, withheld);
}

/** What a rewrite of events.jsonl leaves out: screenshot and video files to delete once it is in place. */
interface Withheld {
  shots: string[];
  videos: string[];
}

/**
 * One events.jsonl line with every string `redact` masks replaced (redactDeep: fixed codes, file
 * names and hashes are kept, so the line still parses as it did), and the screenshots of
 * observations whose hierarchy held a value left out (withholdShots). Once a screenshot of the
 * file was left out, a kept video's line (held until `finish`, so after every observation) becomes
 * `{ omitted: 'memory' }`: the video has the same pixels. The result line gets
 * `memoryMasked: keys` (the names of the values `redact` masks, sorted; never the values). A line
 * that changes in nothing is returned as it was; one that is not JSON (never written by the sink)
 * is masked as text.
 */
function maskLine(line: string, redact: (text: string) => string, withheld: Withheld, keys: readonly string[]): string {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return redact(line);
  }
  const before = withheld.shots.length;
  withholdShots(record, redact, withheld.shots);
  let changed = withheld.shots.length > before;
  if (withheld.shots.length > 0 && isRecord(record) && record.type === 'video' && typeof record.file === 'string' && VIDEO_FILE.test(record.file)) {
    const { file, ...rest } = record;
    withheld.videos.push(file);
    record = { ...rest, omitted: 'memory' };
    changed = true;
  }
  const masked = redactDeep(record, (text) => {
    const out = redact(text);
    if (out !== text) changed = true;
    return out;
  });
  if (isRecord(masked) && masked.type === 'result') {
    masked.memoryMasked = [...keys];
    changed = true;
  }
  return changed ? JSON.stringify(masked) : line;
}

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
 *
 * Remembered values (`finish`'s `redactMemory`, set by runTest only when the attempt's memory holds
 * values, so a test without memory pays nothing): runTest masks every event from a `remember`
 * step's read on, but the events before it went out holding what was on screen (a step whose
 * screen showed the one-time code it later remembers, the model's reasoning about it). After the
 * result line, `finish` rewrites events.jsonl through `redactMemory`: line by line (one line in
 * memory at a time, each written in full), into `.events.jsonl.part`, synced, then renamed over
 * events.jsonl, so a reader sees the old file or the new one, never a mix (report-web's live tail
 * sees a new file and reads it again). Strings are masked as runTest masks events (`redactDeep`:
 * fixed codes, hashes, model ids and file names are kept, so a value that is such a word never
 * breaks the parse); the result line gets `memoryMasked: [<key>, ...]`, the names of the values it
 * was masked with (sorted; never the values), which says none of those is left in the file's text
 * (a reader checks another attempt's keys against it: see `remask`). A screenshot is pixels: one whose observation's recorded hierarchy held a
 * stored value (in a step's text, label, hint or id) is withheld: its file is deleted, it is left
 * out of `artifacts()`, and the event keeps `{ omitted: 'memory', bytes }`. One whose hierarchy did
 * not hold it is kept, even though the value may be in its pixels (an image, a web view the
 * hierarchy cannot read). Once one screenshot of the attempt is withheld, its kept videos are
 * deleted too (they hold the same frames): the `video` event keeps `{ omitted: 'memory' }` instead
 * of `file`. Screenshots taken after the read keep the rule of runTest: their hierarchy is masked
 * and they are kept, as a remembered value is not a secret (secrets omit them, above). The HAR the
 * result names (`network.har`, written by the network capture with the test's scrub) is read, its
 * strings masked, and written back the same way (`.network.har.part`, mode 0600) when that changed
 * any.
 *
 * `remask` (runSuite, once every attempt of the test has ended) does the same again with the values
 * every attempt of the test remembered, so an attempt that failed before its `remember` step, whose
 * screen showed the value another attempt read, holds it nowhere either, and its result line lists
 * every attempt's keys in `memoryMasked`. A remask that fails leaves the list `finish` wrote (this
 * attempt's own keys, or none), so a reader (inspect_trace) still counts the keys other attempts
 * remembered that it does not name as not masked. Keys are names: another attempt's different value
 * under a name this attempt also remembered is taken as masked when only that remask failed.
 *
 * Residuals: a process that exits before `finish` (a crash, a second Ctrl-C) or during the rewrite
 * leaves events.jsonl as it was written, with the values in the events before the read (a leftover
 * `.part` file is deleted when a sink is next created for the dir); a rewrite that fails (disk
 * full, a reader holding the file open on Windows) is a warning and leaves it too, with the
 * `memoryMasked` it had (none after `finish`); a screenshot or video that cannot be deleted is a warning (its event says
 * omitted). A value in another form than its plain text (URL-encoded in a request) is not masked.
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
  // A masked copy an earlier run left half-written (its process exited while rewriting).
  remove(EVENTS_REWRITE_FILE);
  remove(`.${DEFAULT_HAR}.part`);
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
  /** events.jsonl again, with every stored remembered value masked (see the top of this function). */
  const rewrite = async (redact: (text: string) => string, keys: readonly string[]): Promise<void> => {
    const part = path.join(dir, EVENTS_REWRITE_FILE);
    const withheld: Withheld = { shots: [], videos: [] };
    const input = createReadStream(events, { encoding: 'utf8' });
    let fd: number | undefined;
    try {
      fd = openSync(part, 'w');
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        if (line !== '') writeAll(fd, `${maskLine(line, redact, withheld, keys)}\n`);
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(part, events);
    } catch (err) {
      if (fd !== undefined) {
        try {
          closeSync(fd);
        } catch {
          // Already reported: the rewrite failed.
        }
      }
      remove(EVENTS_REWRITE_FILE);
      warn(`${events} could not be rewritten with the remembered values masked, so the events before each remember step may still hold its value: ${messageOf(err)}`);
      return;
    } finally {
      input.destroy();
    }
    for (const name of [...withheld.shots, ...withheld.videos]) {
      const at = files.indexOf(path.join(dir, name));
      if (at >= 0) files.splice(at, 1);
      remove(name);
    }
  };
  /** The HAR `finish`'s result names (`network.har`), if any. */
  let har: string | undefined;
  /** The HAR again, with every stored remembered value masked, when it holds one (see the top of this function). */
  const rewriteHar = (redact: (text: string) => string): void => {
    if (har === undefined) return;
    const file = path.join(dir, har);
    const part = path.join(dir, `.${har}.part`);
    try {
      let text: string;
      try {
        text = readFileSync(file, 'utf8');
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw err;
      }
      const parsed: unknown = JSON.parse(text);
      let changed = false;
      const masked = mapAllStrings(parsed, (t) => {
        const out = redact(t);
        if (out !== t) changed = true;
        return out;
      });
      if (!changed) return;
      const fd = openSync(part, 'w', 0o600);
      try {
        writeAll(fd, `${JSON.stringify(masked, null, 2)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(part, file);
    } catch (err) {
      remove(`.${har}.part`);
      // Never the parser's message: it can quote the file.
      const why = err instanceof SyntaxError ? 'it is not JSON' : messageOf(err);
      warn(`${file} could not be rewritten with the remembered values masked, so it may still hold them: ${why}`);
    }
  };
  /** Everything stored for the attempt, masked again with `redact`, which masks the values of `keys`. */
  const mask = async (redact: (text: string) => string, keys: readonly string[] = []): Promise<void> => {
    await rewrite(redact, [...new Set(keys)].sort());
    rewriteHar(redact);
  };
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
    finish: (result, saved) => {
      extra = opts.resultArtifacts?.(result) ?? [];
      const last = { type: 'result', result };
      const harName = result.network?.har;
      if (typeof harName === 'string' && HAR_FILE.test(harName)) har = harName;
      // The result can reveal a secret too: known before any video is kept.
      noteSecret(last);
      for (const v of held.splice(0)) {
        noteSecret(v);
        write(video(v));
      }
      write(last);
      // Whatever recording of the attempt is still here was not kept; after a secret, none is.
      sweep(secretSeen);
      // Only an attempt whose memory holds values: the events before its remember steps may hold them.
      if (saved?.redactMemory) return mask(saved.redactMemory, saved.memoryKeys);
    },
    // The values other attempts of the test remembered (runSuite, after the last attempt).
    remask: (redact, keys) => mask(redact, keys),
    artifacts: () => [...files, ...extra].map(shown),
  };
}
