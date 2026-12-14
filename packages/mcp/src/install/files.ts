/**
 * File handling for the installer: where a path really leads, refusing symlinks that leave the
 * user's home and the project, and atomic writes with a backup of what was there.
 */
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readFile, realpath, rename, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';

/** The installer refused, or could not do, what was asked. */
export class InstallError extends Error {
  override readonly name = 'InstallError';

  /** `written`: files changed before the failure (none when it was refused while planning). */
  constructor(
    message: string,
    readonly written: readonly string[] = [],
  ) {
    super(message);
  }
}

/** Config and skill files are small; ~/.claude.json is the largest and stays far below this. */
export const MAX_CONFIG_BYTES = 16 * 1024 * 1024;

const errno = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null ? ((err as { code?: unknown }).code as string | undefined) : undefined;

const inside = (p: string, root: string): boolean => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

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

/** Where a file to write really is. */
export interface Target {
  /** The path as named. */
  path: string;
  /** Its real location: symlinks in the path and the file itself resolved. Writes go here. */
  real: string;
  exists: boolean;
  /** The existing file's permission bits. */
  mode?: number;
}

/**
 * Resolves `file` for writing. A path that goes through a symlink (the file or a directory above
 * it) must lead inside one of `roots`; a dangling link, a directory or any other non-regular file is
 * refused.
 */
export async function resolveTarget(file: string, roots: readonly string[]): Promise<Target> {
  const lexical = path.resolve(file);
  let real: string;
  let exists = false;
  let mode: number | undefined;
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
    exists = true;
    mode = st.mode & 0o777;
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
  return { path: file, real, exists, ...(mode !== undefined ? { mode } : {}) };
}

/** A file's text, or undefined when it does not exist. */
export async function readTarget(target: Target): Promise<string | undefined> {
  if (!target.exists) return undefined;
  const st = await stat(target.real);
  if (st.size > MAX_CONFIG_BYTES) throw new InstallError(`${target.path} is larger than ${MAX_CONFIG_BYTES / (1024 * 1024)} MiB; not editing it`);
  return readFile(target.real, 'utf8');
}

/** Writes `content` to `dest` through a temp file in the same directory and a rename. */
async function writeAtomic(dest: string, content: string, mode: number): Promise<void> {
  const tmp = path.join(path.dirname(dest), `.${path.basename(dest)}.appolo-${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  const handle = await open(tmp, 'wx', mode);
  try {
    try {
      await handle.writeFile(content, 'utf8');
      // open's mode is masked by the umask: keep the mode the file had.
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

export interface WriteResult {
  /** The backup of what was there, when the file existed. */
  backup?: string;
}

/**
 * Writes `content` to the target atomically. When the file existed, its current content is first
 * copied to `<file>.bak` (atomically too, replacing an older backup), and the write is refused if the
 * file changed since `previous` was read (another program, the client itself, wrote it meanwhile).
 */
export async function writeTarget(target: Target, content: string, previous: string | undefined, newMode: number): Promise<WriteResult> {
  await mkdir(path.dirname(target.real), { recursive: true });
  const mode = target.mode ?? newMode;
  let backup: string | undefined;
  if (previous !== undefined) {
    const now = await readFile(target.real, 'utf8').catch(() => undefined);
    if (now !== previous) throw new InstallError(`${target.path} changed while appolo was editing it; nothing was written, run the command again`);
    backup = `${target.real}.bak`;
    await writeAtomic(backup, previous, mode);
  } else if (await lstat(target.real).then(() => true, () => false)) {
    throw new InstallError(`${target.path} was created while appolo was writing it; nothing was written, run the command again`);
  }
  await writeAtomic(target.real, content, mode);
  return backup ? { backup } : {};
}

/** Removes a file (a regular file, not a symlink) and its directory when that is left empty. */
export async function removeFileAndEmptyDir(file: string): Promise<void> {
  await rm(file);
  try {
    await rmdir(path.dirname(file));
  } catch {
    // Not empty (a backup, the user's own files): it stays.
  }
}
