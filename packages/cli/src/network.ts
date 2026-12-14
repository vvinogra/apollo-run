import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CleanupStack, sharedSignalCleanup, type Driver, type SignalCleanup } from '@appolo/devices';
import {
  NetworkCapture,
  preflightMitmdump,
  summarizeHar,
  writeRedactedHar,
  type MitmdumpCommand,
  type NetworkCaptureOptions,
} from '@appolo/network';
import type { NetworkCaptureHook, NetworkCaptureSession, NetworkSummary } from '@appolo/runner';

/** The redacted HAR's name in a test's artifacts dir. */
export const NETWORK_HAR_FILE = 'network.har';

export interface RunNetworkCaptureOptions extends MitmdumpCommand {
  /** mitmdump's environment (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Parent of the run's private mitmproxy directory and the raw HARs (default `os.tmpdir()`). */
  tmpRoot?: string;
  /** Cancels the preflight and the warm-up. */
  signal?: AbortSignal;
  /** Removes the run's CA on SIGINT/SIGTERM (default: the process-wide one; null to opt out). */
  signalCleanup?: SignalCleanup | null;
  /** Extra NetworkCapture options (tests: spawner, clock, timeouts). */
  capture?: Omit<NetworkCaptureOptions, 'confdir' | 'command' | 'commandArgs' | 'env' | 'tmpRoot'>;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/**
 * `appolo run --capture-network`: one mitmproxy CA per run, one mitmdump per test attempt.
 *
 * `open` checks that mitmdump is installed and new enough, then starts and stops it once in a
 * private directory, so the run fails before its first test when mitmdump cannot run, and the CA
 * exists before tests on several shards start at once (they never race to create it). The directory
 * holds the CA's key: it is never copied into artifacts and is removed by `dispose` (and on
 * SIGINT/SIGTERM).
 *
 * Each attempt's hook (`hook(dir)`) starts its own mitmdump on a free 127.0.0.1 port and points the
 * device at it (`Driver.attachProxy`); its session's `finish` resets the device proxy, stops
 * mitmdump and writes `<dir>/network.har`, redacted with the test's scrub, then returns the
 * summary. Only Android devices route their traffic through the proxy: an iOS simulator shares
 * the host's network, so a test on one is an `infra` error rather than a run with an empty capture.
 */
export class RunNetworkCapture {
  private disposed = false;

  private constructor(
    private readonly confdir: string,
    private readonly opts: RunNetworkCaptureOptions,
    private readonly cleanup: CleanupStack,
    private readonly unregisterSignal: () => void,
  ) {}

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
    cleanup.add('confdir', () => { if (confdir) rmSync(confdir, { recursive: true, force: true }); });
    let run: RunNetworkCapture;
    try {
      confdir = mkdtempSync(path.join(opts.tmpRoot ?? tmpdir(), 'appolo-mitmproxy-run-'));
      chmodSync(confdir, 0o700);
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
    return new NetworkCapture({
      ...this.opts.capture,
      confdir: this.confdir,
      ...(this.opts.command !== undefined ? { command: this.opts.command } : {}),
      ...(this.opts.commandArgs ? { commandArgs: this.opts.commandArgs } : {}),
      ...(this.opts.env ? { env: this.opts.env } : {}),
      ...(this.opts.tmpRoot !== undefined ? { tmpRoot: this.opts.tmpRoot } : {}),
    });
  }

  private async warmUp(): Promise<void> {
    const capture = this.newCapture();
    try {
      await capture.start(this.opts.signal ? { signal: this.opts.signal } : {});
      const raw = await capture.stop();
      if (raw) rmSync(raw, { force: true });
    } finally {
      await capture.dispose();
    }
    if (!existsSync(this.caCertPath)) throw new Error(`mitmdump did not write its CA certificate to ${this.caCertPath}`);
  }

  /** The capture of one test attempt whose artifacts dir is `dir` (RunSuiteInput.networkCapture). */
  hook(dir: string): NetworkCaptureHook {
    return {
      start: async (driver, signal) => {
        if (this.disposed) throw new Error('network capture is closed');
        return startSession(this.newCapture(), driver, dir, this.caCertPath, signal);
      },
    };
  }

  /** Removes the run's mitmproxy directory (its CA key). Idempotent. */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      await this.cleanup.runAll();
    } finally {
      this.unregisterSignal();
    }
  }
}

async function startSession(capture: NetworkCapture, driver: Driver, dir: string, caCertPath: string, signal: AbortSignal): Promise<NetworkCaptureSession> {
  const platform = driver.device.platform;
  if (platform !== 'android' || typeof driver.attachProxy !== 'function' || typeof driver.detachProxy !== 'function') {
    await capture.dispose();
    throw new Error(platform === 'ios'
      ? 'network capture routes device traffic on Android only: an iOS simulator shares the host\'s network, so its requests would not reach the proxy'
      : `the driver for ${driver.device.id} cannot set a capture proxy`);
  }
  try {
    const { port } = await capture.start({ signal });
    // AndroidDriver rolls a failed attach back itself.
    await driver.attachProxy({ port, caCertPath }, signal);
  } catch (err) {
    await capture.dispose().catch(() => undefined);
    throw err;
  }
  let finished = false;
  return {
    finish: async (scrub): Promise<NetworkSummary> => {
      if (finished) throw new Error('network capture already finished');
      finished = true;
      const problems: string[] = [];
      let summary: NetworkSummary = { total: 0, failed: 0, slowest: [], byHost: {} };
      try {
        try {
          await driver.detachProxy!();
        } catch (err) {
          problems.push(`resetting the device proxy failed: ${messageOf(err)}`);
        }
        let raw: string | null = null;
        try {
          raw = await capture.stop();
        } catch (err) {
          problems.push(`stopping mitmdump failed: ${messageOf(err)}`);
        }
        const crash = capture.crash;
        if (crash) {
          const how = crash.signal ? `signal ${crash.signal}` : `code ${String(crash.exitCode)}`;
          problems.push(`mitmdump exited during the test (${how}); requests after that were not captured${crash.stderrTail ? `: ${crash.stderrTail.slice(-500)}` : ''}`);
        }
        if (raw) {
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
        await capture.dispose().catch((err: unknown) => { problems.push(`mitmdump cleanup failed: ${messageOf(err)}`); });
      }
      return problems.length ? { ...summary, problem: scrub(problems.join('; ')) } : summary;
    },
  };
}
