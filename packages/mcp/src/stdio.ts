import { Console } from 'node:console';
import type { Readable, Writable } from 'node:stream';
import { sharedSignalCleanup } from '@apollo-run/devices';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { PACKAGE_INFO } from './package-info.js';
import { secretRedactor } from './redaction.js';
import { DEFAULT_CLOSE_TIMEOUT_MS, InflightCalls } from './registry.js';
import { RunService } from './runs.js';
import { createServer, type CreateServerOptions, type ServerBaseDeps } from './server.js';
import { checkToolGroups, isEveryToolGroup, TOOL_GROUPS } from './tools/groups.js';

/** Exit codes: the host going away (stdin or stdout closed) is a normal end; signals use 128 + signal number. */
export const EXIT_OK = 0;
export const EXIT_SIGHUP = 129;
export const EXIT_SIGINT = 130;
export const EXIT_SIGTERM = 143;

export { DEFAULT_CLOSE_TIMEOUT_MS };

/** After a signal that comes during the shutdown, how long the releases under way still get. */
export const RELEASE_ON_EXIT_MS = 2_000;

/** The signals that shut the server down. SIGHUP is the host's terminal or session going away. */
export type ShutdownSignal = 'SIGHUP' | 'SIGINT' | 'SIGTERM';

/** Where SIGHUP/SIGINT/SIGTERM come from (process by default). */
export interface SignalSource {
  on(signal: ShutdownSignal, listener: () => void): unknown;
  off(signal: ShutdownSignal, listener: () => void): unknown;
}

export interface StdioDeps extends Omit<ServerBaseDeps, 'inflight' | 'closeTimeoutMs' | 'hurry'> {
  stdin: Readable;
  /** Protocol messages only. */
  stdout: Writable;
  signals: SignalSource;
  /**
   * Aborting it aborts every running tool's signal at once, with its reason: their abort listeners
   * have run when `abort()` returns. It does not stop the server or wait for anything. The bin
   * aborts it when the process crashes, just before it exits.
   */
  abort?: AbortSignal;
  /**
   * For a signal that comes during the shutdown: the drivers stop waiting for a hung on-device
   * driver, so the rest is released in time. Default: `sharedSignalCleanup().hurry()`, the registry
   * of the drivers the server's own device pool creates.
   */
  hurryDrivers?: () => void;
  /**
   * What the device releases have not put back or stopped, said before an exit that does not wait for
   * them. Default: `sharedSignalCleanup().whatIsLeft()`.
   */
  whatIsLeft?: () => string[];
}

export interface StdioOptions extends CreateServerOptions {
  closeTimeoutMs?: number;
}

/**
 * Error codes of a write to a pipe whose reader is gone: what a host that exited looks like. They
 * end the connection; they are never a crash.
 */
export const CLOSED_PIPE_CODES: ReadonlySet<string> = new Set(['EPIPE', 'ERR_STREAM_DESTROYED', 'EOF']);

/** Whether `err` is a write to a closed pipe (`CLOSED_PIPE_CODES`). */
export function isClosedPipeError(err: unknown): boolean {
  const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
  return typeof code === 'string' && CLOSED_PIPE_CODES.has(code);
}

/** The SDK's stdio transport, reporting when it closes, also when it closes itself. */
class ObservedStdioTransport extends StdioServerTransport {
  readonly #onClosed: () => void;

  constructor(stdin: Readable, stdout: Writable, onClosed: () => void) {
    super(stdin, stdout);
    this.#onClosed = onClosed;
  }

  override async close(): Promise<void> {
    await super.close();
    this.#onClosed();
  }
}

/**
 * Serve MCP over stdin/stdout until the connection ends or SIGHUP, SIGINT or SIGTERM. The
 * connection ends when stdin closes or fails, stdout fails (the host is gone: `EPIPE`), or the
 * transport closes itself (a line over its size limit); each is a graceful shutdown that resolves
 * `EXIT_OK`. A signal resolves 128 + its number. Both protocol eras are served (2025 `initialize`
 * and 2026-07-28). Shutdown aborts every tool's signal, waits for the running tool calls to settle,
 * closes the server and resolves with the exit code; the wait and the close together are bounded
 * by `closeTimeoutMs`. A signal during the shutdown hurries it (the devices are released at once,
 * within RELEASE_ON_EXIT_MS), and the one after that resolves at once; a repeated SIGHUP, which a
 * closing terminal sends, counts as neither. The tools are those of `options.toolGroups`
 * (every group by default), the same for every connection until the process ends; a selection that
 * cannot work throws ToolGroupsError before anything is served.
 */
export function runStdio(deps: StdioDeps, options: StdioOptions = {}): Promise<number> {
  const toolGroups = checkToolGroups(options.toolGroups ?? TOOL_GROUPS);
  const redact = deps.redact ?? secretRedactor();
  const log = (line: string): void => {
    try {
      deps.stderr.write(`apollo-mcp: ${redact(line)}\n`);
    } catch {
      // A log line that cannot be written must not stop the shutdown it reports.
    }
  };
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  const shutdown = new AbortController();
  const hurry = new AbortController();
  const inflight = new InflightCalls();
  // One for the process: runs outlive the calls that start them, and serveStdio may build two servers.
  const runs = new RunService({
    cwd: deps.cwd,
    ...(deps.chooseWorkspace ? { chooseWorkspace: true } : {}),
    home: deps.home,
    env: deps.env ?? process.env,
    shutdown: shutdown.signal,
    hurry: hurry.signal,
    inflight,
    closeTimeoutMs,
    log,
    ...(options.runs ? { options: options.runs } : {}),
  });
  return new Promise<number>((resolve) => {
    let stopping = false;
    let finished = false;
    let hungUp = false;
    // A signal during the shutdown makes the code its own.
    let exitCode = EXIT_OK;
    let timer: NodeJS.Timeout | undefined;
    let hurryTimer: NodeJS.Timeout | undefined;
    const finish = (code: number): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      clearTimeout(hurryTimer);
      deps.stdin.off('end', onStdinClosed);
      deps.stdin.off('close', onStdinClosed);
      deps.stdin.off('error', onStdinError);
      deps.stdout.off('error', onStdoutError);
      deps.signals.off('SIGHUP', onSighup);
      deps.signals.off('SIGINT', onSigint);
      deps.signals.off('SIGTERM', onSigterm);
      deps.abort?.removeEventListener('abort', onAbort);
      log(`exiting with code ${code}`);
      resolve(code);
    };
    const stop = (code: number, reason: string): void => {
      if (stopping) return;
      stopping = true;
      exitCode = code;
      log(`shutting down: ${reason}`);
      shutdown.abort(new Error(`apollo-mcp is shutting down: ${reason}`));
      // Not unref'd: it is what ends a shutdown whose tool never settles and holds no handle.
      timer = setTimeout(() => {
        const running = inflight.size > 0 ? `${inflight.size} tool call(s) still running; ` : '';
        log(`${running}shutdown did not finish within ${closeTimeoutMs} ms; exiting anyway`);
        finish(exitCode);
      }, closeTimeoutMs);
      void (async () => {
        if (inflight.size > 0) log(`waiting up to ${closeTimeoutMs} ms for ${inflight.size} tool call(s) to finish`);
        // Tools first, so a call's result can still be sent while the connection is open. The SDK
        // sends a settled call's answer in microtasks; one macrotask later it has been written.
        await inflight.settled();
        await new Promise((resolve) => setImmediate(resolve));
        // Read one macrotask after stop() at the earliest, so always after `handle` below is set.
        await handle.close().catch((err: unknown) => log(`close failed: ${describe(err)}`));
        finish(exitCode);
      })();
    };
    const sayWhatIsLeft = (): void => {
      for (const line of (deps.whatIsLeft ?? (() => sharedSignalCleanup().whatIsLeft()))()) log(`warning: ${line}`);
    };
    const onSignal = (code: number, name: ShutdownSignal): void => {
      // A closing terminal sends SIGHUP twice (the shell, then the kernel): one request.
      if (name === 'SIGHUP') {
        if (hungUp) return;
        hungUp = true;
      }
      if (!stopping) return stop(code, name);
      if (hurry.signal.aborted) {
        log(`${name} again; exiting now`);
        sayWhatIsLeft();
        finish(code);
        return;
      }
      // Exiting here would leave settings changed, port forwards and the on-device driver behind.
      // A host that closes stdin and then signals, or sends SIGINT and then SIGTERM, ends up here.
      log(`${name} while shutting down: releasing the devices, then exiting within ${RELEASE_ON_EXIT_MS} ms`);
      exitCode = code;
      (deps.hurryDrivers ?? (() => sharedSignalCleanup().hurry()))();
      hurry.abort(new Error('a signal during the shutdown'));
      hurryTimer = setTimeout(() => {
        log(`the releases did not finish within ${RELEASE_ON_EXIT_MS} ms; exiting anyway`);
        sayWhatIsLeft();
        finish(code);
      }, RELEASE_ON_EXIT_MS);
    };
    const onStdinClosed = (): void => stop(EXIT_OK, 'stdin closed');
    const onStdinError = (err: unknown): void => stop(EXIT_OK, `stdin failed: ${describe(err)}`);
    const onStdoutError = (err: unknown): void =>
      stop(EXIT_OK, isClosedPipeError(err) ? `stdout closed: ${describe(err)}` : `stdout failed: ${describe(err)}`);
    const onTransportClosed = (): void => stop(EXIT_OK, 'the stdio connection closed');
    const onSighup = (): void => onSignal(EXIT_SIGHUP, 'SIGHUP');
    const onSigint = (): void => onSignal(EXIT_SIGINT, 'SIGINT');
    const onSigterm = (): void => onSignal(EXIT_SIGTERM, 'SIGTERM');
    const onAbort = (): void => shutdown.abort(deps.abort?.reason);
    // Before the transport attaches its own listeners, so the shutdown reason names the stream.
    deps.stdin.on('end', onStdinClosed);
    deps.stdin.on('close', onStdinClosed);
    deps.stdin.on('error', onStdinError);
    deps.stdout.on('error', onStdoutError);
    deps.signals.on('SIGHUP', onSighup);
    deps.signals.on('SIGINT', onSigint);
    deps.signals.on('SIGTERM', onSigterm);
    if (deps.abort?.aborted) onAbort();
    else deps.abort?.addEventListener('abort', onAbort, { once: true });
    const handle = serveStdio(() => createServer({ ...deps, redact, shutdown: shutdown.signal, inflight, runs }, { ...options, toolGroups }), {
      transport: new ObservedStdioTransport(deps.stdin, deps.stdout, onTransportClosed),
      onerror: (err) => log(`stdio: ${err.message}`),
    });
    // Logged after the listeners are attached: a host (or test) may signal as soon as it reads this.
    log(`${PACKAGE_INFO.name} ${PACKAGE_INFO.version} serving MCP on stdio${isEveryToolGroup(toolGroups) ? '' : ` (tool groups: ${toolGroups.join(', ')})`}`);
    if (deps.stdin.readableEnded || deps.stdin.destroyed) onStdinClosed();
  });
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Point `console.*` at stderr, so stray logging (ours or a dependency's) cannot corrupt the
 * protocol stream on stdout. The bin calls it first thing.
 */
export function routeConsoleToStderr(stderr: Writable = process.stderr): void {
  globalThis.console = new Console({ stdout: stderr, stderr });
}
