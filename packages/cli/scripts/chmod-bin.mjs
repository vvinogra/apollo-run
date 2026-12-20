#!/usr/bin/env node
// Makes dist/bin.js executable after a build (tsc writes it 0644), so the `apollo-run` bin link
// works when run directly. No shell: fs.chmodSync. On Windows the mode is ignored, which is fine:
// npm's bin shims run node there.
import { chmodSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
if (!existsSync(bin)) {
  console.error(`chmod-bin: ${bin} not found; build @apollo-run/cli first`);
  process.exit(1);
}
chmodSync(bin, 0o755);
