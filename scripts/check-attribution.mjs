#!/usr/bin/env node
// Fails when a file says it was ported from finalrun-agent or artemis but lacks
// the required "Modified by appolo-run" note, or when anything comes from
// artemis third_party/mobile_use (not allowed; see NOTICE). Code files are
// checked, and the agent skills under skills/ (Markdown: the note goes in an
// HTML comment right after the frontmatter, within the first 15 lines).
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean)
  .filter((f) => (/\.(ts|tsx|mjs|js|kt|kts|swift|proto|java|py)$/.test(f) || /^skills\/.*\.md$/.test(f)) && !f.startsWith('scripts/check-attribution'));
const errors = [];
for (const f of files) {
  const head = readFileSync(f, 'utf8').split('\n').slice(0, 15).join('\n');
  const ported = /(finalrun-agent|google\/artemis|Ported from|Derived from)/i.test(head);
  if (ported && !/Modified by appolo-run/.test(head)) errors.push(`${f}: ported file must say "Modified by appolo-run" in its header`);
  if (/mobile_use|mobile-use/i.test(head)) errors.push(`${f}: code from artemis third_party/mobile_use is not allowed`);
}
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log(`attribution ok (${files.length} files checked)`);
