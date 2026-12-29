import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CleanupStack, sharedSignalCleanup, type DeviceInfo, type SignalCleanup } from '@apollo-run/devices';
import { NetworkCapture, preflightMitmdump, type MitmdumpCommand, type NetworkCaptureOptions } from './capture.js';
import { writeRedactedHar, type RawHar } from './redact.js';
import { summarizeHar, type SlowRequest } from './summary.js';

/** The redacted HAR's name in a test's artifacts dir. */
export const NETWORK_HAR_FILE = 'network.har';

/** How long `finish` waits for the device proxy reset before it stops mitmdump anyway. */
export const DETACH_TIMEOUT_MS = 15_000;

/** The address an Android emulator uses for the computer it runs on (its loopback interface). */
export const EMULATOR_HOST_ALIAS = '10.0.2.2';

/** The device side of a capture (the runner's `Driver`, structurally). */
export interface CaptureDriver {
  readonly device: Pick<DeviceInfo, 'id' | 'platform'> & Partial<Pick<DeviceInfo, 'kind'>>;
  attachProxy?(opts: { port: number; caCertPath?: string }, signal?: AbortSignal): Promise<void>;
  detachProxy?(): Promise<void>;
  reversedPorts?(signal?: AbortSignal): Promise<ReadonlyMap<number, number>>;
  forwardToDevice?(devicePort: number): Promise<number>;
  /** adb's server is on another computer (`Driver.remoteAdbServer`). */
  readonly remoteAdbServer?: boolean;
}

/** What a capture through an adb server on another computer says: the device's own loopback is out of its reach. */
export const REMOTE_ADB_CAPTURE_WARNING =
  'adb\'s server is on another computer, or ADB_SERVER_SOCKET names a socket that is not loopback TCP: during network capture the app\'s requests to its own localhost, the ports adb reverse forwards included, go to the computer running apollo-run, where another server may answer';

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
  /** TLS connections forwarded without decryption, so not in the HAR, per `host:port` (scrubbed). */
  httpsNotCaptured?: Record<string, number>;
  /** Roles of a multi-device test whose device could not be captured. */
  devicesNotCaptured?: string[];
}

/** One started capture (the runner's `NetworkCaptureSession`, structurally). */
export interface CaptureSession {
  finish(scrub: (text: string) => string): Promise<CaptureSummary>;
  abort(): Promise<void>;
  /** While it runs: the TLS connections passed through undecrypted so far, as the summary's `httpsNotCaptured`. */
  httpsNotCaptured(scrub: (text: string) => string): Record<string, number>;
}

/** One role's device of a multi-device test. */
export interface CaptureTarget { role: string; driver: CaptureDriver }

/** The capture of one test attempt (the runner's `NetworkCaptureHook`, structurally). */
export interface CaptureHook {
  /** `devices`: every role's driver of a multi-device test, `driver` being the first role's. */
  start(driver: CaptureDriver, signal: AbortSignal, devices?: readonly CaptureTarget[]): Promise<CaptureSession>;
}

export interface RunNetworkCaptureOptions extends MitmdumpCommand {
  /** mitmdump's environment (default `process.env`). */
  env?: NodeJS.ProcessEnv;
  /** Parent of the run's private mitmproxy directory and the raw HARs (default `os.tmpdir()`). */
  tmpRoot?: string;
  /** Cancels the preflight and the warm-up. */
  signal?: AbortSignal;
  /** Told once, when a capture first routes a device with `remoteAdbServer` (REMOTE_ADB_CAPTURE_WARNING). */
  warn?(message: string): void;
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
   * never deleted. TLS is decrypted with that CA. Without it, the run makes a private directory
   * and deletes it at the end; no device trusts that CA, so TLS passes through undecrypted
   * (`CaptureSummary.httpsNotCaptured`) and the app's HTTPS keeps working.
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
 * mitmdump per device of a test attempt.
 *
 * `open` checks that mitmdump is installed and new enough, then starts and stops it once in a
 * private 0700 directory, so the run fails before its first test when mitmdump cannot run, and the
 * CA exists before tests on several shards start at once (they never race to create it). The
 * directory holds the CA's key: it is never copied into artifacts and is removed by `dispose`, on
 * SIGINT/SIGTERM, and in any case when the process exits.
 *
 * Each attempt's hook (`hook(dir)`) starts its own mitmdump on a free 127.0.0.1 port for each
 * device and points the device at it (`attachProxy`); its session's `finish` resets the device
 * proxies (each bounded by DETACH_TIMEOUT_MS), stops the mitmdumps and writes `<dir>/network.har`,
 * redacted with the test's scrub, then returns the summary. `abort` (a finish the runner gave up on) kills mitmdump and
 * makes a late `finish` write nothing. Only Android devices route their traffic through the
 * proxy: an iOS simulator shares the host's network, so `start` refuses it rather than produce an
 * empty capture. Problem messages never quote mitmdump's stderr, which can print request URLs.
 */
export class RunNetworkCapture {
  private disposed = false;
  private warnedRemoteAdb = false;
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

  /**
   * A mitmdump for `device` (none: the warm-up's), which reaches the device's loopback through its
   * `reversedPorts` and `forwardToDevice`.
   */
  private newCapture(device?: CaptureDriver['device'], reversedPorts?: ReadonlyMap<number, number>, forwardToDevice?: NetworkCaptureOptions['forwardToDevice']): NetworkCapture {
    const capture = new NetworkCapture({
      ...this.opts.capture,
      // The proxy is on this computer, where 10.0.2.2 is not it: without this, a dev server the app
      // reaches there stops answering. On a physical device the address is some other machine.
      ...(device?.platform === 'android' && device.kind === 'emulator' ? { hostAlias: EMULATOR_HOST_ALIAS } : {}),
      ...(reversedPorts ? { reversedPorts } : {}),
      ...(forwardToDevice ? { forwardToDevice } : {}),
      ...(this.opts.signalCleanup !== undefined ? { signalCleanup: this.opts.signalCleanup } : {}),
      confdir: this.confdir,
      ...(this.opts.command !== undefined ? { command: this.opts.command } : {}),
      ...(this.opts.commandArgs ? { commandArgs: this.opts.commandArgs } : {}),
      ...(this.opts.env ? { env: this.opts.env } : {}),
      ...(this.opts.tmpRoot !== undefined ? { tmpRoot: this.opts.tmpRoot } : {}),
      // A CA made for this run is trusted by no device: decrypting would only break the app's HTTPS.
      ...(this.opts.confdir === undefined ? { passthroughTls: true } : {}),
    });
    this.live.add(capture);
    return capture;
  }

  private warnRemoteAdb(): void {
    if (this.warnedRemoteAdb) return;
    this.warnedRemoteAdb = true;
    this.opts.warn?.(REMOTE_ADB_CAPTURE_WARNING);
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
      start: async (driver, signal, devices) => {
        if (this.disposed) throw new Error('network capture is closed');
        return startSession((d, reversed, forward) => this.newCapture(d, reversed, forward), (c) => this.release(c), devices?.length ? devices : [{ driver }], dir, this.caCertPath, signal, () => this.warnRemoteAdb(), opts);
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

/** Tries for a port the device has free: it is picked on this computer, which cannot see the device's. */
const MAX_ATTACH_ATTEMPTS = 3;
const PORT_TAKEN = /address already in use/i;

/** One device of a session: its mitmdump, and whether its proxy points at it. */
interface Tap {
  /** The multi-device test's role; absent for a one-device test. */
  role?: string;
  driver: CaptureDriver;
  capture: NetworkCapture;
  attached: boolean;
}

/** Resets the device's proxy, waiting at most DETACH_TIMEOUT_MS; a problem when it may not be reset. */
async function detachProxy(driver: CaptureDriver): Promise<string | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const detached = await Promise.race([
      driver.detachProxy!().then(() => true),
      new Promise<false>((r) => { timer = setTimeout(() => r(false), DETACH_TIMEOUT_MS); }),
    ]);
    return detached ? undefined : `resetting the device proxy did not finish within ${DETACH_TIMEOUT_MS / 1000} s`;
  } catch (err) {
    return `resetting the device proxy failed: ${messageOf(err)}`;
  } finally {
    clearTimeout(timer);
  }
}

/** Resets one device's proxy, then stops its mitmdump. */
async function stopTap(tap: Tap, external: boolean, signal: AbortSignal): Promise<{ raw: string | null; problems: string[]; proxyReset: boolean }> {
  const problems: string[] = [];
  const unreset = external ? undefined : await detachProxy(tap.driver);
  if (unreset) problems.push(unreset);
  let raw: string | null = null;
  try {
    raw = await tap.capture.stop();
  } catch (err) {
    problems.push(`stopping mitmdump failed: ${firstLine(err)}`);
  }
  const crash = tap.capture.crash;
  // A cancelled run: Ctrl-C in a terminal sends SIGINT to mitmdump too; its clean shutdown is not a crash.
  if (crash && !(signal.aborted && (crash.signal === 'SIGINT' || crash.exitCode === 0))) {
    // Not its stderr: a traceback can print a request with its URL, unmasked.
    const how = crash.signal ? `signal ${crash.signal}` : `code ${String(crash.exitCode)}`;
    problems.push(`mitmdump exited during the test (${how}); requests after that were not captured`);
  } else if (!raw && !crash) {
    problems.push('mitmdump wrote no HAR');
  }
  return { raw, problems: tap.role === undefined ? problems : problems.map((p) => `${tap.role}: ${p}`), proxyReset: !unreset };
}

/** The taps' TLS connections passed through, per server (scrubbed), the most connected first. */
function passedThrough(taps: readonly Tap[], scrub: (text: string) => string): Record<string, number> {
  const counts = new Map<string, number>();
  for (const tap of taps) {
    for (const [server, n] of Object.entries(tap.capture.passedThrough)) {
      const key = scrub(server);
      counts.set(key, (counts.get(key) ?? 0) + n);
    }
  }
  return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]));
}

async function startSession(
  newCapture: (device: CaptureDriver['device'], reversedPorts?: ReadonlyMap<number, number>, forwardToDevice?: NetworkCaptureOptions['forwardToDevice']) => NetworkCapture,
  release: (c: NetworkCapture) => Promise<void>,
  devices: readonly { role?: string; driver: CaptureDriver }[],
  dir: string,
  caCertPath: string,
  signal: AbortSignal,
  warnRemoteAdb: () => void,
  route: { routing?: 'device-proxy' | 'external'; port?: number } = {},
): Promise<CaptureSession> {
  const external = route.routing === 'external';
  const routable = (d: CaptureDriver): boolean => external || (d.device.platform === 'android' && d.attachProxy !== undefined && d.detachProxy !== undefined);
  const first = devices[0]!.driver;
  if (!devices.some((d) => routable(d.driver))) {
    const why = first.device.kind === 'simulator' ? 'an iOS simulator shares the host\'s network, so its requests would not reach the proxy'
      : 'the requests of this iOS device would not reach the proxy';
    throw new Error(first.device.platform === 'ios'
      ? `network capture routes device traffic on Android only: ${why}`
      : `the driver for ${first.device.id} cannot set a capture proxy`);
  }
  // A role whose device cannot be routed is named in the summary, not silently left out.
  const notCaptured = devices.filter((d) => !routable(d.driver)).map((d) => d.role!);
  const taps: Tap[] = [];
  const releaseAll = (): Promise<unknown> => Promise.all(taps.map((t) => release(t.capture).catch(() => undefined)));
  try {
    for (const { role, driver } of devices) {
      if (!routable(driver) || taps.some((t) => t.driver.device.id === driver.device.id)) continue;
      // Read before the proxy is set: what `adb reverse` forwards when the capture starts.
      const reversed = external ? undefined : await driver.reversedPorts?.(signal);
      const forward = external ? undefined : driver.forwardToDevice?.bind(driver);
      const tap: Tap = { ...(role !== undefined ? { role } : {}), driver, capture: newCapture(driver.device, reversed, forward), attached: false };
      taps.push(tap);
      for (let attempt = 1; ; attempt++) {
        const { port } = await tap.capture.start({ signal, ...(route.port !== undefined ? { port: route.port } : {}) });
        if (external) break;
        try {
          // AndroidDriver rolls a failed attach back itself.
          await driver.attachProxy!({ port, caCertPath }, signal);
          break;
        } catch (err) {
          if (route.port !== undefined || attempt >= MAX_ATTACH_ATTEMPTS || signal.aborted || !PORT_TAKEN.test(String(err))) throw err;
          // mitmdump moves too: the device reaches it on the port it listens on.
          await release(tap.capture);
          tap.capture = newCapture(driver.device, reversed, forward);
        }
      }
      tap.attached = true;
    }
  } catch (err) {
    // The devices already pointed at a proxy are reset before their mitmdumps stop.
    if (!external) await Promise.all(taps.filter((t) => t.attached).map((t) => detachProxy(t.driver)));
    await releaseAll();
    if (signal.aborted) throw err;
    throw new Error(firstLine(err), { cause: err });
  }
  if (!external && taps.some((t) => t.driver.remoteAdbServer)) warnRemoteAdb();
  let finished = false;
  let aborted = false;
  return {
    httpsNotCaptured: (scrub) => passedThrough(taps, scrub),
    abort: async () => {
      aborted = true;
      await releaseAll();
      // A finish already past its write: the runner reported no HAR, so none stays.
      rmSync(path.join(dir, NETWORK_HAR_FILE), { force: true });
    },
    finish: async (scrub): Promise<CaptureSummary> => {
      if (finished) throw new Error('network capture already finished');
      finished = true;
      const problems: string[] = [];
      let proxyReset = true;
      let passed: Record<string, number> = {};
      let summary: CaptureSummary = { total: 0, failed: 0, slowest: [], byHost: {} };
      try {
        const stopped = await Promise.all(taps.map((t) => stopTap(t, external, signal)));
        const raws: RawHar[] = [];
        stopped.forEach((s, i) => {
          problems.push(...s.problems);
          if (!s.proxyReset) proxyReset = false;
          const role = taps[i]!.role;
          if (s.raw) raws.push({ path: s.raw, ...(role !== undefined ? { device: role } : {}) });
        });
        passed = passedThrough(taps, scrub);
        if (aborted) {
          // The runner gave up on this finish: no artifact appears after the result said there is none.
          for (const r of raws) rmSync(r.path, { force: true });
        } else if (raws.length) {
          try {
            mkdirSync(dir, { recursive: true });
            const har = writeRedactedHar(raws, path.join(dir, NETWORK_HAR_FILE), {
              scrub,
              onUnreadable: (r) => problems.push(`${r.device}: its HAR could not be read, so its requests are not in ${NETWORK_HAR_FILE}`),
            });
            summary = { har: NETWORK_HAR_FILE, ...summarizeHar(har) };
          } catch (err) {
            // Never the parser's message: it can quote the raw (unredacted) HAR.
            const code = (err as NodeJS.ErrnoException).code;
            problems.push(`the HAR could not be redacted and written (${code ?? (err instanceof Error ? err.name : 'error')})`);
          }
        }
      } finally {
        await Promise.all(taps.map((t) => release(t.capture).catch((err: unknown) => { problems.push(`mitmdump cleanup failed: ${firstLine(err)}`); })));
      }
      return {
        ...summary,
        ...(Object.keys(passed).length ? { httpsNotCaptured: passed } : {}),
        ...(notCaptured.length ? { devicesNotCaptured: notCaptured } : {}),
        ...(problems.length ? { problem: scrub(problems.join('; ')) } : {}),
        ...(proxyReset ? {} : { proxyReset: false as const }),
      };
    },
  };
}
