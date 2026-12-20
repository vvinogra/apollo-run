/**
 * The iOS simulator's side of get_app_state and get_app_performance: an app's data container is a
 * directory on this Mac (`simctl get_app_container <udid> <bundle> data`), read in place with every
 * path kept inside it (safeJoin / openInside: no `..`, no symlink out, not even through an
 * intermediate directory); the app's process is a host process, so its memory is its physical
 * footprint (`vmmap --summary`), or the host's `ps` RSS of the pid launchd_sim lists for it.
 * Paths here are host file names, not device shell operands, so they have their own rule
 * (isIosAppDataPath): spaces are fine (`Library/Application Support`).
 */
import { constants as fsConstants } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { CommandNotAllowed, openInside, safeJoin } from '@apollo-run/security';
import { AppDataError, type AppDataEntry, type AppDataRead } from '../types.js';

/**
 * A path inside an iOS data container: `.`, or `/`-separated names without a `.` or `..` segment,
 * an empty segment or a control character, at most 1024 characters. Containment (no symlink out)
 * is safeJoin's job.
 */
export function isIosAppDataPath(v: string): boolean {
  if (typeof v !== 'string' || v.length === 0 || v.length > 1024) return false;
  if (v === '.') return true;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v)) return false;
  return v.split('/').every((seg) => seg.length > 0 && seg.length <= 255 && seg !== '.' && seg !== '..');
}

export function assertIosAppDataPath(v: string): string {
  if (!isIosAppDataPath(v)) {
    throw new CommandNotAllowed(`invalid app data path ${JSON.stringify(v)} (relative to the app's data container, no . or .. segments, no control characters)`, [String(v)]);
  }
  return v;
}

/** At most this many entries of one directory are listed. */
export const MAX_LISTED_ENTRIES = 1000;

function entryOf(name: string, st: import('node:fs').Stats): AppDataEntry {
  const type = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
  return { name, type, size: type === 'dir' ? null : st.size, modified: st.mtime.toISOString().slice(0, 16).replace('T', ' ') };
}

function notFound(err: unknown, rel: string): never {
  if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') {
    throw new AppDataError('not_found', `no ${rel} in the app's data container`, { cause: err });
  }
  throw err;
}

/** List `rel` (`.`: the container itself) of the data container `root`. */
export async function iosListAppData(root: string, rel: string): Promise<AppDataEntry[]> {
  assertIosAppDataPath(rel);
  const abs = rel === '.' ? safeJoin(root) : safeJoin(root, rel);
  const st = await lstat(abs).catch((e: unknown) => notFound(e, rel));
  if (!st.isDirectory()) return [entryOf(path.basename(rel), st)];
  const names = (await readdir(abs)).sort().slice(0, MAX_LISTED_ENTRIES);
  const out: AppDataEntry[] = [];
  for (const name of names) {
    const child = await lstat(path.join(abs, name)).catch(() => undefined);
    if (child) out.push(entryOf(name, child));
  }
  return out;
}

/**
 * The first `maxBytes` of the file `rel` of the data container `root` (a symlink is not followed).
 * Opened non-blocking, so a FIFO does not hang the open; anything but a regular file is refused.
 */
export async function iosReadAppData(root: string, rel: string, maxBytes: number): Promise<AppDataRead> {
  assertIosAppDataPath(rel);
  if (rel === '.') throw new AppDataError('not_a_file', 'the app\'s data container is not a file');
  const pre = await lstat(safeJoin(root, rel)).catch((e: unknown) => notFound(e, rel));
  if (!pre.isFile()) throw new AppDataError('not_a_file', `${rel} is not a regular file`);
  const fh = await openInside(root, [rel], fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0)).catch((e: unknown) => {
    if ((e as NodeJS.ErrnoException).code === 'ELOOP') throw new AppDataError('not_a_file', `${rel} is a symbolic link`, { cause: e });
    return notFound(e, rel);
  });
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new AppDataError('not_a_file', `${rel} is not a file`);
    const want = Math.min(st.size, maxBytes);
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) {
      const { bytesRead } = await fh.read(buf, got, want - got, got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return { data: buf.subarray(0, got), truncated: st.size > maxBytes };
  } finally {
    await fh.close();
  }
}

/**
 * `vmmap --summary <pid>`'s `Physical footprint:` (what Xcode's memory gauge shows) in KB, or null.
 * Sizes print as `12.3M`, `512K`, `1.2G` or bytes.
 */
export function parseVmmapFootprintKb(out: string): number | null {
  const m = /^Physical footprint:\s+([\d.]+)\s*([KMGT]?)B?\s*$/m.exec(out);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  const scale = { '': 1 / 1024, K: 1, M: 1024, G: 1024 * 1024, T: 1024 * 1024 * 1024 }[m[2] as '' | 'K' | 'M' | 'G' | 'T'];
  return Math.round(n * scale);
}

/**
 * The pid of `bundleId`'s app process in `launchctl list` output (`PID\tStatus\tLabel`, the app's
 * label `UIKitApplication:<bundle>[...]`); null when it is not running.
 */
export function parseLaunchctlPid(out: string, bundleId: string): number | null {
  for (const line of out.split('\n')) {
    const [pid, , label] = line.trim().split(/\t+|\s+/);
    if (!pid || !label || !/^\d{1,9}$/.test(pid)) continue;
    if (label.startsWith(`UIKitApplication:${bundleId}[`) || label === `UIKitApplication:${bundleId}`) return Number(pid);
  }
  return null;
}
