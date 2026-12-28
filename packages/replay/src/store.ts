import { randomBytes } from 'node:crypto';
import { constants as fsConstants, type BigIntStats, type Stats } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { PathEscapeError, openInside } from '@apollo-run/security';
import { CACHE_SCHEMA_VERSION, cacheFileName, isUnversioned, type CacheScope } from './key.js';
import { CachedStepSchema, parseCacheFile, type CacheFile, type CachedStep, type StepEntryInput } from './schema.js';

/**
 * Why `put` did not store a step. For all but `write-failed` its previous entry under the same key is
 * removed, so it runs live next time (an older entry must never be replayed for a step whose latest
 * green run is not cached). `no-actions`: the step performed no device action (it only looked), so
 * there is nothing to replay. `detoured`: the step's run went through a recovery (a driver-refused,
 * failed or timed-out action, or a relaunch from outside the app), so its path is not one to repeat.
 * `write-failed`: the cache could not be written (a bad cache never fails a test).
 */
export type SkipReason = 'no-actions' | 'detoured' | 'not-replayable' | 'mid-step-check' | 'secret' | 'invalid' | 'write-failed';

export interface PutResult {
  /** False when the file could not be written; every step is then in `skipped`. */
  written: boolean;
  stored: number[];
  skipped: { index: number; reason: SkipReason }[];
}

/** Entries kept per step index (variants from env files, devices, params); the least recently put is evicted. */
export const MAX_VARIANTS_PER_INDEX = 4;

/**
 * Per-test step cache. Keys come from `stepKeys`; a miss is `undefined`, never an error (a corrupt
 * or unknown-version file reads as a miss and is overwritten by the next `put`). `put` and
 * `invalidateFrom` never throw on filesystem errors: they warn once and report it. Other errors
 * (bugs) propagate. `get` returns a copy: changing it never changes the cache.
 */
export interface ReplayCache {
  /** The entry for the step whose chained key is `key`, if cached for this scope. */
  get(scope: CacheScope, key: string): Promise<CachedStep | undefined>;
  /**
   * Store steps by key (several keys may share an index, up to `MAX_VARIANTS_PER_INDEX`, the least
   * recently put evicted first; putting an existing key replaces it). Steps with no actions, marked
   * `detoured`, with a `replayable: false` action, or with a string the redactor would change, are
   * not stored and their old entry under that key is removed. Entries for another app version are dropped.
   */
  put(scope: CacheScope, steps: readonly StepEntryInput[]): Promise<PutResult>;
  /** Drop every entry at `index` and later, all variants (all of them for 0). False if the file could not be changed. */
  invalidateFrom(scope: CacheScope, index: number): Promise<boolean>;
}

export interface CacheOptions {
  /** The run's secret redactor: an entry with any string it would change is not stored. */
  redact?: (text: string) => string;
  /** Called once per file and kind of problem (and once for a refused cache dir). Default: `process.emitWarning`. */
  warn?: (message: string) => void;
  /**
   * Warn once when a scope has no app version and no binary hash (default true). Set false when the
   * caller never reads such entries (the runner's `requireAppBinaryHash`, which the CLI sets): they
   * cannot replay stale actions, so the warning would only mislead.
   */
  warnUnversioned?: boolean;
}

function hasSecret(value: unknown, redact: (t: string) => string): boolean {
  if (typeof value === 'string') return redact(value) !== value;
  if (Array.isArray(value)) return value.some((v) => hasSecret(v, redact));
  if (value && typeof value === 'object') return Object.entries(value).some(([k, v]) => hasSecret(k, redact) || hasSecret(v, redact));
  return false;
}

/** The step as it may be written, or why it may not. Drops `replayable`, `detoured` and any unknown field. */
export function toCachedStep(entry: StepEntryInput, redact?: (t: string) => string): CachedStep | Exclude<SkipReason, 'write-failed'> {
  if (entry.actions.length === 0) return 'no-actions';
  if (entry.detoured) return 'detoured';
  if (entry.actions.some((a) => a.replayable === false)) return 'not-replayable';
  if (entry.checks === 'earlier') return 'mid-step-check';
  const parsed = CachedStepSchema.safeParse(entry);
  if (!parsed.success) return 'invalid';
  const step = parsed.data as CachedStep;
  if (redact && hasSecret(step, redact)) return 'secret';
  return step;
}

/** The cache directory (or one of its parents) is a symlink or not a directory: the cache is off. */
export class CacheDirRefused extends Error {
  override readonly name = 'CacheDirRefused';
}

/**
 * Errors the cache absorbs (warn and continue): filesystem errors (a string errno `code`), a
 * refused cache dir and a path that escapes it (a symlinked file). Anything else is a bug and propagates.
 */
function isCacheIoError(err: unknown): err is Error {
  return err instanceof CacheDirRefused || err instanceof PathEscapeError || (err instanceof Error && typeof (err as NodeJS.ErrnoException).code === 'string');
}

/** A file's text plus a stamp that changes whenever the file does. */
export interface RawFile {
  text: string;
  stamp: string;
}

/** Keep the last `max` entries of each index (entries are in put order), sorted by index. */
function capVariants(steps: CachedStep[], max: number): CachedStep[] {
  const count = new Map<number, number>();
  const kept: CachedStep[] = [];
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    const n = count.get(s.index) ?? 0;
    if (n >= max) continue;
    count.set(s.index, n + 1);
    kept.push(s);
  }
  // `sort` is stable, so within an index the put order (oldest first) survives.
  return kept.reverse().sort((a, b) => a.index - b.index);
}

/** Shared logic: per-file queue, parsing, merging, parsed-file memo. Subclasses only move bytes. */
abstract class BaseCache implements ReplayCache {
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #warned = new Set<string>();
  /** Parsed file per name with the stamp it was read at (undefined file: unreadable or invalid). */
  readonly #parsed = new Map<string, { stamp: string; file: CacheFile | undefined }>();
  protected readonly options: CacheOptions;

  constructor(options: CacheOptions = {}) {
    this.options = options;
  }

  /** The file's text and stamp, or undefined when it does not exist. */
  protected abstract readRaw(name: string): Promise<RawFile | undefined>;
  /** The file's current stamp without reading it, or undefined when it does not exist. */
  protected abstract stampRaw(name: string): Promise<string | undefined>;
  protected abstract writeRaw(name: string, data: string): Promise<void>;
  protected abstract removeRaw(name: string): Promise<void>;

  protected warnOnce(id: string, message: string): void {
    if (this.#warned.has(id)) return;
    this.#warned.add(id);
    const warn = this.options.warn ?? ((m: string) => process.emitWarning(m, 'ApolloReplayCache'));
    warn(message);
  }

  /** Warn once for a filesystem error or refused dir; rethrow anything else. */
  #warnError(name: string, op: string, err: unknown): void {
    if (!isCacheIoError(err)) throw err;
    if (err instanceof CacheDirRefused) this.warnOnce('dir', `replay cache disabled: ${err.message}`);
    else this.warnOnce(`${name}:${op}`, `replay cache ${name}: ${op} failed (${err.message}); continuing without it`);
  }

  #warnUnversioned(scope: CacheScope): void {
    if (this.options.warnUnversioned !== false && isUnversioned(scope)) {
      this.warnOnce('app-version', 'replay cache is not tied to an app version (version unknown, no binary hash); a new build may replay stale actions');
    }
  }

  /** Runs `fn` after every earlier operation on the same file, so read-modify-write never interleaves. */
  #serial<T>(name: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#queues.get(name) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => undefined);
    this.#queues.set(name, settled);
    void settled.then(() => {
      if (this.#queues.get(name) === settled) this.#queues.delete(name);
    });
    return next;
  }

  /** The parsed file (any test, platform or version), re-read only when its stamp changed. */
  async #parse(name: string): Promise<CacheFile | undefined> {
    let stamp: string | undefined;
    try {
      stamp = await this.stampRaw(name);
    } catch (err) {
      this.#warnError(name, 'read', err);
      return undefined;
    }
    if (stamp === undefined) {
      this.#parsed.delete(name);
      return undefined;
    }
    const memo = this.#parsed.get(name);
    if (memo && memo.stamp === stamp) return memo.file;
    let raw: RawFile | undefined;
    try {
      raw = await this.readRaw(name);
    } catch (err) {
      if (!isCacheIoError(err)) throw err;
      if (err instanceof CacheDirRefused) this.#warnError(name, 'read', err);
      else this.warnOnce(`${name}:unreadable`, `replay cache ${name} unreadable (${err.message}); treating as a miss`);
      this.#parsed.set(name, { stamp, file: undefined });
      return undefined;
    }
    if (raw === undefined) {
      this.#parsed.delete(name);
      return undefined;
    }
    const parsed = parseCacheFile(raw.text);
    if (!parsed.ok) this.warnOnce(`${name}:invalid`, `replay cache ${name}: ${parsed.reason}; treating as a miss`);
    const file = parsed.ok ? parsed.file : undefined;
    this.#parsed.set(name, { stamp: raw.stamp, file });
    return file;
  }

  /** The file for `scope` when it is valid and belongs to it (any app version), else undefined. */
  async #load(scope: CacheScope, name: string): Promise<CacheFile | undefined> {
    const file = await this.#parse(name);
    if (file && (file.testId !== scope.testId || file.platform !== scope.platform)) {
      this.warnOnce(`${name}:other-test`, `replay cache ${name} belongs to another test or platform; treating as a miss`);
      return undefined;
    }
    return file;
  }

  async #save(name: string, file: CacheFile): Promise<void> {
    try {
      if (file.steps.length === 0) await this.removeRaw(name);
      else await this.writeRaw(name, `${JSON.stringify(file, null, 2)}\n`);
    } finally {
      this.#parsed.delete(name);
    }
  }

  get(scope: CacheScope, key: string): Promise<CachedStep | undefined> {
    this.#warnUnversioned(scope);
    const name = cacheFileName(scope.testId, scope.platform);
    return this.#serial(name, async () => {
      const file = await this.#load(scope, name);
      if (!file || file.appVersion !== scope.appVersion) return undefined;
      const step = file.steps.find((s) => s.key === key);
      // A copy: the memoised file is reused by later gets and puts, so a caller's edit must not reach it.
      return step && structuredClone(step);
    });
  }

  put(scope: CacheScope, steps: readonly StepEntryInput[]): Promise<PutResult> {
    this.#warnUnversioned(scope);
    const name = cacheFileName(scope.testId, scope.platform);
    return this.#serial(name, async () => {
      const result: PutResult = { written: true, stored: [], skipped: [] };
      const byKey = new Map<string, CachedStep | undefined>();
      for (const entry of steps) {
        const cached = toCachedStep(entry, this.options.redact);
        if (typeof cached === 'string') {
          result.skipped.push({ index: entry.index, reason: cached });
          byKey.set(entry.key, undefined);
        } else {
          result.stored.push(entry.index);
          byKey.delete(entry.key); // a later duplicate counts as the most recent put
          byKey.set(entry.key, cached);
        }
      }
      try {
        const old = await this.#load(scope, name);
        const kept = old && old.appVersion === scope.appVersion ? old.steps.filter((s) => !byKey.has(s.key)) : [];
        const added = [...byKey.values()].filter((s): s is CachedStep => s !== undefined);
        const file: CacheFile = {
          schema: CACHE_SCHEMA_VERSION,
          testId: scope.testId,
          platform: scope.platform,
          appVersion: scope.appVersion,
          steps: capVariants([...kept, ...added], MAX_VARIANTS_PER_INDEX),
        };
        await this.#save(name, file);
      } catch (err) {
        this.#warnError(name, 'write', err);
        return {
          written: false,
          stored: [],
          skipped: [...result.skipped, ...result.stored.map((index) => ({ index, reason: 'write-failed' as const }))],
        };
      }
      return result;
    });
  }

  invalidateFrom(scope: CacheScope, index: number): Promise<boolean> {
    const name = cacheFileName(scope.testId, scope.platform);
    return this.#serial(name, async () => {
      try {
        const old = await this.#load(scope, name);
        if (!old) {
          if (index <= 0) await this.#save(name, { schema: CACHE_SCHEMA_VERSION, testId: scope.testId, platform: scope.platform, appVersion: scope.appVersion, steps: [] });
          return true;
        }
        const steps = old.appVersion === scope.appVersion ? old.steps.filter((s) => s.index < index) : [];
        if (steps.length !== old.steps.length) await this.#save(name, { ...old, steps });
        return true;
      } catch (err) {
        this.#warnError(name, 'write', err);
        return false;
      }
    });
  }
}

/** Cache files larger than this read as a miss. */
export const MAX_CACHE_FILE_BYTES = 8 * 1024 * 1024;

/** Where the cache lives under the workspace. */
export const CACHE_DIR_PARTS: readonly string[] = ['.apollo', 'cache'];

const IGNORED_DIR_SYNC = new Set(['EINVAL', 'EISDIR', 'EPERM', 'EBADF', 'ENOTSUP']);

async function syncDir(fh: FileHandle): Promise<void> {
  try {
    await fh.sync();
  } catch (err) {
    if (!IGNORED_DIR_SYNC.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
  }
}

async function lstatOrUndefined(p: string): Promise<Stats | undefined> {
  try {
    return await lstat(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

/**
 * Change detection for the parsed-file memo. Limits: on filesystems with coarse timestamps (FAT's
 * 2 s, some network mounts at 1 s) an external rewrite of the same size within one tick that also
 * reuses the inode is missed until the next change; our own writes always drop the memo (`#save`),
 * and our atomic rename gives a new inode, so only foreign in-place edits are affected.
 */
const stampOf = (st: BigIntStats): string => `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;

/** The identity of a directory as the lstat walk saw it. */
export interface DirIdentity {
  dev: number;
  ino: number;
}

/**
 * Open `dir` itself (`O_DIRECTORY | O_NOFOLLOW`) and check it is still the directory the walk saw.
 * A swap (symlink or another directory) since the walk throws `CacheDirRefused`. The caller owns
 * the returned handle.
 */
export async function openPinnedDir(dir: string, expected: DirIdentity): Promise<FileHandle> {
  let fh: FileHandle;
  try {
    fh = await open(dir, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0) | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOTDIR' || code === 'ENOENT') throw new CacheDirRefused(`${dir} changed after it was checked (${code})`);
    throw err;
  }
  try {
    const st = await fh.stat();
    if (st.dev !== expected.dev || st.ino !== expected.ino) throw new CacheDirRefused(`${dir} changed after it was checked`);
    return fh;
  } catch (err) {
    await fh.close();
    throw err;
  }
}

export interface FileCacheOptions extends CacheOptions {
  /** Required for the file store: the run's secret redactor. */
  redact: (text: string) => string;
  /** Directories under the root that hold the cache. Default `CACHE_DIR_PARTS` (`.apollo/cache`). */
  dirParts?: readonly string[];
}

/**
 * File-backed cache: one JSON file per test and platform under `<root>/.apollo/cache` (`root` is the
 * workspace, trusted). The directories below the root are checked (and created) one level at a time
 * with `lstat`: a symlink or non-directory there disables the cache (one warning; reads miss, writes
 * are skipped). The cache file is opened with `O_NOFOLLOW`. Writes are atomic (temp file, fsync,
 * rename, dir fsync) in the same checked directory; right before the rename, a remove and the dir
 * fsync, the directory is reopened with `O_DIRECTORY | O_NOFOLLOW` and must have the dev and inode
 * the walk saw, else the cache is refused.
 */
/** A temp file `writeRaw` creates: `.<name>.<pid>.<12 hex>.tmp`. */
const TEMP_FILE = /^\..+\.(\d+)\.[0-9a-f]{12}\.tmp$/;

/** A temp file older than this is stale even when its pid is alive (the pid may have been reused). */
export const STALE_TEMP_MS = 10 * 60_000;

/** Whether process `pid` exists (EPERM: it does, owned by someone else). */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export class FileReplayCache extends BaseCache {
  readonly root: string;
  readonly #parts: readonly string[];
  /** Set by the first write: stale temp files are swept once per store. */
  #swept = false;

  constructor(root: string, options: FileCacheOptions) {
    if (typeof options?.redact !== 'function') throw new TypeError('FileReplayCache needs a redact function');
    super(options);
    const parts = options.dirParts ?? CACHE_DIR_PARTS;
    for (const p of parts) {
      if (!p || p === '.' || p === '..' || /[/\\\0]/.test(p)) throw new TypeError(`invalid cache dir part ${JSON.stringify(p)}`);
    }
    this.root = path.resolve(root);
    this.#parts = [...parts];
  }

  /** The cache directory path (not checked). */
  get dir(): string {
    return path.join(this.root, ...this.#parts);
  }

  /** Walk the cache dir below the root with `lstat`, refusing symlinks; create missing levels when asked. */
  async #checkedDir(create: boolean): Promise<{ dir: string; id: DirIdentity } | undefined> {
    let cur = this.root;
    let id: DirIdentity | undefined;
    for (const part of this.#parts) {
      cur = path.join(cur, part);
      let st = await lstatOrUndefined(cur);
      if (!st) {
        if (!create) return undefined;
        try {
          await mkdir(cur, { mode: 0o755 });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        }
        st = await lstat(cur);
      }
      if (st.isSymbolicLink()) throw new CacheDirRefused(`${cur} is a symlink`);
      if (!st.isDirectory()) throw new CacheDirRefused(`${cur} is not a directory`);
      id = { dev: st.dev, ino: st.ino };
    }
    if (!id) {
      const st = await lstat(cur); // no parts: the dir is the (trusted) root itself
      id = { dev: st.dev, ino: st.ino };
    }
    return { dir: cur, id };
  }

  /**
   * Run `fn` with the cache dir pinned: it must still be the directory the walk saw. Windows has no
   * `O_NOFOLLOW` and cannot open a directory this way, so there `fn` runs unpinned.
   */
  async #pinned<T>(checked: { dir: string; id: DirIdentity }, fn: (fh: FileHandle | undefined) => Promise<T>): Promise<T> {
    if (process.platform === 'win32') return fn(undefined);
    const fh = await openPinnedDir(checked.dir, checked.id);
    try {
      return await fn(fh);
    } finally {
      await fh.close();
    }
  }

  protected async stampRaw(name: string): Promise<string | undefined> {
    const dir = (await this.#checkedDir(false))?.dir;
    if (!dir) return undefined;
    try {
      return stampOf(await lstat(path.join(dir, name), { bigint: true }));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
  }

  protected async readRaw(name: string): Promise<RawFile | undefined> {
    const dir = (await this.#checkedDir(false))?.dir;
    if (!dir) return undefined;
    let fh;
    try {
      fh = await openInside(dir, [name], fsConstants.O_RDONLY);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    try {
      const st = await fh.stat({ bigint: true });
      if (st.size > BigInt(MAX_CACHE_FILE_BYTES)) throw Object.assign(new Error(`larger than ${MAX_CACHE_FILE_BYTES} bytes`), { code: 'EFBIG' });
      return { text: await fh.readFile('utf8'), stamp: stampOf(st) };
    } finally {
      await fh.close();
    }
  }

  /**
   * Remove temp files a crashed writer left behind: regular files (never links or directories)
   * named like `writeRaw`'s temp files, of another process that is gone or older than
   * STALE_TEMP_MS. Best effort: an error stops the sweep and never fails the write.
   */
  async #sweepStale(checked: { dir: string; id: DirIdentity }): Promise<void> {
    const { dir } = checked;
    try {
      const now = Date.now();
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const m = TEMP_FILE.exec(entry.name);
        if (!m || !entry.isFile()) continue;
        const pid = Number(m[1]);
        // pid 0 or below would address a process group in process.kill.
        if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue;
        const st = await lstatOrUndefined(path.join(dir, entry.name));
        if (!st || !st.isFile()) continue;
        if (pidAlive(pid) && now - st.mtimeMs <= STALE_TEMP_MS) continue;
        // rm never follows a link: a file swapped for one after the lstat loses the link only.
        await this.#pinned(checked, () => rm(path.join(dir, entry.name), { force: true }));
      }
    } catch {
      // Best effort: a sweep that fails leaves the files for the next run.
    }
  }

  protected async writeRaw(name: string, data: string): Promise<void> {
    const checked = (await this.#checkedDir(true))!;
    const { dir } = checked;
    if (!this.#swept) {
      this.#swept = true;
      await this.#sweepStale(checked);
    }
    const tmp = `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    const fh = await openInside(dir, [tmp], fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o644);
    try {
      try {
        await fh.writeFile(data, 'utf8');
        await fh.sync();
      } finally {
        await fh.close();
      }
      await this.#pinned(checked, () => rename(path.join(dir, tmp), path.join(dir, name)));
    } catch (err) {
      // Not when the dir was swapped: the temp name would now resolve somewhere else.
      if (!(err instanceof CacheDirRefused)) await rm(path.join(dir, tmp), { force: true });
      throw err;
    }
    await this.#pinned(checked, async (fh) => {
      if (fh) await syncDir(fh);
    });
  }

  protected async removeRaw(name: string): Promise<void> {
    const checked = await this.#checkedDir(false);
    if (!checked) return;
    await this.#pinned(checked, () => rm(path.join(checked.dir, name), { force: true }));
  }
}

/** In-memory cache with the same parsing and secret rules, for tests. `raw` exposes the stored file text. */
export class MemoryReplayCache extends BaseCache {
  readonly raw = new Map<string, string>();
  #seq = 0;
  readonly #written = new Map<string, { text: string; stamp: string }>();

  /** Stamp changes when `raw` is edited directly or through the cache. */
  #stamp(name: string): string | undefined {
    const text = this.raw.get(name);
    if (text === undefined) return undefined;
    const last = this.#written.get(name);
    if (last && last.text === text) return last.stamp;
    const stamp = String(++this.#seq);
    this.#written.set(name, { text, stamp });
    return stamp;
  }

  protected stampRaw(name: string): Promise<string | undefined> {
    return Promise.resolve(this.#stamp(name));
  }

  protected readRaw(name: string): Promise<RawFile | undefined> {
    const stamp = this.#stamp(name);
    return Promise.resolve(stamp === undefined ? undefined : { text: this.raw.get(name)!, stamp });
  }

  protected writeRaw(name: string, data: string): Promise<void> {
    this.raw.set(name, data);
    return Promise.resolve();
  }

  protected removeRaw(name: string): Promise<void> {
    this.raw.delete(name);
    return Promise.resolve();
  }
}
