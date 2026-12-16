/**
 * Network capture for a host session (`acquire_device` `captureNetwork`, the `network` tool), on
 * Android: the run capture's mitmdump (@apollo-run/network RunNetworkCapture: a private CA, one
 * mitmdump per segment) with the device's proxy pointed at it. mitmdump writes its HAR only when it
 * stops, so `collect` ends the current segment (device proxy reset, mitmdump stopped, its HAR
 * redacted as a run's), keeps the requests, and starts the next one. The session's requests live
 * here, redacted; nothing of the raw capture stays on disk.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Driver } from '@apollo-run/devices';
import { NETWORK_HAR_FILE, RunNetworkCapture, type CaptureDriver, type CaptureSession, type Har, type RunNetworkCaptureOptions } from '@apollo-run/network';
import { maskTokens } from './host-logs.js';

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
}

export interface NetworkQuery {
  since: 'session' | 'last_act';
  /** Case-insensitive substring of the method and URL. */
  match?: string;
  failedOnly?: boolean;
  max: number;
}

const size = (n: unknown): number | null => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null);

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
    };
  });
}

/** Pick `query`'s requests: since `actMs` (last_act), matching, failed only; the last `max`. */
export function selectRequests(all: readonly HostRequest[], query: NetworkQuery, actMs: number): { requests: HostRequest[]; matched: number } {
  const needle = query.match?.toLowerCase();
  const kept = all.filter(
    (r) =>
      (query.since === 'session' || r.startedMs === 0 || r.startedMs >= actMs) &&
      (!query.failedOnly || r.status >= 400 || r.status <= 0) &&
      (!needle || `${r.method} ${r.url}`.toLowerCase().includes(needle)),
  );
  return { requests: kept.slice(-query.max), matched: kept.length };
}

export class HostNetworkCapture {
  readonly requests: HostRequest[] = [];
  /** When the last act began (epoch ms): `last_act` keeps requests that started at or after it. */
  actMs = 0;
  /** Problems of the segments so far (scrubbed), latest last; at most 10. */
  readonly problems: string[] = [];
  #segment: CaptureSession | undefined;
  #closed = false;
  /** mitmdump stopped on its own: no segment starts again. */
  #stopped = false;
  /** The port the device proxy was last pointed at. */
  #port: number | undefined;
  /** The driver as the capture sees it: attachProxy notes the port (`alive`). */
  readonly #proxyDriver: CaptureDriver;

  private constructor(
    private readonly run: RunNetworkCapture,
    private readonly dir: string,
    driver: Driver,
  ) {
    const attach = driver.attachProxy?.bind(driver);
    const detach = driver.detachProxy?.bind(driver);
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
    };
  }

  /**
   * Check mitmdump, make the session's CA and start the first segment (the device proxy points at
   * it). Refused for a device that is not Android. Rejects, with nothing left running, when any of
   * that fails.
   */
  static async open(driver: Driver, opts: RunNetworkCaptureOptions, signal: AbortSignal): Promise<HostNetworkCapture> {
    if (driver.device.platform !== 'android') {
      throw new Error('network capture works on Android devices only: an iOS simulator shares the host\'s network, so its requests would not reach the proxy');
    }
    const run = await RunNetworkCapture.open({ ...opts, signalCleanup: null, signal });
    let dir: string | undefined;
    try {
      dir = await mkdtemp(path.join(opts.tmpRoot ?? tmpdir(), 'apollo-host-net-'));
      const capture = new HostNetworkCapture(run, dir, driver);
      capture.#segment = await run.hook(dir).start(capture.#proxyDriver, signal);
      return capture;
    } catch (err) {
      await run.dispose().catch(() => undefined);
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
  }

  /** The device proxy points at a running segment. */
  get running(): boolean {
    return this.#segment !== undefined;
  }

  /**
   * End the current segment and keep its requests (its HAR redacted with `scrub`, then deleted),
   * then start the next one unless `last`. A failed restart leaves the capture stopped, with a
   * problem saying why.
   */
  async collect(scrub: (text: string) => string, signal: AbortSignal, last = false): Promise<void> {
    const segment = this.#segment;
    this.#segment = undefined;
    if (segment) {
      const summary = await segment.finish(scrub);
      if (summary.problem) this.#problem(summary.problem);
      if (summary.proxyReset === false) this.#problem('the device proxy may still point at the stopped capture; release_device resets the device');
      const har = path.join(this.dir, NETWORK_HAR_FILE);
      if (summary.har) {
        try {
          const parsed = JSON.parse(await readFile(har, 'utf8')) as Har;
          this.requests.push(...harRequests(parsed, scrub));
          if (this.requests.length > MAX_HOST_REQUESTS) this.requests.splice(0, this.requests.length - MAX_HOST_REQUESTS);
        } catch (err) {
          this.#problem(`the captured requests could not be read (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
        }
      }
      await rm(har, { force: true }).catch(() => undefined);
    }
    if (last || this.#closed || this.#stopped) return;
    try {
      this.#segment = await this.run.hook(this.dir).start(this.#proxyDriver, signal);
    } catch (err) {
      this.#problem(scrub(`capture stopped: restarting it failed: ${(err instanceof Error ? err.message : String(err)).split('\n')[0]}`));
    }
  }

  /**
   * When mitmdump stopped on its own (its port no longer accepts connections) while the device
   * proxy points at it, the device has no network: end the segment (the proxy is reset) and leave
   * the capture stopped, with a problem saying so. True when that happened.
   */
  async check(scrub: (text: string) => string, signal: AbortSignal): Promise<boolean> {
    if (!this.#segment || this.#port === undefined || (await portOpen(this.#port))) return false;
    this.#stopped = true;
    this.#problem('mitmdump stopped on its own: the capture is off and the device proxy was reset (release_device and acquire again to capture)');
    await this.collect(scrub, signal, true);
    return true;
  }

  /** Stop capturing (the device proxy reset) and delete everything on disk. Never rejects. */
  async close(scrub: (text: string) => string): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    const segment = this.#segment;
    this.#segment = undefined;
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
