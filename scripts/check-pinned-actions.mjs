#!/usr/bin/env node
// Fails when a GitHub workflow uses an action by tag or branch instead of a
// full 40-character commit SHA (artemis #164: unpinned actions). Local
// actions (`./path`) and docker:// references are allowed.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const dir = path.join(process.cwd(), '.github', 'workflows');
let files = [];
try { files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)); } catch { /* no workflows */ }
const errors = [];
for (const f of files) {
  readFileSync(path.join(dir, f), 'utf8').split('\n').forEach((line, i) => {
    const m = /^\s*-?\s*uses:\s*['"]?([^\s'"#]+)/.exec(line);
    if (!m) return;
    const ref = m[1];
    if (ref.startsWith('./') || ref.startsWith('docker://')) return;
    if (!/@[0-9a-f]{40}$/.test(ref)) errors.push(`.github/workflows/${f}:${i + 1}: pin ${ref} to a commit SHA`);
  });
}
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log(`actions pinned (${files.length} workflow files checked)`);
