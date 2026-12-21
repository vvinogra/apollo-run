#!/usr/bin/env node
// Write the published JSON Schema files in packages/runner/schemas/ from their zod models:
// summary.v<N>.schema.json (src/summary-schema.ts) and the documents `apollo-run` prints with
// --json (src/cli-output-schema.ts): run-result, run-plan and cli-error.
// Run it after changing a model: `npm run schema -w @apollo-run/runner` (it builds first).
// A test (summary-schema.test.ts, cli-output-schema.test.ts) fails while a checked-in file is not
// what its model generates.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliOutputSchemaTexts } from '../dist/cli-output-schema.js';
import { SUMMARY_SCHEMA_FILE, summaryJsonSchemaText } from '../dist/summary-schema.js';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'schemas');
mkdirSync(dir, { recursive: true });
for (const [name, text] of Object.entries({ [SUMMARY_SCHEMA_FILE]: summaryJsonSchemaText(), ...cliOutputSchemaTexts() })) {
  const file = path.join(dir, name);
  writeFileSync(file, text);
  console.log(`wrote ${path.relative(process.cwd(), file)}`);
}
