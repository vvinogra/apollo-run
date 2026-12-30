// Test fixture, not shipped as a bin: the real apollo-mcp process (main()) with extra tools that
// stdio.test.ts needs to see shutdown and crash handling end to end. Spawned with an argument array.
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { CleanupStack, sharedSignalCleanup } from '@apollo-run/devices';
import { run as runCommand } from '@apollo-run/security';
import { z } from 'zod';
import { main } from '../main.js';
import { defineTool } from '../registry.js';
import { BUILTIN_TOOLS } from '../tools/index.js';

const hints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/**
 * Waits for its signal, then takes `cleanupMs` to clean up (as stopping a device session would) and,
 * when given a `marker` path, writes `cleaned up` there: the evidence when stderr is gone. When given
 * an `abortMarker` path, its abort listener writes `aborted` there at once, synchronously: the
 * evidence that the listener ran when the process exits without waiting (a crash). With `driver`
 * it also holds what a session holds on a device: a cleanup the drivers' shared registry runs on a
 * signal, done long before the call is.
 */
const slow = defineTool({
  name: 'slow',
  title: 'Slow cleanup',
  description: 'Runs until aborted, then cleans up for cleanupMs.',
  input: z.object({
    cleanupMs: z.number().int().min(0).max(10_000),
    marker: z.string().optional(),
    abortMarker: z.string().optional(),
    driver: z.boolean().optional(),
  }),
  output: z.object({}),
  hints,
  async run({ cleanupMs, marker, abortMarker, driver }, ctx) {
    if (driver === true) {
      const stack = new CleanupStack();
      stack.add('driver', () => { process.stderr.write('fixture: driver released\n'); });
      sharedSignalCleanup().register(stack);
    }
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

/**
 * Holds what a run holds on a device: a process that only SIGKILL ends, registered as a driver
 * registers its runner, under a cleanup that does not finish. Once the shutdown starts it runs a
 * command, as a cleanup runs adb.
 */
const hold = defineTool({
  name: 'hold',
  title: 'Hold a driver process',
  description: 'Starts a process that only SIGKILL ends, and never returns.',
  input: z.object({}),
  output: z.object({}),
  hints,
  async run(_input, ctx) {
    const cleanup = sharedSignalCleanup();
    const stubborn = 'process.on("SIGINT", () => {}); process.on("SIGTERM", () => {}); process.stdout.write("up"); setInterval(() => {}, 1000)';
    const child = spawn(process.execPath, ['-e', stubborn], { stdio: ['ignore', 'pipe', 'ignore'] });
    cleanup.atExit(() => { child.kill('SIGKILL'); });
    const stack = new CleanupStack();
    stack.add('held', () => new Promise<void>(() => {}));
    cleanup.register(stack);
    ctx.signal.addEventListener(
      'abort',
      () => {
        void runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { timeoutMs: 30_000 }).catch(() => {});
        process.stderr.write('fixture: command started\n');
      },
      { once: true },
    );
    await new Promise((resolve) => child.stdout.once('data', resolve));
    process.stderr.write(`fixture: holding ${child.pid}\n`);
    await new Promise<void>(() => {});
    return {};
  },
});

main({ tools: [...BUILTIN_TOOLS, slow, crash, hold] });
