import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

/** Every tree made by this test file; removed when the file's tests finish (appolo-gmd.5). */
const roots = new Set<string>();

after(async () => {
  await Promise.all([...roots].map((root) => rm(root, { recursive: true, force: true })));
  roots.clear();
});

/** Create a temp directory with the given files (path -> content). Returns its absolute path. */
export async function makeTree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'apollo-spec-'));
  roots.add(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, content);
  }
  return root;
}

/** Join lines; keeps YAML fixtures readable and their line numbers obvious. */
export function yaml(...lines: string[]): string {
  return `${lines.join('\n')}\n`;
}
