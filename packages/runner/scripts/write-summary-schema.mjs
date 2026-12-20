#!/usr/bin/env node
// Write packages/runner/schemas/summary.v<N>.schema.json from the model in src/summary-schema.ts.
// Run it after changing that model: `npm run schema -w @apollo-run/runner` (it builds first).
// A test (summary-schema.test.ts) fails while the checked-in file is not what the model generates.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUMMARY_SCHEMA_FILE, summaryJsonSchemaText } from '../dist/summary-schema.js';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'schemas');
mkdirSync(dir, { recursive: true });
const file = path.join(dir, SUMMARY_SCHEMA_FILE);
writeFileSync(file, summaryJsonSchemaText());
console.log(`wrote ${path.relative(process.cwd(), file)}`);
