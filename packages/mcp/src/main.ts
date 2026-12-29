// The `apollo-mcp` process: wires runStdio to the real process and owns how it exits. bin.ts calls
// main(); tests run the same main() with extra tools from a fixture bin.
import { homedir } from 'node:os';
import { sharedSignalCleanup } from '@apollo-run/devices';
import { envSecretRedactor } from './redaction.js';
import type { Output } from './server.js';
import { routeConsoleToStderr, runStdio, type StdioOptions } from './stdio.js';

/**
 * How long the exit waits for stdout/stderr to flush. It starts only after `runStdio` has resolved,
 * which is after its own bounded wait (`closeTimeoutMs`) for running tools, so it never cuts a
 * tool's cleanup short. It also ends a process that a stray handle (a paused stdin, a stuck child)
 * would keep alive.
 */
export const FLUSH_TIMEOUT_MS = 1_000;

export const EXIT_CRASH = 1;

/** `main`'s options: the server's, plus where workspace discovery starts. */
export interface MainOptions extends StdioOptions {
  /** Where the server looks for the apollo workspace (upward). Default: the process's working directory. */
  cwd?: string;
  /** `ServerBaseDeps.chooseWorkspace`. */
  chooseWorkspace?: boolean;
}

export function main({ cwd = process.cwd(), chooseWorkspace = false, ...options }: MainOptions = {}): void {
  routeConsoleToStderr();
  const redact = envSecretRedactor(process.env);
  // When the host dies, writes to stdout and stderr fail (EPIPE) and each failure is an 'error'
  // event; unhandled, it would be an uncaught exception, a crash that cuts the tools' cleanup
  // short. These are handled: stderr logs stop, and runStdio sees stdin or stdout end and shuts
  // down gracefully, exiting 0 once the tools have cleaned up.
  const stdout = watchPipe(process.stdout);
  const stderr = watchPipe(process.stderr);
  const exit = exitOnce([stdout, stderr]);
  // Aborted on a crash: runStdio aborts every running tool's signal with it.
  const crashed = new AbortController();
  const crash = (kind: string, err: unknown): void => {
    if (crashed.signal.aborted) return;
    process.exitCode = EXIT_CRASH;
    // Before the exit is scheduled, which can exit at once (both pipes gone): the tools' abort
    // listeners run now, synchronously, so they can start their cleanup (kill a child, say). Best
    // effort: the exit does not wait for that cleanup. A listener that throws is reported later as
    // an uncaught exception, which the check above ignores.
    try {
      crashed.abort(new Error(`apollo-mcp crashed (${kind})`));
    } catch {
      // Nothing a tool does may keep the process from exiting.
    }
    // Next, so nothing below (a message that cannot be formatted, a failing write) can keep the
    // process alive or change the code.
    exit(EXIT_CRASH);
    let line: string;
    try {
      line = `apollo-mcp: ${kind}: ${redact(err instanceof Error ? err.message : String(err))}\n`;
    } catch {
      line = `apollo-mcp: ${kind} (its message could not be formatted)\n`;
    }
    stderr.write(line);
  };
  // Held for the life of the process, beside runStdio's own: a signal with no listener would end the
  // process with no 'exit' event, and nothing would kill what the drivers still run. That happens on a
  // second signal while a command runs, which `@apollo-run/security` raises again when nobody listens.
  for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) process.on(signal, () => {});
  // The drivers' cleanups run on a signal but end nothing: runStdio's shutdown does, after the calls
  // under way have written what they write.
  sharedSignalCleanup().leaveExitToOwner();
  process.on('uncaughtException', (err) => crash('uncaught exception', err));
  process.on('unhandledRejection', (reason) => crash('unhandled rejection', reason));
  runStdio(
    {
      cwd,
      chooseWorkspace,
      home: homedir(),
      stdin: process.stdin,
      stdout: process.stdout,
      stderr,
      signals: process,
      redact,
      abort: crashed.signal,
    },
    options,
  ).then(exit, (err: unknown) => crash('unexpected error', err));
}

/** stdout or stderr: writes stop once the stream has failed, and a failure is never thrown. */
interface Pipe extends Output {
  /** Calls `done` once what was written before has been flushed, or at once if the stream failed. */
  flush(done: () => void): void;
}

function watchPipe(stream: NodeJS.WriteStream): Pipe {
  let failed = false;
  // A closed pipe (EPIPE, ERR_STREAM_DESTROYED) is the host going away. Any other error is also no
  // reason to crash: logs stop, and on stdout the transport's own listener ends the connection.
  stream.on('error', () => {
    failed = true;
  });
  return {
    write(text) {
      if (failed) return false;
      try {
        return stream.write(text);
      } catch {
        failed = true;
        return false;
      }
    },
    flush(done) {
      if (failed) return done();
      try {
        stream.write('', () => done());
      } catch {
        done();
      }
    },
  };
}

/**
 * Returns `exit(code)`: exit with `code` once `streams` have flushed, or after `FLUSH_TIMEOUT_MS`.
 * Only the first call schedules the exit; a later `EXIT_CRASH` still changes the code (a crash
 * always exits 1), nothing changes it back.
 */
function exitOnce(streams: readonly Pipe[]): (code: number) => void {
  let final: number | undefined;
  return (code) => {
    const scheduled = final !== undefined;
    if (final !== EXIT_CRASH) final = code;
    process.exitCode = final;
    if (scheduled) return;
    const done = (): never => process.exit(final);
    setTimeout(done, FLUSH_TIMEOUT_MS).unref();
    let pending = streams.length;
    for (const stream of streams) {
      stream.flush(() => {
        pending -= 1;
        if (pending === 0) done();
      });
    }
  };
}
