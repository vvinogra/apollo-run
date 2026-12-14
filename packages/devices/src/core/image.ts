import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DriverActionError } from '../types.js';

/** Largest image a test may inject (camera or photo library). */
export const MAX_INJECTED_IMAGE_BYTES = 10 * 1024 * 1024;

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_MAGIC = [0xff, 0xd8, 0xff];

/**
 * Checks a host image before any device command sees it: an absolute path to a regular file (after
 * symlinks) of at most 10 MB whose bytes really are PNG or JPEG. Returns the real path and type.
 * A non-image file (`~/.aws/credentials` named `x.png`) is refused, so it can never be pushed to
 * shared storage. Restricting it to the workspace is the caller's job (the DSL resolves image
 * files inside the test's directory tree).
 */
export function assertImageFile(action: string, file: string): { path: string; type: 'png' | 'jpeg' } {
  const { path: real, type } = readImageFile(action, file);
  return { path: real, type };
}

/**
 * Reads a host image once (opened without following a final symlink, after `realpath`) and checks
 * size and magic on the bytes it read, so the file cannot be swapped between the check and the use.
 */
export function readImageFile(action: string, file: string): { path: string; type: 'png' | 'jpeg'; bytes: Buffer } {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.startsWith('-')) {
    throw new DriverActionError(action, `image path must be absolute: ${JSON.stringify(file)}`);
  }
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    throw new DriverActionError(action, `image not found: ${file}`);
  }
  // A FIFO or device would block a synchronous open: refuse non-files first, then open
  // non-blocking and let fstat on the open file decide.
  let pre;
  try { pre = statSync(real); } catch { throw new DriverActionError(action, `image not found: ${file}`); }
  if (!pre.isFile()) throw new DriverActionError(action, `image is not a regular file: ${file}`);
  let fd: number;
  try {
    fd = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    throw new DriverActionError(action, `image not found: ${file}`);
  }
  let bytes: Buffer;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new DriverActionError(action, `image is not a regular file: ${file}`);
    if (st.size > MAX_INJECTED_IMAGE_BYTES) throw new DriverActionError(action, `image is larger than 10 MB: ${file}`);
    bytes = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const got = readSync(fd, bytes, off, st.size - off, off);
      if (got === 0) break;
      off += got;
    }
    bytes = bytes.subarray(0, off);
  } finally {
    closeSync(fd);
  }
  const starts = (magic: number[]) => bytes.length >= magic.length && magic.every((b, i) => bytes[i] === b);
  if (starts(PNG_MAGIC)) return { path: real, type: 'png', bytes };
  if (starts(JPEG_MAGIC)) return { path: real, type: 'jpeg', bytes };
  throw new DriverActionError(action, `not a PNG or JPEG image: ${file}`);
}

/**
 * A driver's private copies of injected images: each image is read and checked once, then written
 * under a content-hash name to a 0700 temp directory, and only that copy reaches adb, simctl or the
 * emulator. The copy has a fresh mtime. `dispose` removes the directory.
 */
export class ImageStage {
  private dir: string | null = null;

  stage(action: string, file: string): { path: string; name: string; type: 'png' | 'jpeg' } {
    const img = readImageFile(action, file);
    const name = `appolo-${createHash('sha256').update(img.bytes).digest('hex').slice(0, 16)}.${img.type === 'png' ? 'png' : 'jpg'}`;
    this.dir ??= mkdtempSync(path.join(tmpdir(), 'appolo-images-'));
    const copy = path.join(this.dir, name);
    writeFileSync(copy, img.bytes, { mode: 0o600 });
    return { path: copy, name, type: img.type };
  }

  dispose(): void {
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.dir = null;
  }
}
