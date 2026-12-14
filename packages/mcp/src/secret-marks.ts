/**
 * The devices a host session typed a secret on, kept on disk so a server restart does not forget
 * them: `$XDG_STATE_HOME/appolo/host-secret-devices.json`, else
 * `<home>/.local/state/appolo/host-secret-devices.json` (directory 0700, file 0600, written
 * atomically: a temp file renamed over it). One entry per device id, with the apps the secret may
 * be held in; an entry goes once a clearState launch of each of them succeeded.
 *
 * Every change reads the file again first (another server may share it). A file that does not
 * parse, or does not have the expected shape, is logged and read as empty (the next change
 * rewrites it); malformed entries are dropped. A change that cannot be written is kept in memory
 * for the server's life, so the mark still holds in this process.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Env } from '@appolo/providers';
import { z } from 'zod';

/** The file's name in the user state directory. */
export const SECRET_MARKS_FILE = 'host-secret-devices.json';
/** A bigger file is not read (it is read as empty, and logged). */
export const MAX_SECRET_MARKS_BYTES = 1024 * 1024;

const DEVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const APP_ID = /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/;

const MarksFile = z.object({ version: z.literal(1), devices: z.record(z.string(), z.array(z.string())) });

/**
 * Where the marks are kept: `$XDG_STATE_HOME/appolo/` when XDG_STATE_HOME is absolute, else
 * `<home>/.local/state/appolo/` when home is absolute, else undefined (memory only).
 */
export function secretMarksPath(env: Env, home: string | undefined): string | undefined {
  const xdg = env.XDG_STATE_HOME;
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'appolo', SECRET_MARKS_FILE);
  if (home && path.isAbsolute(home)) return path.join(home, '.local', 'state', 'appolo', SECRET_MARKS_FILE);
  return undefined;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The secret marks of devices, by device id. See the top of this file. */
export class SecretMarks {
  readonly #file: string | undefined;
  readonly #log: (line: string) => void;
  /** Marks this process could not write (or every mark, without a file): added to what the file says. */
  readonly #unsaved = new Map<string, Set<string>>();
  /** File operations, one at a time. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(file: string | undefined, log: (line: string) => void) {
    this.#file = file;
    this.#log = log;
  }

  get file(): string | undefined {
    return this.#file;
  }

  /** The apps a secret typed on `deviceId` may be held in; undefined when it has no mark. */
  get(deviceId: string): Promise<ReadonlySet<string> | undefined> {
    return this.#serial(async () => {
      const marks = await this.#read();
      const apps = new Set([...(marks.get(deviceId) ?? []), ...(this.#unsaved.get(deviceId) ?? [])]);
      return apps.size ? apps : undefined;
    });
  }

  /** Mark `deviceId` as holding a secret in `apps` (added to any mark it has). */
  add(deviceId: string, apps: Iterable<string>): Promise<void> {
    const added = [...apps].filter((a) => APP_ID.test(a));
    return this.#serial(async () => {
      const marks = await this.#read();
      const set = marks.get(deviceId) ?? new Set<string>();
      for (const a of added) set.add(a);
      marks.set(deviceId, set);
      if (!(await this.#write(marks))) {
        const unsaved = this.#unsaved.get(deviceId) ?? new Set<string>();
        for (const a of added) unsaved.add(a);
        this.#unsaved.set(deviceId, unsaved);
      }
    });
  }

  /**
   * A clearState launch of `appId` on `deviceId` succeeded: it no longer holds the secret. Resolves
   * to whether the device still has a mark (for another app).
   */
  wiped(deviceId: string, appId: string): Promise<boolean> {
    return this.#serial(async () => {
      const marks = await this.#read();
      const set = marks.get(deviceId);
      const unsaved = this.#unsaved.get(deviceId);
      unsaved?.delete(appId);
      if (unsaved?.size === 0) this.#unsaved.delete(deviceId);
      if (set?.delete(appId)) {
        if (set.size === 0) marks.delete(deviceId);
        // Not written: the file still holds the mark, so it still holds.
        if (!(await this.#write(marks))) return true;
      }
      return marks.has(deviceId) || this.#unsaved.has(deviceId);
    });
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(fn, fn);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  async #read(): Promise<Map<string, Set<string>>> {
    const marks = new Map<string, Set<string>>();
    if (!this.#file) return marks;
    let text: string;
    try {
      const info = await stat(this.#file);
      if (info.size > MAX_SECRET_MARKS_BYTES) {
        this.#log(`host: ${this.#file} is ${info.size} bytes, over ${MAX_SECRET_MARKS_BYTES}: read as empty (the next change rewrites it)`);
        return marks;
      }
      text = await readFile(this.#file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') this.#log(`host: ${this.#file} not read: ${messageOf(err)}`);
      return marks;
    }
    let parsed: z.output<typeof MarksFile>;
    try {
      parsed = MarksFile.parse(JSON.parse(text));
    } catch {
      this.#log(`host: ${this.#file} is not a secret marks file (corrupt?): read as empty (the next change rewrites it)`);
      return marks;
    }
    for (const [device, apps] of Object.entries(parsed.devices)) {
      const valid = apps.filter((a) => APP_ID.test(a));
      if (DEVICE_ID.test(device) && valid.length) marks.set(device, new Set(valid));
    }
    return marks;
  }

  /** Write `marks` atomically; false (logged) when it cannot. */
  async #write(marks: Map<string, Set<string>>): Promise<boolean> {
    if (!this.#file) return false;
    const body = { version: 1, devices: Object.fromEntries([...marks].map(([device, apps]) => [device, [...apps].sort()])) };
    const tmp = `${this.#file}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      await mkdir(path.dirname(this.#file), { recursive: true, mode: 0o700 });
      await writeFile(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(tmp, this.#file);
      return true;
    } catch (err) {
      await rm(tmp, { force: true }).catch(() => undefined);
      this.#log(`host: ${this.#file} not written (the mark is kept in memory until the server stops): ${messageOf(err)}`);
      return false;
    }
  }
}
