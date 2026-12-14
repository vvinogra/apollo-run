import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

/**
 * sha256 of an app build, streamed: a file (`.apk`, `.ipa`) hashes its bytes; a directory (an iOS
 * simulator `.app` bundle) hashes every regular file under it in sorted relative-path order, each
 * as its POSIX path, a NUL, its size, a NUL and its bytes. Symbolic links are refused (a bundle
 * whose content lies elsewhere cannot be pinned). Rejects when the path cannot be read.
 */
export async function hashAppBuild(file: string): Promise<string> {
  const h = createHash('sha256');
  const st = await lstat(file);
  if (st.isSymbolicLink()) throw new Error(`${file} is a symbolic link`);
  if (st.isFile()) {
    await streamInto(h, file);
  } else if (st.isDirectory()) {
    h.update('appolo-app-dir\0');
    for (const rel of await filesUnder(file, '')) {
      const abs = path.join(file, rel);
      const size = (await lstat(abs)).size;
      h.update(`${rel.split(path.sep).join('/')}\0${size}\0`);
      await streamInto(h, abs);
    }
  } else {
    throw new Error(`${file} is not a file or directory`);
  }
  return h.digest('hex');
}

async function streamInto(h: Hash, file: string): Promise<void> {
  for await (const chunk of createReadStream(file)) h.update(chunk as Buffer);
}

async function filesUnder(root: string, rel: string): Promise<string[]> {
  const out: string[] = [];
  const entries = (await readdir(path.join(root, rel), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    const child = path.join(rel, e.name);
    if (e.isSymbolicLink()) throw new Error(`${path.join(root, child)} is a symbolic link`);
    if (e.isDirectory()) out.push(...await filesUnder(root, child));
    else if (e.isFile()) out.push(child);
  }
  return out;
}
