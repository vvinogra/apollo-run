// The `appolo-mcp` process: wires runStdio to the real process and owns how it exits. bin.ts calls
// main(); tests run the same main() with extra tools from a fixture bin.
import { homedir } from 'node:os';
import { envSecretRedactor } from './redaction.js';
import { routeConsoleToStderr, runStdio, type StdioOptions } from './stdio.js';

/**
 * How long the exit waits for stdout/stderr to flush. It starts only after `runStdio` has resolved,
 * which is after its own bounded wait (`closeTimeoutMs`) for running tools, so it never cuts a
 * tool's cleanup short. It also ends a process that a stray handle (a paused stdin, a stuck child)
 * would keep alive.
 */
export const FLUSH_TIMEOUT_MS = 1_000;

export const EXIT_CRASH = 1;

export function main(options: StdioOptions = {}): void {
  routeConsoleToStderr();
  const redact = envSecretRedactor(process.env);
  let crashed = false;
  const crash = (kind: string, err: unknown): void => {
    if (crashed) return;
    crashed = true;
    process.stderr.write(`appolo-mcp: ${kind}: ${redact(err instanceof Error ? err.message : String(err))}\n`);
    exitAfterFlush(EXIT_CRASH);
  };
  process.on('uncaughtException', (err) => crash('uncaught exception', err));
  process.on('unhandledRejection', (reason) => crash('unhandled rejection', reason));
  runStdio(
    {
      cwd: process.cwd(),
      home: homedir(),
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
      signals: process,
      redact,
    },
    options,
  ).then(
    (code) => {
      if (!crashed) exitAfterFlush(code);
    },
    (err: unknown) => crash('unexpected error', err),
  );
}

/** Exit with `code` once stdout and stderr have flushed, or after `FLUSH_TIMEOUT_MS`. */
function exitAfterFlush(code: number): void {
  process.exitCode = code;
  setTimeout(() => process.exit(code), FLUSH_TIMEOUT_MS).unref();
  let pending = 2;
  const flushed = (): void => {
    pending -= 1;
    if (pending === 0) process.exit(code);
  };
  for (const stream of [process.stdout, process.stderr]) {
    if (stream.writable) stream.write('', flushed);
    else flushed();
  }
}
