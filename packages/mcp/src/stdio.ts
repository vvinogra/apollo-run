import { Console } from 'node:console';
import type { Readable, Writable } from 'node:stream';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { PACKAGE_INFO } from './package-info.js';
import { createServer, type CreateServerOptions, type ServerDeps } from './server.js';

/** Exit codes: stdin closed (the host went away) is a normal end; signals use 128 + signal number. */
export const EXIT_OK = 0;
export const EXIT_SIGINT = 130;
export const EXIT_SIGTERM = 143;

/** How long shutdown waits for in-flight work to close before giving up. */
export const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

/** Where SIGINT/SIGTERM come from (process by default). */
export interface SignalSource {
  on(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
  off(signal: 'SIGINT' | 'SIGTERM', listener: () => void): unknown;
}

export interface StdioDeps extends Omit<ServerDeps, 'shutdown'> {
  stdin: Readable;
  /** Protocol messages only. */
  stdout: Writable;
  signals: SignalSource;
}

export interface StdioOptions extends CreateServerOptions {
  closeTimeoutMs?: number;
}

/**
 * Serve MCP over stdin/stdout until stdin closes, SIGINT or SIGTERM. Both protocol eras are
 * served (2025 `initialize` and 2026-07-28). Shutdown aborts every tool's signal, closes the
 * server and resolves with the exit code; a second signal resolves at once.
 */
export function runStdio(deps: StdioDeps, options: StdioOptions = {}): Promise<number> {
  const redact = deps.redact ?? ((text: string) => text);
  const log = (line: string): void => {
    deps.stderr.write(`appolo-mcp: ${redact(line)}\n`);
  };
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const shutdown = new AbortController();
  const handle = serveStdio(() => createServer({ ...deps, shutdown: shutdown.signal }, options), {
    transport: new StdioServerTransport(deps.stdin, deps.stdout),
    onerror: (err) => log(`stdio: ${err.message}`),
  });
  return new Promise<number>((resolve) => {
    let stopping = false;
    const finish = (code: number): void => {
      deps.stdin.off('end', onStdinClosed);
      deps.stdin.off('close', onStdinClosed);
      deps.signals.off('SIGINT', onSigint);
      deps.signals.off('SIGTERM', onSigterm);
      resolve(code);
    };
    const stop = (code: number, reason: string): void => {
      if (stopping) return;
      stopping = true;
      log(`shutting down: ${reason}`);
      shutdown.abort(new Error(`appolo-mcp is shutting down: ${reason}`));
      const timer = setTimeout(() => {
        log(`server did not close within ${closeTimeoutMs} ms; exiting`);
        finish(code);
      }, closeTimeoutMs);
      timer.unref();
      handle
        .close()
        .catch((err: unknown) => log(`close failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => {
          clearTimeout(timer);
          finish(code);
        });
    };
    const onSignal = (code: number, name: string): void => {
      if (!stopping) return stop(code, name);
      log(`${name} again; exiting now`);
      finish(code);
    };
    const onStdinClosed = (): void => stop(EXIT_OK, 'stdin closed');
    const onSigint = (): void => onSignal(EXIT_SIGINT, 'SIGINT');
    const onSigterm = (): void => onSignal(EXIT_SIGTERM, 'SIGTERM');
    deps.stdin.on('end', onStdinClosed);
    deps.stdin.on('close', onStdinClosed);
    deps.signals.on('SIGINT', onSigint);
    deps.signals.on('SIGTERM', onSigterm);
    // Logged after the listeners are attached: a host (or test) may signal as soon as it reads this.
    log(`${PACKAGE_INFO.name} ${PACKAGE_INFO.version} serving MCP on stdio`);
    if (deps.stdin.readableEnded || deps.stdin.destroyed) onStdinClosed();
  });
}

/**
 * Point `console.*` at stderr, so stray logging (ours or a dependency's) cannot corrupt the
 * protocol stream on stdout. The bin calls it first thing.
 */
export function routeConsoleToStderr(stderr: Writable = process.stderr): void {
  globalThis.console = new Console({ stdout: stderr, stderr });
}
