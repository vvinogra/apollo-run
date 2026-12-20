import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CleanupStack, sharedSignalCleanup, type DeviceInfo, type SignalCleanup } from '@apollo-run/devices';
import { NetworkCapture, preflightMitmdump, type MitmdumpCommand, type NetworkCaptureOptions } from './capture.js';
import { writeRedactedHar } from './redact.js';
import { summarizeHar, type SlowRequest } from './summary.js';

/** The redacted HAR's name in a test's artifacts dir. */
export const NETWORK_HAR_FILE = 'network.har';

/** How long `finish` waits for the device proxy reset before it stops mitmdump anyway. */
export const DETACH_TIMEOUT_MS = 15_000;

/** The device side of a capture (the runner's `Driver`, structurally). */
export interface CaptureDriver {
  readonly device: Pick<DeviceInfo, 'id' | 'platform'>;
  attachProxy?(opts: { port: number; caCertPath?: string }, signal?: AbortSignal): Promise<void>;
  detachProxy?(): Promise<void>;
}

/** What a finished capture reports (the runner's `NetworkSummary`, structurally). */
export interface CaptureSummary {
  /** `network.har`, relative to the test's artifacts dir; absent when none was written. */
  har?: string;
  total: number;
  failed: number;
  slowest: SlowRequest[];
  byHost: Record<string, number>;
  /** Why the capture is incomplete or missing (scrubbed). */
  problem?: string;
  /** False when the device proxy may still point at the capture. */
  proxyReset?: false;
}

/** One started capture (the runner's `NetworkCaptureSession`, structurally). */
export interface CaptureSession {
  finish(scrub: (text: string) => string): Promise<CaptureSummary>;
  abort(): Promise<void>;
}

/** The capture of one test attempt (the runner's `NetworkCaptureHook`, structurally). */
export interface CaptureHook {
  start(driver: CaptureDriver, signal: AbortSignal): Promise<CaptureSession>;
}

export interface RunNetworkCaptureOptions extends MitmdumpCommand {
  /** mitmdump's environment (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Parent of the run's private mitmproxy directory and the raw HARs (default `os.tmpdir()`). */
  tmpRoot?: string;
  /** Cancels the preflight and the warm-up. */
  signal?: AbortSignal;
  /**
   * Async cleanup on SIGINT/SIGTERM (default: the process-wide one, which exits the process
   * afterwards; null to opt out, for a caller that cancels gracefully and disposes the capture
   * itself). Either way, a `process.on('exit')` hook kills every mitmdump and removes the CA and
   * the raw HARs synchronously, whoever exits the process.
   */
  signalCleanup?: SignalCleanup | null;
  /** Where the exit hook is installed (default `process`). */
  exitTarget?: Pick<NodeJS.Process, 'on' | 'off'>;
  /**
   * A mitmproxy directory to keep (its CA reused across runs, e.g. `~/.mitmproxy` for an iPhone
   * that trusts that CA): created 0700 when missing, its CA made by the warm-up when missing, and
   * never deleted. Without it, the run makes a private directory and deletes it at the end.
   */
  confdir?: string;
  /** Extra NetworkCapture options (tests: spawner, clock, timeouts; listenHost, extraArgs). */
  capture?: Omit<NetworkCaptureOptions, 'confdir' | 'command' | 'commandArgs' | 'env' | 'tmpRoot' | 'signalCleanup'>;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** The first line of an error: mitmdump's start errors carry its stderr after it, which can quote request URLs. */
const firstLine = (err: unknown): string => messageOf(err).split('\n')[0]!;

/**
 * Network capture for a whole run (`apollo-run run --capture-network`): one mitmproxy CA per run, one
 * mitmdump per test attempt.
 *
 * `open` checks that mitmdump is installed and new enough, then starts and stops it once in a
 * private 0700 directory, so the run fails before its first test when mitmdump cannot run, and the
 * CA exists before tests on several shards start at once (they never race to create it). The
 * directory holds the CA's key: it is never copied into artifacts and is removed by `dispose`, on
 * SIGINT/SIGTERM, and in any case when the process exits.
 *
 * Each attempt's hook (`hook(dir)`) starts its own mitmdump on a free 127.0.0.1 port and points the
 * device at it (`attachProxy`); its session's `finish` resets the device proxy (bounded by
 * DETACH_TIMEOUT_MS), stops mitmdump and writes `<dir>/network.har`, redacted with the test's
 * scrub, then returns the summary. `abort` (a finish the runner gave up on) kills mitmdump and
 * makes a late `finish` write nothing. Only Android devices route their traffic through the
 * proxy: an iOS simulator shares the host's network, so `start` refuses it rather than produce an
 * empty capture. Problem messages never quote mitmdump's stderr, which can print request URLs.
 */
export class RunNetworkCapture {
  private disposed = false;
  /** Every mitmdump of the run not yet disposed: `dispose` and the exit hook kill them. */
  private readonly live = new Set<NetworkCapture>();
  private readonly onExit = (): void => this.disposeSync();

  private constructor(
    private readonly confdir: string,
    private readonly opts: RunNetworkCaptureOptions,
    private readonly cleanup: CleanupStack,
    private readonly unregisterSignal: () => void,
  ) {
    (opts.exitTarget ?? process).on('exit', this.onExit);
  }

  static async open(opts: RunNetworkCaptureOptions = {}): Promise<RunNetworkCapture> {
    await preflightMitmdump({
      ...(opts.command !== undefined ? { command: opts.command } : {}),
      ...(opts.commandArgs ? { commandArgs: opts.commandArgs } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    const cleanup = new CleanupStack();
    const sc = opts.signalCleanup === undefined ? sharedSignalCleanup() : opts.signalCleanup;
    const unregister = sc ? sc.register(cleanup) : (): void => undefined;
    let confdir: string | undefined;
    // Registered before the directory exists: a signal at any point removes it.
    const kept = opts.confdir !== undefined;
    cleanup.add('confdir', () => { if (confdir && !kept) rmSync(confdir, { recursive: true, force: true }); });
    let run: RunNetworkCapture;
    try {
      if (kept) {
        confdir = opts.confdir!;
        mkdirSync(confdir, { recursive: true, mode: 0o700 });
        secureConfdir(confdir);
      } else {
        confdir = mkdtempSync(path.join(opts.tmpRoot ?? tmpdir(), 'apollo-mitmproxy-run-'));
        chmodSync(confdir, 0o700);
      }
      run = new RunNetworkCapture(confdir, opts, cleanup, unregister);
    } catch (err) {
      await cleanup.runAll();
      unregister();
      throw err;
    }
    try {
      await run.warmUp();
    } catch (err) {
      await run.dispose();
      throw err;
    }
    return run;
  }

  /** The CA certificate (public part) the run's mitmdump instances sign with. */
  get caCertPath(): string {
    return path.join(this.confdir, 'mitmproxy-ca-cert.pem');
  }

  private newCapture(): NetworkCapture {
    const capture = new NetworkCapture({
      ...this.opts.capture,
      ...(this.opts.signalCleanup !== undefined ? { signalCleanup: this.opts.signalCleanup } : {}),
      confdir: this.confdir,
      ...(this.opts.command !== undefined ? { command: this.opts.command } : {}),
      ...(this.opts.commandArgs ? { commandArgs: this.opts.commandArgs } : {}),
      ...(this.opts.env ? { env: this.opts.env } : {}),
      ...(this.opts.tmpRoot !== undefined ? { tmpRoot: this.opts.tmpRoot } : {}),
    });
    this.live.add(capture);
    return capture;
  }

  private async release(capture: NetworkCapture): Promise<void> {
    try {
      await capture.dispose();
    } finally {
      this.live.delete(capture);
    }
  }

  private async warmUp(): Promise<void> {
    const capture = this.newCapture();
    try {
      await capture.start(this.opts.signal ? { signal: this.opts.signal } : {});
      const raw = await capture.stop();
      if (raw) rmSync(raw, { force: true });
    } finally {
      await this.release(capture);
    }
    if (!existsSync(this.caCertPath)) throw new Error(`mitmdump did not write its CA certificate to ${this.caCertPath}`);
    // The warm-up may have made the CA (its key) in a kept directory.
    if (this.opts.confdir !== undefined) secureConfdir(this.confdir);
  }

  /**
   * The capture of one test attempt whose artifacts dir is `dir` (the runner's `networkCapture(test, dir)`).
   * `routing: 'external'`: the device's traffic reaches mitmdump without the driver's proxy (mitmdump's
   * local capture mode on a simulator, or a Wi-Fi proxy the user set on a real device), so no proxy is
   * set or reset and any platform is accepted; `port` keeps mitmdump on one port across sessions.
   */
  hook(dir: string, opts: { routing?: 'device-proxy' | 'external'; port?: number } = {}): CaptureHook {
    return {
      start: async (driver, signal) => {
        if (this.disposed) throw new Error('network capture is closed');
        return startSession(this.newCapture(), (c) => this.release(c), driver, dir, this.caCertPath, signal, opts);
      },
    };
  }

  /**
   * Removes the run's mitmproxy directory (its CA key) and kills every mitmdump still running,
   * removing their raw HARs. The CA goes first, whatever the kills do. Idempotent.
   */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      await Promise.allSettled([this.cleanup.runAll(), ...[...this.live].map((c) => this.release(c))]);
      // Again: a capture that was still starting may have made mitmproxy recreate it.
      if (this.opts.confdir === undefined) rmSync(this.confdir, { recursive: true, force: true });
    } finally {
      this.unregisterSignal();
      (this.opts.exitTarget ?? process).off('exit', this.onExit);
    }
  }

  /** The exit hook: synchronous, so it also runs when something else calls `process.exit`. */
  private disposeSync(): void {
    this.disposed = true;
    for (const c of this.live) {
      try {
        c.disposeSync();
      } catch {
        // Best effort: keep going.
      }
    }
    this.live.clear();
    try {
      if (this.opts.confdir === undefined) rmSync(this.confdir, { recursive: true, force: true });
    } catch {
      // A throw in an exit listener would skip the others and change the exit code.
    }
    this.unregisterSignal();
    (this.opts.exitTarget ?? process).off('exit', this.onExit);
  }
}

/** The files of a mitmproxy directory that hold the CA's private key. */
export const CA_KEY_FILES = ['mitmproxy-ca.pem', 'mitmproxy-ca.p12'] as const;

/**
 * Make a kept mitmproxy directory private: the directory 0700, its CA key files 0600 (a
 * directory made by mitmproxy itself, or by hand, may be readable by other users of the Mac).
 * Throws when it cannot (another user owns it), so a capture never signs with a key others read.
 */
export function secureConfdir(dir: string): void {
  const st = statSync(dir);
  if (!st.isDirectory()) throw new Error(`the mitmproxy directory ${dir} is not a directory`);
  if ((st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
  for (const name of CA_KEY_FILES) {
    const file = path.join(dir, name);
    let mode: number;
    try {
      mode = lstatSync(file).mode;
    } catch {
      continue;
    }
    if ((mode & 0o077) !== 0) chmodSync(file, 0o600);
  }
}

async function startSession(
  capture: NetworkCapture,
  release: (c: NetworkCapture) => Promise<void>,
  driver: CaptureDriver,
  dir: string,
  caCertPath: string,
  signal: AbortSignal,
  route: { routing?: 'device-proxy' | 'external'; port?: number } = {},
): Promise<CaptureSession> {
  const { platform, id } = driver.device;
  const external = route.routing === 'external';
  const attach = external ? async (): Promise<void> => undefined : driver.attachProxy?.bind(driver);
  const detach = external ? async (): Promise<void> => undefined : driver.detachProxy?.bind(driver);
  if (!external && (platform !== 'android' || !attach || !detach)) {
    await release(capture);
    throw new Error(platform === 'ios'
      ? 'network capture routes device traffic on Android only: an iOS simulator shares the host\'s network, so its requests would not reach the proxy'
      : `the driver for ${id} cannot set a capture proxy`);
  }
  try {
    const { port } = await capture.start({ signal, ...(route.port !== undefined ? { port: route.port } : {}) });
    // AndroidDriver rolls a failed attach back itself.
    await attach!({ port, caCertPath }, signal);
  } catch (err) {
    await release(capture).catch(() => undefined);
    if (signal.aborted) throw err;
    throw new Error(firstLine(err), { cause: err });
  }
  let finished = false;
  let aborted = false;
  return {
    abort: async () => {
      aborted = true;
      await release(capture).catch(() => undefined);
      // A finish already past its write: the runner reported no HAR, so none stays.
      rmSync(path.join(dir, NETWORK_HAR_FILE), { force: true });
    },
    finish: async (scrub): Promise<CaptureSummary> => {
      if (finished) throw new Error('network capture already finished');
      finished = true;
      const problems: string[] = [];
      let proxyReset = true;
      let summary: CaptureSummary = { total: 0, failed: 0, slowest: [], byHost: {} };
      try {
        let timer: NodeJS.Timeout | undefined;
        try {
          const detached = await Promise.race([
            detach!().then(() => true),
            new Promise<false>((r) => { timer = setTimeout(() => r(false), DETACH_TIMEOUT_MS); }),
          ]);
          if (!detached) {
            proxyReset = false;
            problems.push(`resetting the device proxy did not finish within ${DETACH_TIMEOUT_MS / 1000} s`);
          }
        } catch (err) {
          proxyReset = false;
          problems.push(`resetting the device proxy failed: ${messageOf(err)}`);
        } finally {
          clearTimeout(timer);
        }
        let raw: string | null = null;
        try {
          raw = await capture.stop();
        } catch (err) {
          problems.push(`stopping mitmdump failed: ${firstLine(err)}`);
        }
        const crash = capture.crash;
        // A cancelled run: Ctrl-C in a terminal sends SIGINT to mitmdump too; its clean shutdown is not a crash.
        if (crash && !(signal.aborted && (crash.signal === 'SIGINT' || crash.exitCode === 0))) {
          // Not its stderr: a traceback can print a request with its URL, unmasked.
          const how = crash.signal ? `signal ${crash.signal}` : `code ${String(crash.exitCode)}`;
          problems.push(`mitmdump exited during the test (${how}); requests after that were not captured`);
        }
        if (aborted) {
          // The runner gave up on this finish: no artifact appears after the result said there is none.
          if (raw) rmSync(raw, { force: true });
        } else if (raw) {
          try {
            mkdirSync(dir, { recursive: true });
            const har = writeRedactedHar(raw, path.join(dir, NETWORK_HAR_FILE), { scrub });
            summary = { har: NETWORK_HAR_FILE, ...summarizeHar(har) };
          } catch (err) {
            // Never the parser's message: it can quote the raw (unredacted) HAR.
            const code = (err as NodeJS.ErrnoException).code;
            problems.push(`the HAR could not be redacted and written (${code ?? (err instanceof Error ? err.name : 'error')})`);
          }
        } else if (!crash) {
          problems.push('mitmdump wrote no HAR');
        }
      } finally {
        await release(capture).catch((err: unknown) => { problems.push(`mitmdump cleanup failed: ${firstLine(err)}`); });
      }
      return {
        ...summary,
        ...(problems.length ? { problem: scrub(problems.join('; ')) } : {}),
        ...(proxyReset ? {} : { proxyReset: false as const }),
      };
    },
  };
}
