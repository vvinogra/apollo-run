import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Requirement "Per-role models": no package other than @apollo-run/providers names a vendor SDK.
const packagesDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VENDOR_IMPORT = /from\s+['"](?:ai|ai\/[^'"]*|@ai-sdk\/[^'"]+|@anthropic-ai\/[^'"]+|openai|@google\/genai|@google-cloud\/vertexai|@aws-sdk\/client-bedrock[^'"]*)['"]/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name)) out.push(p);
  }
  return out;
}

test('only @apollo-run/providers imports vendor LLM SDKs', () => {
  const offenders: string[] = [];
  for (const pkg of readdirSync(packagesDir)) {
    if (pkg === 'providers') continue;
    const src = join(packagesDir, pkg, 'src');
    try {
      statSync(src);
    } catch {
      continue;
    }
    for (const f of walk(src)) if (VENDOR_IMPORT.test(readFileSync(f, 'utf8'))) offenders.push(f);
  }
  assert.deepEqual(offenders, []);
});
