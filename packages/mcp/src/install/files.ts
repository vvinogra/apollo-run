/**
 * File handling for the installer: where a path really leads, refusing symlinks that leave the
 * user's home and the project, and atomic writes that keep the file's mode and owner, with a backup
 * of what was there in the user's state dir (`~/.appolo/backups/`), never next to the file.
 */
import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';

/** The installer refused, or could not do, what was asked. */
export class InstallError extends Error {
  override readonly name = 'InstallError';

  /** `written`: files changed or created before the failure (none when it was refused while planning). */
  constructor(
    message: string,
    readonly written: readonly string[] = [],
  ) {
    super(message);
  }
}

/**
 * The largest config file the installer edits. ~/.claude.json keeps per-project history and grows
 * to tens of MiB on busy machines; a larger file is refused (never truncated or partly read).
 */
export const MAX_CONFIG_BYTES = 64 * 1024 * 1024;

const errno = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null ? ((err as { code?: unknown }).code as string | undefined) : undefined;

/** `p` is `root` or below it. */
export const inside = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** The real paths of the directories a symlink may lead into (those that exist). */
export async function allowedRoots(dirs: readonly string[]): Promise<string[]> {
  const roots: string[] = [];
  for (const dir of dirs) {
    if (!path.isAbsolute(dir)) continue;
    try {
      roots.push(await realpath(dir));
    } catch {
      // A root that does not exist holds nothing a symlink could reach.
    }
  }
  return roots;
}

/**
 * Where `file` really is (or would be created): symlinks in the path and the file itself resolved.
 * Undefined when a symlink on the way leads nowhere.
 */
export async function realLocation(file: string): Promise<string | undefined> {
  const rest: string[] = [];
  let p = path.resolve(file);
  for (;;) {
    try {
      return path.join(await realpath(p), ...rest);
    } catch (err) {
      if (errno(err) !== 'ENOENT' && errno(err) !== 'ENOTDIR') throw err;
      // A dangling symlink: it exists, but leads nowhere.
      if (await lstat(p).then(() => true, () => false)) return undefined;
      const parent = path.dirname(p);
      if (parent === p) return undefined;
      rest.unshift(path.basename(p));
      p = parent;
    }
  }
}

/** Where a file to write really is. */
export interface Target {
  /** The path as named. */
  path: string;
  /** Its real location: symlinks in the path and the file itself resolved. Writes go here. */
  real: string;
  exists: boolean;
  /** The existing file's mode bits (permissions, setuid/setgid/sticky). */
  mode?: number;
  /** The existing file's owner. */
  uid?: number;
  gid?: number;
}

/**
 * Resolves `file` for writing. A path that goes through a symlink (the file or a directory above
 * it) must lead inside one of `roots`; a dangling link, a directory or any other non-regular file is
 * refused.
 */
export async function resolveTarget(file: string, roots: readonly string[]): Promise<Target> {
  const lexical = path.resolve(file);
  let real: string;
  let found: { mode: number; uid: number; gid: number } | undefined;
  let linkStat;
  try {
    linkStat = await lstat(lexical);
  } catch (err) {
    if (errno(err) !== 'ENOENT' && errno(err) !== 'ENOTDIR') throw new InstallError(`cannot read ${file}: ${errno(err) ?? String(err)}`);
  }
  if (linkStat) {
    try {
      real = await realpath(lexical);
    } catch {
      throw new InstallError(`refusing to write ${file}: it is a symlink to a file that does not exist`);
    }
    const st = await stat(real);
    if (!st.isFile()) throw new InstallError(`refusing to write ${file}: it is not a regular file`);
    found = { mode: st.mode & 0o7777, uid: st.uid, gid: st.gid };
  } else {
    // Missing: the nearest directory above it that exists decides where it would be created.
    let dir = path.dirname(lexical);
    const rest = [path.basename(lexical)];
    for (;;) {
      let st;
      try {
        st = await lstat(dir);
      } catch (err) {
        if (errno(err) !== 'ENOENT') throw new InstallError(`cannot write ${file}: ${dir}: ${errno(err) ?? String(err)}`);
        const parent = path.dirname(dir);
        if (parent === dir) throw new InstallError(`cannot write ${file}: no directory above it exists`);
        rest.unshift(path.basename(dir));
        dir = parent;
        continue;
      }
      if (st.isSymbolicLink()) st = await stat(dir).catch(() => undefined);
      if (!st?.isDirectory()) throw new InstallError(`refusing to write ${file}: ${dir} is not a directory${st ? '' : ' (a symlink to nothing)'}`);
      break;
    }
    real = path.join(await realpath(dir), ...rest);
  }
  if (real !== lexical && !roots.some((root) => inside(real, root))) {
    throw new InstallError(`refusing to write ${file}: it leads through a symlink to ${real}, outside your home directory and the project`);
  }
  return { path: file, real, exists: found !== undefined, ...found };
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** A file's bytes as text (a byte order mark kept), refusing what is not UTF-8. */
async function readText(file: string, shown: string): Promise<string> {
  try {
    return utf8.decode(await readFile(file));
  } catch (err) {
    if (err instanceof TypeError) throw new InstallError(`${shown} is not valid UTF-8; not editing it`);
    throw err;
  }
}

/** A file's text (a UTF-8 byte order mark kept), or undefined when it does not exist. */
export async function readTarget(target: Target): Promise<string | undefined> {
  if (!target.exists) return undefined;
  const st = await stat(target.real);
  if (st.size > MAX_CONFIG_BYTES) throw new InstallError(`${target.path} is larger than ${MAX_CONFIG_BYTES / (1024 * 1024)} MiB; not editing it`);
  return readText(target.real, target.path);
}

/**
 * Writes `content` to `dest` through a temp file in the same directory and a rename. The temp file
 * gets `mode` and, when running as root, the owner the file had, so the rename keeps both.
 */
async function writeAtomic(dest: string, content: string, mode: number, owner?: { uid: number; gid: number }): Promise<void> {
  const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.appolo-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  const handle = await open(tmp, 'wx', 0o600);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      if (owner && process.getuid?.() === 0 && (owner.uid !== 0 || owner.gid !== 0)) {
        // Root editing a user's file must not leave it owned by root. Best effort: a file system
        // without owners (or a refusal) leaves the temp file's owner.
        await handle.chown(owner.uid, owner.gid).catch(() => undefined);
      }
      // After chown, which clears setuid/setgid; open's mode was masked by the umask.
      await handle.chmod(mode);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, dest);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** `~/.appolo/backups`: where the installer keeps what it replaced. */
export const backupDirOf = (home: string): string => path.join(home, '.appolo', 'backups');

/**
 * Makes the backup directory and the one above it (`~/.appolo`) private: created 0700 when
 * missing; an existing one that group or others can use is narrowed to 0700. A symlink, something
 * that is not a directory, or a directory another user owns (not checked on Windows) is refused:
 * backups hold config files, which may hold credentials.
 */
export async function prepareBackupDir(dir: string): Promise<void> {
  const parent = path.dirname(dir);
  await mkdir(path.dirname(parent), { recursive: true });
  const uid = process.platform === 'win32' ? undefined : process.getuid?.();
  for (const d of [parent, dir]) {
    try {
      await mkdir(d, { mode: 0o700 });
    } catch (err) {
      if (errno(err) !== 'EEXIST') throw err;
    }
    const st = await lstat(d);
    const refuse = (why: string): never => {
      throw new InstallError(`refusing to keep backups in ${dir}: ${d} ${why}`);
    };
    if (st.isSymbolicLink()) refuse('is a symlink');
    if (!st.isDirectory()) refuse('is not a directory');
    if (uid === undefined) continue;
    if (st.uid !== uid) refuse(`belongs to another user (uid ${st.uid})`);
    // Checked above that it is our own directory, not a link: chmod does not follow anything.
    if ((st.mode & 0o077) !== 0) await chmod(d, 0o700);
  }
}

/**
 * A file name that says when and what was backed up: `<time>[-<n>]-<dir>-<file>.bak`, so a listing
 * sorts oldest first (`n` counts backups made in the same millisecond).
 */
function backupName(file: string, now: Date, n: number): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('.', '');
  // Short enough for any file system's name limit, whatever the file was called.
  const tidy = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || '_';
  return `${stamp}${n ? `-${String(n).padStart(2, '0')}` : ''}-${tidy(path.basename(path.dirname(file)))}-${tidy(path.basename(file))}.bak`;
}

/**
 * Writes `bytes` (what `file` held) to a new file in `dir`, created private (0600) whatever the
 * file's mode: a config may hold other servers' credentials. An existing file is never replaced
 * or followed: a name already taken gets a counter.
 */
async function backUp(bytes: Uint8Array, file: string, dir: string): Promise<string> {
  await prepareBackupDir(dir);
  const now = new Date();
  for (let n = 0; ; n++) {
    const dest = path.join(dir, backupName(file, now, n));
    let handle;
    try {
      handle = await open(dest, 'wx', 0o600);
    } catch (err) {
      if (errno(err) === 'EEXIST' && n < 100) continue;
      throw err;
    }
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } catch (err) {
      await handle.close();
      await rm(dest, { force: true });
      throw err;
    }
    await handle.close();
    return dest;
  }
}

export interface WriteResult {
  /** The backup of what was there, when the file existed. */
  backup?: string;
}

/**
 * Writes `content` to the target atomically. When the file existed, it is first copied to a new
 * file in `backupDir`, and the write is refused if the file changed since `previous` was read
 * (another program, the client itself, wrote it meanwhile). A failed write after the backup names
 * the backup in its error (`written`).
 */
export async function writeTarget(target: Target, content: string, previous: string | undefined, newMode: number, backupDir: string): Promise<WriteResult> {
  await mkdir(path.dirname(target.real), { recursive: true });
  const mode = target.mode ?? newMode;
  const owner = target.uid !== undefined && target.gid !== undefined ? { uid: target.uid, gid: target.gid } : undefined;
  let backup: string | undefined;
  if (previous !== undefined) {
    // The bytes compared are the bytes backed up.
    const bytes = await readFile(target.real).catch(() => undefined);
    let now: string | undefined;
    try {
      now = bytes && utf8.decode(bytes);
    } catch {
      now = undefined;
    }
    if (bytes === undefined || now !== previous) throw new InstallError(`${target.path} changed while appolo was editing it; nothing was written, run the command again`);
    backup = await backUp(bytes, target.real, backupDir);
  } else if (await lstat(target.real).then(() => true, () => false)) {
    throw new InstallError(`${target.path} was created while appolo was writing it; nothing was written, run the command again`);
  }
  try {
    await writeAtomic(target.real, content, mode, owner);
  } catch (err) {
    if (!backup) throw err;
    const message = err instanceof Error ? err.message : String(err);
    throw new InstallError(`${target.path} was not changed (${message}); its backup was written to ${backup}`, [backup]);
  }
  return backup ? { backup } : {};
}

/**
 * Removes the target's file (at its real location) and the directory that held it when that is
 * left empty. A symlink at the named path, which would now lead nowhere, goes too; a directory a
 * symlink leads to stays (the user made it, and the link would lead nowhere), so the next install
 * writes through the same link again.
 */
export async function removeFileAndEmptyDir(target: Target): Promise<void> {
  const named = path.resolve(target.path);
  const isLink = async (p: string): Promise<boolean> => (await lstat(p).catch(() => undefined))?.isSymbolicLink() === true;
  const fileLink = await isLink(named);
  const dirLink = await isLink(path.dirname(named));
  await rm(target.real);
  if (fileLink) await rm(named);
  if (dirLink) return;
  try {
    await rmdir(path.dirname(fileLink ? named : target.real));
  } catch {
    // Not empty (the user's own files): it stays.
  }
}
