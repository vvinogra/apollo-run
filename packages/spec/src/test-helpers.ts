import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** Create a temp directory with the given files (path -> content). Returns its absolute path. */
export async function makeTree(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'appolo-spec-'));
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
