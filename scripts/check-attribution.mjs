#!/usr/bin/env node
// Fails when a file listed in scripts/modified-files.txt is missing or lacks the
// "Modified by apollo-run" note in its first 15 lines (Apache-2.0, section 4(b)),
// or when any tracked file says "Derived from" or "Ported from" there: source
// projects are named only in docs/comparison.md. Skills are Markdown: the note
// goes in an HTML comment right after the frontmatter.
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const head = (f) => readFileSync(f, 'utf8').split('\n').slice(0, 15).join('\n');
const errors = [];

const modified = readFileSync('scripts/modified-files.txt', 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
for (const f of modified) {
  if (!existsSync(f)) errors.push(`${f}: listed in scripts/modified-files.txt but missing; update the list`);
  else if (!/Modified by apollo-run/.test(head(f))) errors.push(`${f}: must say "Modified by apollo-run" in its header`);
}

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean)
  .filter((f) => (/\.(ts|tsx|mjs|js|kt|kts|swift|proto|java|py|sh|css)$/.test(f) || /^(skills|packages\/agent\/prompts)\/.*\.md$/.test(f)) && !f.startsWith('scripts/check-attribution') && existsSync(f));
for (const f of files) {
  if (/(Derived|Ported) from/i.test(head(f))) errors.push(`${f}: name source projects only in docs/comparison.md`);
}

if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log(`attribution ok (${modified.length} modified files, ${files.length} files checked)`);
