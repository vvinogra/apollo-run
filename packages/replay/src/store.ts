import { randomBytes } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { openInside, safeJoin } from '@appolo/security';
import { CACHE_SCHEMA_VERSION, cacheFileName, type CacheScope } from './key.js';
import { CachedStepSchema, parseCacheFile, type CacheFile, type CachedStep, type StepEntryInput } from './schema.js';

/** Why `put` did not store a step. Its previous entry is removed, so the step runs live next time. */
export type SkipReason = 'not-replayable' | 'secret' | 'invalid';

export interface PutResult {
  stored: number[];
  skipped: { index: number; reason: SkipReason }[];
}

/**
 * Per-test step cache. Keys come from `stepKeys`; a miss is `undefined`, never an error (a corrupt
 * or unknown-version file reads as a miss and is overwritten by the next `put`).
 */
export interface ReplayCache {
  /** The entry for the step whose chained key is `key`, if cached for this scope. */
  get(scope: CacheScope, key: string): Promise<CachedStep | undefined>;
  /**
   * Store steps (one entry per index; an existing entry at that index is replaced). Steps with a
   * `replayable: false` action, or with a string the redactor would change, are not stored.
   * Entries for another app version are dropped.
   */
  put(scope: CacheScope, steps: readonly StepEntryInput[]): Promise<PutResult>;
  /** Drop the entries at `index` and later (all of them for 0). */
  invalidateFrom(scope: CacheScope, index: number): Promise<void>;
}

export interface CacheOptions {
  /** The run's secret redactor: an entry with any string it would change is not stored. */
  redact?: (text: string) => string;
  /** Called once per file per store when a file is unreadable (it then reads as a miss). Default: `process.emitWarning`. */
  warn?: (message: string) => void;
}

function hasSecret(value: unknown, redact: (t: string) => string): boolean {
  if (typeof value === 'string') return redact(value) !== value;
  if (Array.isArray(value)) return value.some((v) => hasSecret(v, redact));
  if (value && typeof value === 'object') return Object.entries(value).some(([k, v]) => hasSecret(k, redact) || hasSecret(v, redact));
  return false;
}

/** The step as it may be written, or why it may not. Drops `replayable` and any unknown field. */
export function toCachedStep(entry: StepEntryInput, redact?: (t: string) => string): CachedStep | SkipReason {
  if (entry.actions.some((a) => a.replayable === false)) return 'not-replayable';
  const parsed = CachedStepSchema.safeParse(entry);
  if (!parsed.success) return 'invalid';
  const step = parsed.data as CachedStep;
  if (redact && hasSecret(step, redact)) return 'secret';
  return step;
}

/** Shared logic: per-file queue, parsing, merging. Subclasses only move bytes. */
abstract class BaseCache implements ReplayCache {
  readonly #queues = new Map<string, Promise<unknown>>();
  readonly #warned = new Set<string>();
  protected readonly options: CacheOptions;

  constructor(options: CacheOptions = {}) {
    this.options = options;
  }

  protected abstract readRaw(name: string): Promise<string | undefined>;
  protected abstract writeRaw(name: string, data: string): Promise<void>;
  protected abstract removeRaw(name: string): Promise<void>;

  protected warnOnce(name: string, message: string): void {
    if (this.#warned.has(name)) return;
    this.#warned.add(name);
    const warn = this.options.warn ?? ((m: string) => process.emitWarning(m, 'AppoloReplayCache'));
    warn(message);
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

  /** The file for `scope` when it is valid and belongs to it (any app version), else undefined. */
  async #load(scope: CacheScope, name: string): Promise<CacheFile | undefined> {
    let raw: string | undefined;
    try {
      raw = await this.readRaw(name);
    } catch (err) {
      this.warnOnce(name, `replay cache ${name} unreadable (${(err as Error).message}); treating as a miss`);
      return undefined;
    }
    if (raw === undefined) return undefined;
    const parsed = parseCacheFile(raw);
    if (!parsed.ok) {
      this.warnOnce(name, `replay cache ${name}: ${parsed.reason}; treating as a miss`);
      return undefined;
    }
    if (parsed.file.testId !== scope.testId || parsed.file.platform !== scope.platform) {
      this.warnOnce(name, `replay cache ${name} belongs to another test or platform; treating as a miss`);
      return undefined;
    }
    return parsed.file;
  }

  async #save(name: string, file: CacheFile): Promise<void> {
    if (file.steps.length === 0) await this.removeRaw(name);
    else await this.writeRaw(name, `${JSON.stringify(file, null, 2)}\n`);
  }

  get(scope: CacheScope, key: string): Promise<CachedStep | undefined> {
    const name = cacheFileName(scope.testId, scope.platform);
    return this.#serial(name, async () => {
      const file = await this.#load(scope, name);
      if (!file || file.appVersion !== scope.appVersion) return undefined;
      return file.steps.find((s) => s.key === key);
    });
  }

  put(scope: CacheScope, steps: readonly StepEntryInput[]): Promise<PutResult> {
    const name = cacheFileName(scope.testId, scope.platform);
    return this.#serial(name, async () => {
      const result: PutResult = { stored: [], skipped: [] };
      const byIndex = new Map<number, CachedStep | undefined>();
      for (const entry of steps) {
        const cached = toCachedStep(entry, this.options.redact);
        if (typeof cached === 'string') {
          result.skipped.push({ index: entry.index, reason: cached });
          byIndex.set(entry.index, undefined);
        } else {
          result.stored.push(entry.index);
          byIndex.set(entry.index, cached);
        }
      }
      const old = await this.#load(scope, name);
      const kept = old && old.appVersion === scope.appVersion ? old.steps.filter((s) => !byIndex.has(s.index)) : [];
      const added = [...byIndex.values()].filter((s): s is CachedStep => s !== undefined);
      const file: CacheFile = {
        schema: CACHE_SCHEMA_VERSION,
        testId: scope.testId,
        platform: scope.platform,
        appVersion: scope.appVersion,
        steps: [...kept, ...added].sort((a, b) => a.index - b.index),
      };
      await this.#save(name, file);
      return result;
    });
  }

  invalidateFrom(scope: CacheScope, index: number): Promise<void> {
    const name = cacheFileName(scope.testId, scope.platform);
    return this.#serial(name, async () => {
      const old = await this.#load(scope, name);
      if (!old) {
        if (index <= 0) await this.removeRaw(name);
        return;
      }
      const steps = old.appVersion === scope.appVersion ? old.steps.filter((s) => s.index < index) : [];
      if (steps.length !== old.steps.length) await this.#save(name, { ...old, steps });
    });
  }
}

/** Cache files larger than this read as a miss. */
export const MAX_CACHE_FILE_BYTES = 8 * 1024 * 1024;

const IGNORED_DIR_SYNC = new Set(['EINVAL', 'EISDIR', 'EPERM', 'EBADF', 'ENOTSUP']);

async function syncDir(dir: string): Promise<void> {
  let fh;
  try {
    fh = await open(dir, fsConstants.O_RDONLY);
    await fh.sync();
  } catch (err) {
    if (!IGNORED_DIR_SYNC.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
  } finally {
    await fh?.close();
  }
}

/**
 * File-backed cache: one JSON file per test and platform under `dir` (normally
 * `<workspace>/.appolo/cache`). Writes are atomic (temp file, fsync, rename, dir fsync); a symlink
 * at a cache file is never followed (reads fail and count as a miss, writes replace the link).
 */
export class FileReplayCache extends BaseCache {
  readonly dir: string;

  constructor(dir: string, options: CacheOptions = {}) {
    super(options);
    this.dir = dir;
  }

  protected async readRaw(name: string): Promise<string | undefined> {
    let fh;
    try {
      fh = await openInside(this.dir, [name], fsConstants.O_RDONLY);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw err;
    }
    try {
      const { size } = await fh.stat();
      if (size > MAX_CACHE_FILE_BYTES) throw new Error(`larger than ${MAX_CACHE_FILE_BYTES} bytes`);
      return await fh.readFile('utf8');
    } finally {
      await fh.close();
    }
  }

  protected async writeRaw(name: string, data: string): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const realDir = safeJoin(this.dir, '.');
    const tmp = `.${name}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    const fh = await openInside(this.dir, [tmp], fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o644);
    try {
      try {
        await fh.writeFile(data, 'utf8');
        await fh.sync();
      } finally {
        await fh.close();
      }
      await rename(path.join(realDir, tmp), path.join(realDir, name));
    } catch (err) {
      await rm(path.join(realDir, tmp), { force: true });
      throw err;
    }
    await syncDir(realDir);
  }

  protected async removeRaw(name: string): Promise<void> {
    let realDir: string;
    try {
      realDir = safeJoin(this.dir, '.');
    } catch {
      return;
    }
    await rm(path.join(realDir, name), { force: true });
  }
}

/** In-memory cache with the same parsing and secret rules, for tests. `raw` exposes the stored file text. */
export class MemoryReplayCache extends BaseCache {
  readonly raw = new Map<string, string>();

  protected readRaw(name: string): Promise<string | undefined> {
    return Promise.resolve(this.raw.get(name));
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
