/**
 * Path containment for run ids, env names and artifact paths (finalrun #129:
 * `runId`, artifact paths, `envName` and `relativePath` reached the file system
 * unchecked, so `../../etc` escaped the artifacts root).
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';

export class PathEscapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathEscapeError';
  }
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function assertId(kind: string, id: unknown): string {
  if (typeof id !== 'string' || !ID_RE.test(id) || id.includes('..')) {
    throw new PathEscapeError(`invalid ${kind} ${JSON.stringify(id)}: use 1-128 of [A-Za-z0-9._-], starting with a letter or digit, without ".."`);
  }
  return id;
}

/** A run id is a single safe path segment: `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, no `..`. */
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
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function tryRealpath(p: string): string | undefined {
  try { return realpathSync.native(p); } catch { return undefined; }
}

/** Realpath of the longest existing ancestor of `p`, with the missing tail appended. */
function realpathOfExistingPrefix(p: string): string {
  const tail: string[] = [];
  let cur = p;
  for (;;) {
    const real = tryRealpath(cur);
    if (real !== undefined) return tail.length ? path.join(real, ...tail.reverse()) : real;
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
 * Limit: a symlink created between this check and the later open (TOCTOU) is
 * not caught; artifact directories are owned by the runner, not by the app.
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
