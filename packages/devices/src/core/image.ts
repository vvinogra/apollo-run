import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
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
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.startsWith('-')) {
    throw new DriverActionError(action, `image path must be absolute: ${JSON.stringify(file)}`);
  }
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    throw new DriverActionError(action, `image not found: ${file}`);
  }
  const st = statSync(real);
  if (!st.isFile()) throw new DriverActionError(action, `image is not a regular file: ${file}`);
  if (st.size > MAX_INJECTED_IMAGE_BYTES) throw new DriverActionError(action, `image is larger than 10 MB: ${file}`);
  const head = Buffer.alloc(8);
  const fd = openSync(real, 'r');
  try { readSync(fd, head, 0, 8, 0); } finally { closeSync(fd); }
  const starts = (magic: number[]) => magic.every((b, i) => head[i] === b);
  if (starts(PNG_MAGIC)) return { path: real, type: 'png' };
  if (starts(JPEG_MAGIC)) return { path: real, type: 'jpeg' };
  throw new DriverActionError(action, `not a PNG or JPEG image: ${file}`);
}
