/**
 * Network capture for a host session (`acquire_device` `captureNetwork`, the `get_network_requests` tool), on
 * Android: the run capture's mitmdump (@apollo-run/network RunNetworkCapture: a private CA) with
 * the device's proxy pointed at it, for the whole session. mitmdump loads the host addon
 * (addons/apollo_host.py), which appends one line per finished request to a private live flows
 * file; `poll` reads the lines added since the last call (LiveFlowReader, redacted as a run's HAR
 * is), so listing requests never restarts mitmdump nor touches the device proxy. The session's
 * requests live here, redacted; nothing of the raw capture stays on disk after `close`.
 *
 * mitmdump is spawned with a stdin pipe the server holds and the addon's `apollo_watch_stdin`: if
 * the server dies, even by SIGKILL, mitmdump exits instead of listening on.
 *
 * On iOS (the ios-network-capture opt-in) the traffic reaches mitmdump without a device proxy
 * (host-network-ios.ts: local capture on a simulator, the user's Wi-Fi proxy on a real iPhone). A
 * real iPhone's proxy listens on the LAN, so it requires proxy authentication (a per-session
 * password, in an htpasswd file in the capture's directory) and serves only the first address that
 * authenticates. With the network-faults opt-in the addon also reads the session's rules file,
 * which `set_network_faults` rewrites; the file goes with the capture's directory at release.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Driver } from '@apollo-run/devices';
import {
  FAULT_MARK_HEADER,
  hostAddonArgs,
  LiveFlowReader,
  NETWORK_HAR_FILE,
  REMOTE_ADB_CAPTURE_WARNING,
  RunNetworkCapture,
  writeFaultRules,
  writeProxyAuthFile,
  type CaptureDriver,
  type CaptureSession,
  type FaultRule,
  type Har,
  type HarNameValue,
  type RunNetworkCaptureOptions,
} from '@apollo-run/network';
import { maskTokens } from './host-logs.js';
import type { IosCapturePlan, NetworkSetup } from './host-network-ios.js';

/** Requests a session keeps; older ones are dropped. */
export const MAX_HOST_REQUESTS = 2000;
export const DEFAULT_NETWORK_REQUESTS = 100;
export const MAX_NETWORK_REQUESTS = 1000;
/** The longest URL returned. */
export const MAX_URL_CHARS = 2000;

export interface HostRequest {
  /** Epoch ms the request started (0 when the HAR has no time). */
  startedMs: number;
  method: string;
  url: string;
  /** 0: no response (refused, reset, TLS failure). */
  status: number;
  timeMs: number;
  requestBytes: number | null;
  responseBytes: number | null;
  mimeType: string | null;
  /** A set_network_faults rule changed it (delayed, dropped or answered in place of the server). */
  faulted: boolean;
}

export interface NetworkQuery {
  /** `last_read`: requests logged after the previous `get_network_requests` call of the session. */
  since: 'session' | 'last_act' | 'last_read';
  /** Case-insensitive substring of the method and URL. */
  match?: string;
  failedOnly?: boolean;
  max: number;
}

const marked = (headers: HarNameValue[] | undefined): boolean =>
  Array.isArray(headers) && headers.some((h) => typeof h?.name === 'string' && h.name.toLowerCase() === FAULT_MARK_HEADER);

const size = (n: unknown): number | null => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null);

/** Servers the HTTPS warning names. */
const MAX_NOTED_SERVERS = 10;

/** The live flows file in the capture's directory. */
export const FLOWS_FILE = 'flows.jsonl';
/** The proxy user a real iPhone's Wi-Fi proxy authenticates as. */
export const PROXY_USER = 'apollo';

/** The requests of a redacted HAR, each URL through `scrub` and maskTokens and cut. */
export function harRequests(har: Har, scrub: (text: string) => string): HostRequest[] {
  return (har.log.entries ?? []).map((e) => {
    const url = maskTokens(scrub(String(e.request?.url ?? '')));
    const started = e.startedDateTime ? Date.parse(e.startedDateTime) : NaN;
    return {
      startedMs: Number.isFinite(started) ? started : 0,
      method: String(e.request?.method ?? ''),
      url: url.length > MAX_URL_CHARS ? `${url.slice(0, MAX_URL_CHARS - 1)}…` : url,
      status: Number.isFinite(e.response?.status) ? e.response.status : 0,
      timeMs: typeof e.time === 'number' && Number.isFinite(e.time) ? Math.max(0, Math.round(e.time)) : 0,
      requestBytes: size(e.request?.bodySize),
      responseBytes: size(e.response?.content?.size ?? e.response?.bodySize),
      mimeType: typeof e.response?.content?.mimeType === 'string' ? e.response.content.mimeType : null,
      faulted: marked(e.request?.headers) || marked(e.response?.headers),
    };
  });
}

/**
 * Pick `query`'s requests: since `actMs` (last_act) or after the request numbered `readMark`
 * (last_read; `all[0]` is request number `firstNumber`), matching, failed only; the last `max`.
 */
export function selectRequests(
  all: readonly HostRequest[],
  query: NetworkQuery,
  actMs: number,
  marks: { firstNumber: number; readMark: number } = { firstNumber: 0, readMark: 0 },
): { requests: HostRequest[]; matched: number } {
  const needle = query.match?.toLowerCase();
  const sinceOk = (r: HostRequest, i: number): boolean =>
    query.since === 'session' ? true : query.since === 'last_read' ? marks.firstNumber + i >= marks.readMark : r.startedMs === 0 || r.startedMs >= actMs;
  const kept = all.filter(
    (r, i) =>
      sinceOk(r, i) &&
      (!query.failedOnly || r.status >= 400 || r.status <= 0) &&
      (!needle || `${r.method} ${r.url}`.toLowerCase().includes(needle)),
  );
  return { requests: kept.slice(-query.max), matched: kept.length };
}

/**
 * What a `get_network_requests` result left out, each with what to do about it in the tool's own parameters:
 * `left` matching requests before the `limit` tail, and `dropped` requests of the asked window that
 * the session no longer keeps (it keeps its last MAX_HOST_REQUESTS).
 */
export function networkCutNotes(cut: { left: number; limit: number; dropped: number }): string[] {
  const s = (n: number): string => (n === 1 ? '' : 's');
  const notes: string[] = [];
  if (cut.left > 0) {
    notes.push(
      `${cut.left} earlier matching request${s(cut.left)} not returned: ` +
        (cut.limit < MAX_NETWORK_REQUESTS
          ? `raise limit (this call: ${cut.limit}, at most ${MAX_NETWORK_REQUESTS}), or narrow with match or failedOnly`
          : `limit is at its maximum (${MAX_NETWORK_REQUESTS}); narrow with match or failedOnly, or read a shorter window (since: "last_act" or "last_read")`),
    );
  }
  if (cut.dropped > 0) {
    notes.push(
      `${cut.dropped} older request${s(cut.dropped)} of this window ${cut.dropped === 1 ? 'is' : 'are'} no longer kept ` +
        `(a session keeps its last ${MAX_HOST_REQUESTS}): call get_network_requests more often with since: "last_read"`,
    );
  }
  return notes;
}

export class HostNetworkCapture {
  readonly requests: HostRequest[] = [];
  /** When the last act began (epoch ms): `last_act` keeps requests that started at or after it. */
  actMs = 0;
  /** Requests read from the capture so far, including those dropped past MAX_HOST_REQUESTS. */
  logged = 0;
  /** `logged` at the agent's previous `get_network_requests` call: `last_read` keeps the requests after it. */
  readMark = 0;
  /** Problems of the capture so far (scrubbed), latest last; at most 10. */
  readonly problems: string[] = [];
  #segment: CaptureSession | undefined;
  /** What the last stopped segment passed through undecrypted. */
  #passed: Record<string, number> = {};
  #closed = false;
  /** The port the device proxy was last pointed at. */
  #port: number | undefined;
  /** The driver as the capture sees it: attachProxy notes the port (`alive`). */
  readonly #proxyDriver: CaptureDriver;
  /** The fault rules file the addon reads (network-faults opt-in), else undefined. */
  readonly #faultsFile: string | undefined;
  #faults: FaultRule[] = [];
  /** iOS: how the traffic reaches mitmdump, and its fixed port. */
  readonly #ios: IosCapturePlan | undefined;
  /** The device is reached through an adb server on another computer. */
  readonly #remoteAdbServer: boolean;
  readonly #flows: LiveFlowReader;

  private constructor(
    private readonly run: RunNetworkCapture,
    private readonly dir: string,
    driver: Driver,
    faultsFile: string | undefined,
    ios: IosCapturePlan | undefined,
  ) {
    this.#faultsFile = faultsFile;
    this.#ios = ios;
    this.#remoteAdbServer = driver.remoteAdbServer ?? false;
    this.#flows = new LiveFlowReader(path.join(dir, FLOWS_FILE));
    if (ios) this.#port = ios.port;
    const attach = driver.attachProxy?.bind(driver);
    const detach = driver.detachProxy?.bind(driver);
    const reversedPorts = driver.reversedPorts?.bind(driver);
    const forwardToDevice = driver.forwardToDevice?.bind(driver);
    this.#proxyDriver = {
      device: driver.device,
      ...(attach
        ? {
            attachProxy: async (o: { port: number; caCertPath?: string }, signal?: AbortSignal) => {
              await attach(o, signal);
              this.#port = o.port;
            },
          }
        : {}),
      ...(detach ? { detachProxy: detach } : {}),
      ...(reversedPorts ? { reversedPorts } : {}),
      ...(forwardToDevice ? { forwardToDevice } : {}),
    };
  }

  /**
   * Check mitmdump, make the session's CA and start the capture (on Android the device proxy
   * points at it; on iOS `ios` says how the traffic gets there). `faults` makes the addon read the
   * session's fault rules. Refused for an iOS device without a plan. Rejects, with nothing left
   * running, when any of that fails.
   */
  static async open(
    driver: Driver,
    opts: RunNetworkCaptureOptions,
    signal: AbortSignal,
    extra: { faults?: boolean; ios?: IosCapturePlan } = {},
  ): Promise<HostNetworkCapture> {
    const ios = extra.ios;
    if (driver.device.platform !== 'android' && !ios) {
      throw new Error('network capture works on Android devices, and on iOS with the ios-network-capture opt-in');
    }
    const dir = await mkdtemp(path.join(opts.tmpRoot ?? tmpdir(), 'apollo-host-net-'));
    const faultsFile = extra.faults ? path.join(dir, 'faults.json') : undefined;
    let run: RunNetworkCapture | undefined;
    try {
      let htpasswdFile: string | undefined;
      if (ios?.proxyAuth) {
        htpasswdFile = path.join(dir, 'htpasswd');
        writeProxyAuthFile(htpasswdFile, ios.proxyAuth.user, ios.proxyAuth.password);
      }
      const addon = hostAddonArgs({
        flowsFile: path.join(dir, FLOWS_FILE),
        ...(faultsFile ? { faultsFile } : {}),
        watchStdin: true,
        ...(htpasswdFile ? { htpasswdFile, ownAddresses: ios?.ownAddresses ?? [] } : {}),
      });
      run = await RunNetworkCapture.open({
        ...opts,
        ...(ios ? { confdir: ios.confdir } : {}),
        capture: {
          ...opts.capture,
          ...(ios ? { listenHost: ios.listenHost } : {}),
          stdinPipe: true,
          extraArgs: [...(opts.capture?.extraArgs ?? []), ...addon, ...(ios?.extraArgs ?? [])],
        },
        signalCleanup: null,
        signal,
      });
      if (ios) await ios.prepare(run.caCertPath, signal);
      const capture = new HostNetworkCapture(run, dir, driver, faultsFile, ios);
      capture.#segment = await run.hook(dir, ios ? { routing: 'external', port: ios.port } : {}).start(capture.#proxyDriver, signal);
      return capture;
    } catch (err) {
      await run?.dispose().catch(() => undefined);
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      if (ios && !signal.aborted) throw new Error(`${(err instanceof Error ? err.message : String(err)).split('\n')[0]} (${ios.failureHint})`, { cause: err });
      throw err;
    }
  }

  /** iOS: how the device's traffic reaches the capture (the acquire result's networkSetup), else null. */
  get setup(): NetworkSetup | null {
    return this.#ios?.setup ?? null;
  }

  /** The address and port mitmdump listens on. */
  get listening(): { host: '127.0.0.1' | '0.0.0.0'; port: number | undefined } {
    return { host: this.#ios?.listenHost ?? '127.0.0.1', port: this.#port };
  }

  /** The fault addon is loaded (the network-faults opt-in was given at acquire). */
  get faultsLoaded(): boolean {
    return this.#faultsFile !== undefined;
  }

  /** The active fault rules. */
  get faults(): readonly FaultRule[] {
    return this.#faults;
  }

  /** Replace the active fault rules (an empty list clears them). Throws a RangeError on an invalid rule. */
  setFaults(rules: readonly FaultRule[]): readonly FaultRule[] {
    if (!this.#faultsFile) throw new Error('the fault addon is not loaded');
    if (this.#closed) throw new Error('the capture is closed');
    this.#faults = writeFaultRules(this.#faultsFile, rules);
    return this.#faults;
  }

  /** mitmdump runs (and on Android the device proxy points at it). */
  get running(): boolean {
    return this.#segment !== undefined;
  }

  /**
   * The session's requests so far, without stopping anything: the requests that finished since
   * the last call are read from the live flows file, redacted as a run's HAR (redactHar with
   * `scrub`), then kept (the last MAX_HOST_REQUESTS). Cheap enough to call every poll of a wait.
   */
  poll(scrub: (text: string) => string): readonly HostRequest[] {
    if (this.#closed) return this.requests;
    try {
      const skipped = this.#flows.skipped;
      const read = harRequests(this.#flows.read({ scrub }, MAX_HOST_REQUESTS), scrub);
      this.logged += read.length;
      this.requests.push(...read);
      if (this.requests.length > MAX_HOST_REQUESTS) this.requests.splice(0, this.requests.length - MAX_HOST_REQUESTS);
      if (this.#flows.skipped > skipped) this.#problem(`${this.#flows.skipped - skipped} captured request record(s) could not be read`);
    } catch (err) {
      this.#problem(`the captured requests could not be read (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
    }
    return this.requests;
  }

  /** The servers (`host:port`) whose TLS connections passed through undecrypted. */
  httpsServers(): string[] {
    return Object.keys(this.#segment ? this.#segment.httpsNotCaptured((t) => t) : this.#passed);
  }

  /** What the capture cannot reach as the app meant it, for as long as it lasts: nothing as a rule. */
  routeNotes(): string[] {
    return this.#remoteAdbServer ? [REMOTE_ADB_CAPTURE_WARNING] : [];
  }

  /**
   * A warning naming the servers whose TLS connections passed through undecrypted, so none of
   * their requests is listed (Android: its apps do not trust the capture's certificate); none
   * when every connection was read.
   */
  httpsNotes(scrub: (text: string) => string): string[] {
    const servers = Object.entries(this.#segment ? this.#segment.httpsNotCaptured(scrub) : this.#passed);
    if (!servers.length) return [];
    const named = servers.slice(0, MAX_NOTED_SERVERS).map(([server, n]) => `${server} (${n} connection${n === 1 ? '' : 's'})`);
    if (servers.length > MAX_NOTED_SERVERS) named.push(`${servers.length - MAX_NOTED_SERVERS} more`);
    return [`HTTPS is not captured: the app does not trust the capture's certificate, so these connections passed through untouched and their requests are not listed: ${named.join(', ')}`];
  }

  /**
   * A warning while the session has recorded no request at all: a request is recorded once it is
   * answered or fails, and a capture through a proxy does not see an app that ignores the system
   * proxy. Not for an iOS simulator, captured by process.
   */
  silentNotes(): string[] {
    if (!this.#segment || this.#ios?.setup.mode === 'simulator' || this.logged > 0) return [];
    return ['no finished request has been recorded in this session: if the app sent some, none may have finished yet, or it may ignore the system proxy (Dart/Flutter HttpClient does), so an empty list does not mean no requests'];
  }

  /** Stop mitmdump (the device proxy reset), keeping what it captured. */
  async #stop(scrub: (text: string) => string): Promise<void> {
    this.poll(scrub);
    const segment = this.#segment;
    this.#segment = undefined;
    if (!segment) return;
    const summary = await segment.finish(scrub);
    this.#passed = summary.httpsNotCaptured ?? {};
    if (summary.problem) this.#problem(summary.problem);
    // Its HAR (written into the private directory) is not used: the flows file has the requests.
    await rm(path.join(this.dir, NETWORK_HAR_FILE), { force: true }).catch(() => undefined);
    if (summary.proxyReset === false) this.#problem('the device proxy may still point at the stopped capture; release_device resets the device');
  }

  /**
   * What a stop of mitmdump means for the device: on Android the device proxy is reset; on an iOS
   * simulator nothing was set on it; a real iPhone's Wi-Fi proxy still points at this Mac until the
   * user undoes the setup (its undo steps).
   */
  get stoppedNote(): string {
    const setup = this.#ios?.setup;
    if (!setup) return 'the capture is off and the device proxy was reset';
    if (setup.mode === 'simulator') return 'the capture is off (local capture set nothing on the simulator)';
    return `the capture is off, and the iPhone's Wi-Fi proxy still points at this Mac, so the iPhone has no network until you undo the setup: ${setup.undo.join('; ')}`;
  }

  /**
   * When mitmdump stopped on its own (its port no longer accepts connections) while the device
   * proxy points at it, the device has no network: end the segment (an Android device proxy is
   * reset) and leave the capture stopped, with a problem saying so (stoppedNote). True when that happened.
   */
  async check(scrub: (text: string) => string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    if (!this.#segment || this.#port === undefined || (await portOpen(this.#port))) return false;
    this.#problem(`mitmdump stopped on its own: ${this.stoppedNote} (release_device and acquire again to capture)`);
    await this.#stop(scrub);
    return true;
  }

  /** Stop capturing (the device proxy reset) and delete everything on disk. Never rejects. */
  async close(scrub: (text: string) => string): Promise<void> {
    if (this.#closed) return;
    const segment = this.#segment;
    this.#segment = undefined;
    this.#closed = true;
    this.#faults = [];
    if (segment) await segment.finish(scrub).catch(() => segment.abort().catch(() => undefined));
    await this.run.dispose().catch(() => undefined);
    await rm(this.dir, { recursive: true, force: true }).catch(() => undefined);
  }

  #problem(text: string): void {
    this.problems.push(text);
    if (this.problems.length > 10) this.problems.shift();
  }
}

/** A TCP connection to 127.0.0.1:`port` succeeds within 1 s. */
function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (ok: boolean): void => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}
