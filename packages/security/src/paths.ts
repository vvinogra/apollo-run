/**
 * Path containment for run ids, env names and artifact paths (finalrun #129:
 * `runId`, artifact paths, `envName` and `relativePath` reached the file system
 * unchecked, so `../../etc` escaped the artifacts root).
 */
import { constants as fsConstants, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import path from 'node:path';

export class PathEscapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathEscapeError';
  }
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
// Windows maps these device names to devices in every directory, with or
// without an extension (`NUL.txt` is still NUL).
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(\..*)?$/i;

function assertId(kind: string, id: unknown): string {
  if (typeof id !== 'string' || !ID_RE.test(id) || id.includes('..') || id.endsWith('.') || WINDOWS_RESERVED_RE.test(id)) {
    throw new PathEscapeError(`invalid ${kind} ${JSON.stringify(id)}: use 1-128 of [A-Za-z0-9._-], starting with a letter or digit and not ending with ".", without ".." or a Windows device name (CON, NUL, COM1, ...)`);
  }
  return id;
}

/**
 * A run id is a single safe path segment: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`,
 * no `..`, no trailing `.`, and not a Windows device name such as `CON` or `NUL.txt`.
 */
export function assertRunId(id: string): string {
  return assertId('run id', id);
}

/** Env names (`--env staging`) map to files, so they get the same rule as run ids. */
export function assertEnvName(name: string): string {
  return assertId('env name', name);
}

/**
 * A relative path supplied by a user, a spec or a remote: not absolute, no
 * drive letter, no `..` segment, no NUL. Returns it normalised with `/`.
 */
export function assertSafeRelativePath(rel: string): string {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 4096 || rel.includes('\0')) {
    throw new PathEscapeError(`invalid relative path ${JSON.stringify(rel)}`);
  }
  const unified = rel.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) throw new PathEscapeError(`path must be relative: ${JSON.stringify(rel)}`);
  const segs = unified.split('/');
  if (segs.some((s) => s === '..')) throw new PathEscapeError(`path must not contain "..": ${JSON.stringify(rel)}`);
  return segs.filter((s) => s !== '' && s !== '.').join('/');
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  // `..foo` is a child named "..foo", not a parent reference.
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function tryRealpath(p: string): string | undefined {
  try { return realpathSync.native(p); } catch { return undefined; }
}

function isSymlink(p: string): boolean {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
}

/** Same limit as Linux MAXSYMLINKS: more hops than this is a loop. */
const MAX_SYMLINK_HOPS = 40;

/**
 * Real path of `p` as the OS would resolve it when creating it: the realpath
 * of the longest existing ancestor with the missing tail appended. A dangling
 * symlink is not "missing": opening it for writing creates its target, so its
 * target is followed (relative to the real parent) and resolved again.
 */
function realpathOfExistingPrefix(p: string, hops = { n: 0 }): string {
  const tail: string[] = [];
  let cur = p;
  for (;;) {
    const real = tryRealpath(cur);
    if (real !== undefined) return tail.length ? path.join(real, ...tail.reverse()) : real;
    if (isSymlink(cur)) {
      if (++hops.n > MAX_SYMLINK_HOPS) throw new PathEscapeError(`too many symlinks resolving ${JSON.stringify(p)}`);
      const target = readlinkSync(cur);
      const parentReal = realpathOfExistingPrefix(path.dirname(cur), hops);
      return realpathOfExistingPrefix(path.join(path.resolve(parentReal, target), ...tail.reverse()), hops);
    }
    const parent = path.dirname(cur);
    if (parent === cur) return p;
    tail.push(path.basename(cur));
    cur = parent;
  }
}

/**
 * Join `parts` under `root` and prove the result stays inside it, both
 * lexically and after resolving symlinks of every existing ancestor. Throws
 * PathEscapeError otherwise. Returns an absolute path under the real root.
 *
 * Dangling symlinks are followed to where a write would land, so a link to
 * a not-yet-existing file outside the root is rejected too.
 *
 * Limit: a symlink created between this check and the later open (TOCTOU) is
 * not caught; artifact directories are owned by the runner, not by the app.
 * `openInside` narrows the window for the last component with `O_NOFOLLOW`.
 */
export function safeJoin(root: string, ...parts: string[]): string {
  if (typeof root !== 'string' || root.length === 0 || root.includes('\0')) throw new PathEscapeError('invalid root');
  for (const p of parts) {
    if (typeof p !== 'string' || p.includes('\0')) throw new PathEscapeError(`invalid path part ${JSON.stringify(p)}`);
    if (path.isAbsolute(p) || /^[A-Za-z]:/.test(p)) throw new PathEscapeError(`path part must be relative: ${JSON.stringify(p)}`);
  }
  const absRoot = path.resolve(root);
  const lexical = path.resolve(absRoot, ...parts);
  if (!isInside(absRoot, lexical)) throw new PathEscapeError(`path escapes root: ${JSON.stringify(parts.join('/'))}`);
  const realRoot = realpathOfExistingPrefix(absRoot);
  const real = realpathOfExistingPrefix(path.join(realRoot, path.relative(absRoot, lexical)));
  if (!isInside(realRoot, real)) throw new PathEscapeError(`path escapes root through a symlink: ${JSON.stringify(parts.join('/'))}`);
  return real;
}

/** `safeJoin(artifactsRoot, assertRunId(runId), ...parts)`. */
export function runDir(artifactsRoot: string, runId: string, ...parts: string[]): string {
  return safeJoin(artifactsRoot, assertRunId(runId), ...parts);
}

/**
 * `safeJoin`, then open the file with `O_NOFOLLOW` (POSIX), so a symlink
 * planted at the last component after the check makes the open fail with
 * ELOOP instead of following it. `flags` are `fs.constants.O_*` bits
 * (default: create or truncate for writing). Intermediate directories are
 * still subject to the TOCTOU limit described on `safeJoin`.
 */
export async function openInside(
  root: string,
  parts: readonly string[],
  flags: number = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC,
  mode = 0o644,
): Promise<FileHandle> {
  safeJoin(root, ...parts); // throws if the path, or any symlink on it, leaves the root
  const absRoot = path.resolve(root);
  const lexical = path.resolve(absRoot, ...parts);
  if (lexical === absRoot) throw new PathEscapeError('openInside needs a file path below the root');
  // Open the last component by name under its checked real parent, so a
  // symlink there is refused by O_NOFOLLOW rather than silently resolved.
  const target = path.join(safeJoin(absRoot, path.relative(absRoot, path.dirname(lexical))), path.basename(lexical));
  const nofollow = fsConstants.O_NOFOLLOW ?? 0;
  return open(target, flags | nofollow, mode);
}
