/**
 * `apollo-run run`'s flags, as node:util parseArgs options. Kept apart from run-command.ts, which
 * loads the runner: the entry checks the flags against this first, so a mistyped one fails at once.
 */
import type { ParseArgsConfig } from 'node:util';

export const RUN_FLAGS = {
  profile: { type: 'string' },
  strict: { type: 'boolean' },
  'verify-expected': { type: 'boolean' },
  'fail-on-no-device': { type: 'boolean' },
  retries: { type: 'string' },
  shards: { type: 'string' },
  suite: { type: 'string' },
  tag: { type: 'string', multiple: true },
  'exclude-tag': { type: 'string', multiple: true },
  artifacts: { type: 'string' },
  env: { type: 'string' },
  'max-cost-usd': { type: 'string' },
  'max-run-cost-usd': { type: 'string' },
  'timeout-s': { type: 'string' },
  'max-actions': { type: 'string' },
  platform: { type: 'string' },
  device: { type: 'string', multiple: true },
  models: { type: 'string' },
  cache: { type: 'string' },
  'no-install': { type: 'boolean' },
  'capture-network': { type: 'boolean' },
  allow: { type: 'string', multiple: true },
  'record-video': { type: 'boolean' },
  'last-failed': { type: 'boolean' },
  json: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  quiet: { type: 'boolean', short: 'q' },
  debug: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const satisfies NonNullable<ParseArgsConfig['options']>;
