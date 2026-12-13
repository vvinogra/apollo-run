// Test fixture, not shipped as a bin: the real appolo-mcp process (main()) with two extra tools that
// stdio.test.ts needs to see shutdown and crash handling end to end. Spawned with an argument array.
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { main } from '../main.js';
import { defineTool } from '../registry.js';
import { BUILTIN_TOOLS } from '../tools/index.js';

const hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** Waits for its signal, then takes `cleanupMs` to clean up (as stopping a device session would). */
const slow = defineTool({
  name: 'slow',
  title: 'Slow cleanup',
  description: 'Runs until aborted, then cleans up for cleanupMs.',
  input: z.object({ cleanupMs: z.number().int().min(0).max(10_000) }),
  output: z.object({}),
  hints,
  async run({ cleanupMs }, ctx) {
    process.stderr.write('fixture: slow started\n');
    await new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true }));
    await sleep(cleanupMs);
    process.stderr.write('fixture: slow cleaned up\n');
    throw ctx.signal.reason;
  },
});

/** Throws outside any call (uncaught exception) or leaves a rejection unhandled; the message quotes a secret. */
const crash = defineTool({
  name: 'crash',
  title: 'Crash',
  description: 'Crashes the process after answering.',
  input: z.object({ kind: z.enum(['exception', 'rejection']) }),
  output: z.object({}),
  hints,
  async run({ kind }) {
    const error = new Error(`boom ${process.env.OPENAI_API_KEY ?? ''}`);
    if (kind === 'exception') {
      setImmediate(() => {
        throw error;
      });
    } else {
      void Promise.reject(error);
    }
    return {};
  },
});

main({ tools: [...BUILTIN_TOOLS, slow, crash] });
