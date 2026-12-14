// Test fixture, not shipped as a bin: the real appolo-mcp process (main()) with two extra tools that
// stdio.test.ts needs to see shutdown and crash handling end to end. Spawned with an argument array.
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { main } from '../main.js';
import { defineTool } from '../registry.js';
import { BUILTIN_TOOLS } from '../tools/index.js';

const hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * Waits for its signal, then takes `cleanupMs` to clean up (as stopping a device session would) and,
 * when given a `marker` path, writes `cleaned up` there: the evidence when stderr is gone. When given
 * an `abortMarker` path, its abort listener writes `aborted` there at once, synchronously: the
 * evidence that the listener ran when the process exits without waiting (a crash).
 */
const slow = defineTool({
  name: 'slow',
  title: 'Slow cleanup',
  description: 'Runs until aborted, then cleans up for cleanupMs.',
  input: z.object({
    cleanupMs: z.number().int().min(0).max(10_000),
    marker: z.string().optional(),
    abortMarker: z.string().optional(),
  }),
  output: z.object({}),
  hints,
  async run({ cleanupMs, marker, abortMarker }, ctx) {
    process.stderr.write('fixture: slow started\n');
    await new Promise<void>((resolve) =>
      ctx.signal.addEventListener(
        'abort',
        () => {
          if (abortMarker !== undefined) writeFileSync(abortMarker, 'aborted');
          resolve();
        },
        { once: true },
      ),
    );
    await sleep(cleanupMs);
    if (marker !== undefined) writeFileSync(marker, 'cleaned up');
    process.stderr.write('fixture: slow cleaned up\n');
    throw ctx.signal.reason;
  },
});

/**
 * Throws outside any call (uncaught exception) or leaves a rejection unhandled; the message quotes a
 * secret. `unformattable` rejects with a value that `String()` cannot convert.
 */
const crash = defineTool({
  name: 'crash',
  title: 'Crash',
  description: 'Crashes the process after answering.',
  input: z.object({ kind: z.enum(['exception', 'rejection', 'unformattable']) }),
  output: z.object({}),
  hints,
  async run({ kind }) {
    const error = new Error(`boom ${process.env.OPENAI_API_KEY ?? ''}`);
    if (kind === 'exception') {
      setImmediate(() => {
        throw error;
      });
    } else if (kind === 'rejection') {
      void Promise.reject(error);
    } else {
      void Promise.reject(Object.create(null));
    }
    return {};
  },
});

main({ tools: [...BUILTIN_TOOLS, slow, crash] });
