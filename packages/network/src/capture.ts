import { appendFileSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CleanupStack,
  defaultRunner,
  defaultSpawner,
  sharedSignalCleanup,
  systemClock,
  type ChildHandle,
  type Clock,
  type Runner,
  type SignalCleanup,
  type Spawner,
} from '@apollo-run/devices';

/** mitmproxy 10.1 added the `savehar` addon and its `hardump` option. */
export const MIN_MITMDUMP_VERSION = { major: 10, minor: 1 } as const;

export const MITMDUMP_INSTALL_HINT =
  'Install mitmproxy 10.1 or newer: `pipx install mitmproxy` (or `brew install mitmproxy` on macOS), then make sure `mitmdump` is on PATH.';

/** The addon every capture loads: says when mitmdump listens, and passes TLS through when asked. */
export const CAPTURE_ADDON = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'addons', 'apollo_capture.py');

/** `mitmdump` is missing, too old or broken. The message carries the install hint. */
export class MitmdumpUnavailableError extends Error {
  constructor(reason: string, options?: { cause?: unknown }) {
    super(`network capture needs mitmdump: ${reason}. ${MITMDUMP_INSTALL_HINT}`, options);
    this.name = 'MitmdumpUnavailableError';
  }
}

/** mitmdump started but did not become ready (it exited, or the readiness budget ran out). `stderr`: what it printed, stdout included. */
export class MitmdumpStartError extends Error {
  constructor(message: string, readonly stderr: string) {
    super(stderr ? `${message}\n${stderr}` : message);
    this.name = 'MitmdumpStartError';
  }
}

export interface MitmdumpCommand {
  /** Program to run (default `mitmdump`). Tests point it at `process.execPath`. */
  command?: string;
  /** Arguments put before mitmdump's own, e.g. the path of a fake mitmdump script. */
  commandArgs?: readonly string[];
}

export interface PreflightOptions extends MitmdumpCommand {
  run?: Runner;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface MitmdumpVersion { major: number; minor: number; patch: number; raw: string }

/** Parses `mitmdump --version` output (`Mitmproxy: 10.1.5` on its first line). */
export function parseMitmdumpVersion(output: string): MitmdumpVersion | null {
  const m = /mitmproxy:?\s+v?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(output) ?? /\b(\d+)\.(\d+)(?:\.(\d+))?\b/.exec(output);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] ?? 0), raw: m[0] };
}

function atLeast(v: MitmdumpVersion, min: { major: number; minor: number }): boolean {
  return v.major > min.major || (v.major === min.major && v.minor >= min.minor);
}

/**
 * Checks once per run that `mitmdump` is installed and new enough for
 * `--set hardump=`. Throws `MitmdumpUnavailableError` (with the install hint)
 * otherwise, so the run fails before its first test.
 */
export async function preflightMitmdump(opts: PreflightOptions = {}): Promise<MitmdumpVersion> {
  const run = opts.run ?? defaultRunner;
  const command = opts.command ?? 'mitmdump';
  let result;
  try {
    result = await run(command, [...(opts.commandArgs ?? []), '--version'], { signal: opts.signal, timeoutMs: opts.timeoutMs ?? 30_000, maxOutputBytes: 64 * 1024 });
  } catch (e) {
    if (isAbort(e)) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    throw new MitmdumpUnavailableError(code === 'ENOENT' ? `\`${command}\` was not found` : `\`${command} --version\` failed (${errorText(e)})`, { cause: e });
  }
  if (result.timedOut) throw new MitmdumpUnavailableError(`\`${command} --version\` timed out`);
  if (result.code !== 0) throw new MitmdumpUnavailableError(`\`${command} --version\` exited ${result.code}: ${result.stderr.trim().slice(0, 500)}`);
  const version = parseMitmdumpVersion(`${result.stdout}\n${result.stderr}`);
  if (!version) throw new MitmdumpUnavailableError(`could not read a version from \`${command} --version\``);
  if (!atLeast(version, MIN_MITMDUMP_VERSION)) {
    throw new MitmdumpUnavailableError(`found ${version.major}.${version.minor}.${version.patch}, need ${MIN_MITMDUMP_VERSION.major}.${MIN_MITMDUMP_VERSION.minor} or newer for HAR export`);
  }
  return version;
}

export interface NetworkCaptureOptions extends MitmdumpCommand {
  spawn?: Spawner;
  clock?: Clock;
  env?: NodeJS.ProcessEnv;
  /**
   * mitmproxy configuration directory (holds the CA). Pass the run's shared
   * one so every test uses the same CA; it is never deleted by `dispose()`.
   * Without it, a private directory is created on first `start()` and
   * removed by `dispose()`.
   */
  confdir?: string;
  /** Parent of the private temp directories (default `os.tmpdir()`). */
  tmpRoot?: string;
  /** Picks a free loopback port when `start()` gets none. */
  allocatePort?: () => Promise<number>;
  /** Returns true once something accepts TCP connections on 127.0.0.1:`port`. */
  probe?: (port: number) => Promise<boolean>;
  /** Readiness budget on `clock` (default 15 s). */
  readyTimeoutMs?: number;
  /** Delay between readiness probes on `clock` (default 50 ms). */
  pollMs?: number;
  /**
   * After the port accepts a connection, wait this long on `clock` and check
   * mitmdump is still alive, so a process that lost the port to another
   * listener and exited is not taken as ready (default 100 ms).
   */
  readyGraceMs?: number;
  /** Start attempts on freshly allocated ports when mitmdump fails to bind (default 3; a caller-given port is tried once). */
  maxStartAttempts?: number;
  /** How long `stop()` waits after SIGINT before SIGKILL (default 10 s). */
  stopTimeoutMs?: number;
  /** Runs `dispose()` on SIGINT/SIGTERM (default: the process-wide one; null to opt out). */
  signalCleanup?: SignalCleanup | null;
  /**
   * The address mitmdump listens on (default 127.0.0.1). `0.0.0.0` makes it reachable from the
   * local network (a real iPhone's Wi-Fi proxy); readiness is still probed on 127.0.0.1.
   */
  listenHost?: '127.0.0.1' | '0.0.0.0';
  /** Arguments put after mitmdump's own (start only, not the preflight): addons (`-s`), `--mode`, options. */
  extraArgs?: readonly string[];
  /**
   * Do not decrypt TLS: forward each TLS connection unchanged and count it in `passedThrough`.
   * For a device that does not trust the confdir's CA, whose HTTPS would otherwise fail.
   */
  passthroughTls?: boolean;
  /**
   * The address the device uses for this computer (an Android emulator's `EMULATOR_HOST_ALIAS`):
   * mitmdump connects to 127.0.0.1 for it, and records the address the app used.
   */
  hostAlias?: string;
  /**
   * Device ports that lead to this computer (`adb reverse`), device port to computer port: a request
   * for the device's loopback at one is made to that port, and recorded as asked.
   */
  reversedPorts?: ReadonlyMap<number, number>;
  /**
   * Reaches a server on the device: returns a port of this computer that leads to `devicePort` there
   * (`adb forward`). With it, a request for the device's loopback at a port not in `reversedPorts`
   * goes to the device, or fails; without it, to the same port of this computer.
   */
  forwardToDevice?: (devicePort: number) => Promise<number>;
  /**
   * Spawn mitmdump with a stdin pipe this process holds open (SpawnOptions.stdin), for the host
   * addon's `apollo_watch_stdin`: mitmdump then exits when this process dies, even by SIGKILL.
   */
  stdinPipe?: boolean;
}

export interface StartOptions {
  /** Listen port on 127.0.0.1; allocated when absent. */
  port?: number;
  signal?: AbortSignal;
}

/** mitmdump exited on its own before `stop()`: the capture is incomplete. */
export interface CaptureCrash {
  exitCode: number | null | undefined;
  signal: NodeJS.Signals | null;
  /** The last few KB of mitmdump's stderr. */
  stderrTail: string;
}

export interface StartedCapture {
  port: number;
  /** Where mitmdump will write the raw (unredacted) HAR on exit. Private. */
  rawHarPath: string;
}

/** Free 127.0.0.1 port, from the kernel. */
export function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('could not allocate a loopback port'))));
    });
  });
}

/** One TCP connect attempt to 127.0.0.1:`port`. */
export function probeLoopbackPort(port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (ok: boolean): void => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const MAX_STDERR = 8 * 1024;

/** The line CAPTURE_ADDON writes once mitmdump's own proxy server listens on `port`. */
export function announced(output: string, port: number): boolean {
  return new RegExp(`apollo-run: proxy listening on port ${port}\\b`).test(output);
}
const CRASH_STDERR_TAIL = 2 * 1024;
/** The line CAPTURE_ADDON writes to ask for a device port (`apollo_forwards`). */
const FORWARD_REQUEST = /^apollo-run: forward (\d{1,5})$/;
const BIND_FAILURE = /address already in use|EADDRINUSE|could not bind|bind\(\) failed|error binding/i;

/**
 * One mitmdump process on 127.0.0.1 with mitmproxy's HAR export. Start it
 * before a test, stop it after; `stop()` returns the raw HAR, which must go
 * through `writeRedactedHar` before it reaches an artifact directory.
 * Every resource (the process, temp dirs) is registered for cleanup before it
 * exists, so success, failure, abort and SIGINT all release it.
 */
export class NetworkCapture {
  private readonly spawn: Spawner;
  private readonly clock: Clock;
  private readonly cleanup = new CleanupStack();
  private unregisterSignal: (() => void) | undefined;
  private readonly ownsConfdir: boolean;
  private confdirPath: string | undefined;
  private tmpDir: string | undefined;
  private child: ChildHandle | undefined;
  private rawHar: string | undefined;
  private tlsLog: string | undefined;
  private seq = 0;
  private stderr = '';
  /** Tail of stdout, where mitmdump prints why it cannot start. */
  private stdout = '';
  private disposed = false;
  private crashInfo: CaptureCrash | null = null;

  constructor(private readonly opts: NetworkCaptureOptions = {}) {
    this.spawn = opts.spawn ?? defaultSpawner;
    this.clock = opts.clock ?? systemClock;
    this.confdirPath = opts.confdir;
    this.ownsConfdir = opts.confdir === undefined;
  }

  /** mitmproxy's configuration directory (exists after the first `start()` when not passed in). */
  get confdir(): string {
    if (!this.confdirPath) throw new Error('confdir is created by start(); pass `confdir` to know it earlier');
    return this.confdirPath;
  }

  /** The CA certificate (public part only) to trust on a device. Never copy the confdir's `mitmproxy-ca.pem`: it holds the key. */
  get caCertPath(): string {
    return path.join(this.confdir, 'mitmproxy-ca-cert.pem');
  }

  get running(): boolean {
    return this.child !== undefined && !this.child.hasExited();
  }

  /** mitmdump's process id while it runs. */
  get pid(): number | undefined {
    return this.running ? this.child?.pid : undefined;
  }

  /**
   * Set by `stop()` when mitmdump had already exited on its own (it crashed
   * mid-test), so the report can say the capture is incomplete. Cleared by
   * `start()`.
   */
  get crash(): CaptureCrash | null {
    return this.crashInfo;
  }

  /**
   * With `passthroughTls`: the TLS connections forwarded without decryption since the last
   * `start()`, counted per `host:port`. Read it before `dispose()`, which removes the list.
   */
  get passedThrough(): Record<string, number> {
    const counts: Record<string, number> = {};
    let text: string;
    try {
      text = this.tlsLog ? readFileSync(this.tlsLog, 'utf8') : '';
    } catch {
      return counts;
    }
    for (const line of text.split('\n')) {
      try {
        const { host, port } = JSON.parse(line) as { host?: unknown; port?: unknown };
        if (typeof host !== 'string' || typeof port !== 'number') continue;
        const server = `${host}:${port}`;
        counts[server] = (counts[server] ?? 0) + 1;
      } catch {
        // An empty or half-written line.
      }
    }
    return counts;
  }

  async start(opts: StartOptions = {}): Promise<StartedCapture> {
    if (this.disposed) throw new Error('NetworkCapture is disposed');
    if (this.child) throw new Error('NetworkCapture is already running; stop() it first');
    const signal = opts.signal;
    throwIfAborted(signal);
    if (!this.unregisterSignal) {
      const sc = this.opts.signalCleanup === undefined ? sharedSignalCleanup() : this.opts.signalCleanup;
      this.unregisterSignal = sc ? sc.register(this.cleanup) : () => undefined;
    }
    this.crashInfo = null;
    const attempts = opts.port === undefined ? Math.max(1, this.opts.maxStartAttempts ?? 3) : 1;
    for (let attempt = 1; ; attempt++) {
      throwIfAborted(signal);
      const port = opts.port ?? await (this.opts.allocatePort ?? allocateLoopbackPort)();
      throwIfAborted(signal);
      if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new RangeError(`invalid port: ${port}`);
      try {
        return await this.startOn(port, signal);
      } catch (e) {
        // Another process took the allocated port between allocation and bind: try a new one.
        if (attempt < attempts && e instanceof MitmdumpStartError && BIND_FAILURE.test(e.stderr)) continue;
        throw e;
      }
    }
  }

  private async startOn(port: number, signal: AbortSignal | undefined): Promise<StartedCapture> {
    const tmp = this.ensureTmpDir();
    const confdir = this.ensureConfdir();
    const rawHarPath = path.join(tmp, `raw-${++this.seq}.har`);
    this.rawHar = rawHarPath;
    this.tlsLog = this.opts.passthroughTls ? path.join(tmp, `tls-${this.seq}.jsonl`) : undefined;
    this.stderr = '';
    this.stdout = '';
    const forwardsFile = this.opts.forwardToDevice ? path.join(tmp, `forwards-${this.seq}.txt`) : undefined;
    if (forwardsFile) writeFileSync(forwardsFile, '', { mode: 0o600 });

    // Registered before spawn: whatever happens next, the process is killed.
    this.cleanup.add('mitmdump', async () => { await this.kill(); });
    const args = [
      ...(this.opts.commandArgs ?? []),
      '--listen-host', this.opts.listenHost ?? '127.0.0.1',
      '--listen-port', String(port),
      '--set', `hardump=${rawHarPath}`,
      '--set', `confdir=${confdir}`,
      // flow_detail=0 keeps per-request lines out of stdout.
      '--set', 'flow_detail=0',
      ...(this.opts.extraArgs ?? []),
      // Last, so its readiness line also means the addons before it are loaded.
      '-s', CAPTURE_ADDON,
      ...(this.tlsLog ? ['--set', `apollo_passthrough=${this.tlsLog}`] : []),
      ...(this.opts.hostAlias ? ['--set', `apollo_host_alias=${this.opts.hostAlias}`] : []),
      ...(this.opts.reversedPorts?.size ? ['--set', `apollo_reverse_ports=${[...this.opts.reversedPorts].map(([device, host]) => `${device}:${host}`).join(',')}`] : []),
      ...(forwardsFile ? ['--set', `apollo_forwards=${forwardsFile}`] : []),
    ];
    const command = this.opts.command ?? 'mitmdump';
    let child: ChildHandle;
    try {
      child = this.spawn(command, args, { env: this.opts.env, ...(this.opts.stdinPipe ? { stdin: 'pipe' as const } : {}) });
    } catch (e) {
      await this.cleanup.runOne('mitmdump');
      throw e;
    }
    this.child = child;
    child.stderr?.on('data', (d: Buffer) => { this.stderr = (this.stderr + d.toString()).slice(-MAX_STDERR); });
    if (forwardsFile) this.answerForwards(child, forwardsFile);
    child.stdout?.on('data', (d: Buffer) => { this.stdout = (this.stdout + d.toString()).slice(-MAX_STDERR); });

    try {
      await this.waitReady(child, port, command, signal);
    } catch (e) {
      await this.cleanup.runOne('mitmdump');
      throw e;
    }
    return { port, rawHarPath };
  }

  /** Makes each forward the addon asks for on stderr, and appends its answer to `file`. */
  private answerForwards(child: ChildHandle, file: string): void {
    let partial = '';
    child.stderr?.on('data', (d: Buffer) => {
      const lines = (partial + d.toString()).split('\n');
      partial = lines.pop()!.slice(-200);
      for (const line of lines) {
        const asked = FORWARD_REQUEST.exec(line.trimEnd());
        if (asked) void this.answerForward(Number(asked[1]), file);
      }
    });
  }

  private async answerForward(devicePort: number, file: string): Promise<void> {
    // 0: it could not be made, and the addon fails the request.
    let local = 0;
    try {
      local = await this.opts.forwardToDevice!(devicePort);
    } catch {
      // The device, or its proxy, is gone.
    }
    try {
      appendFileSync(file, `${devicePort} ${local}\n`);
    } catch {
      // Disposed: the file's directory is gone, and mitmdump with it.
    }
  }

  /**
   * SIGINT (mitmproxy's savehar addon writes the HAR on shutdown), then waits
   * up to `stopTimeoutMs` before SIGKILL. Returns the raw HAR path, or null
   * if no HAR was written. If mitmdump had already exited on its own, `crash`
   * says so afterwards (exit code and stderr tail).
   */
  async stop(): Promise<string | null> {
    const child = this.child;
    if (!child) return null;
    if (child.hasExited()) {
      await this.drainOutput(child);
      const { signal } = await child.exited;
      const tail = this.stderr.trim();
      this.crashInfo = { exitCode: child.exitCode(), signal, stderrTail: tail.slice(-CRASH_STDERR_TAIL) };
    }
    await this.cleanup.runOne('mitmdump');
    const raw = this.rawHar;
    this.rawHar = undefined;
    if (!raw || !existsSync(raw)) return null;
    chmodSync(raw, 0o600);
    return raw;
  }

  /** Kills the process if still running and removes the private temp files (not a caller-provided confdir). */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      const errors = await this.cleanup.runAll();
      if (errors.length > 0) throw new AggregateError(errors, errors.map((e) => e.message).join('; '));
    } finally {
      this.unregisterSignal?.();
    }
  }

  /**
   * For a `process.on('exit')` hook, where nothing async runs: SIGKILL the process and remove the
   * private temp files (and an owned confdir) at once. Safe to call after `dispose()`.
   */
  disposeSync(): void {
    this.disposed = true;
    try {
      if (this.child && !this.child.hasExited()) this.child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
    if (this.tmpDir) rmSync(this.tmpDir, { recursive: true, force: true });
    if (this.ownsConfdir && this.confdirPath) rmSync(this.confdirPath, { recursive: true, force: true });
    this.unregisterSignal?.();
  }

  private async kill(): Promise<void> {
    const child = this.child;
    if (!child) return;
    try {
      if (child.hasExited()) return;
      child.kill('SIGINT');
      const timeout = new AbortController();
      const gone = child.exited.then(() => true);
      const waited = await Promise.race([
        gone,
        this.clock.sleep(this.opts.stopTimeoutMs ?? 10_000, timeout.signal).then(() => false, () => false),
      ]);
      timeout.abort();
      if (!waited && !child.hasExited()) {
        child.kill('SIGKILL');
        await child.exited;
      }
    } finally {
      this.child = undefined;
    }
  }

  /** What mitmdump has printed, for a start error: stdout first, where it says why. */
  private printed(): string {
    return `${this.stdout}\n${this.stderr}`.trim();
  }

  private async waitReady(child: ChildHandle, port: number, command: string, signal?: AbortSignal): Promise<void> {
    const probe = this.opts.probe ?? ((p: number) => probeLoopbackPort(p));
    const deadline = this.clock.now() + (this.opts.readyTimeoutMs ?? 15_000);
    const pollMs = this.opts.pollMs ?? 50;
    let accepted = false;
    for (;;) {
      throwIfAborted(signal);
      const spawnError = child.spawnError?.();
      if (spawnError) {
        const code = (spawnError as NodeJS.ErrnoException).code;
        throw new MitmdumpUnavailableError(code === 'ENOENT' ? `\`${command}\` was not found` : spawnError.message, { cause: spawnError });
      }
      if (child.hasExited()) {
        await this.drainOutput(child);
        throw new MitmdumpStartError(`mitmdump exited before it was ready (code ${String(child.exitCode())})`, this.printed());
      }
      // Ready only when mitmdump says it listens on this port (CAPTURE_ADDON, from inside it) AND
      // the port accepts connections: a probe alone could reach another process that grabbed it.
      const open = await probe(port);
      accepted ||= open;
      if (open && announced(this.stderr, port)) {
        await this.clock.sleep(this.opts.readyGraceMs ?? 100, signal);
        if (!child.hasExited()) return;
        continue;
      }
      if (this.clock.now() >= deadline) {
        const what = accepted ? 'did not report that it listens' : 'did not accept connections';
        throw new MitmdumpStartError(`mitmdump ${what} on 127.0.0.1:${port} within ${this.opts.readyTimeoutMs ?? 15_000} ms`, this.printed());
      }
      await this.clock.sleep(pollMs, signal);
    }
  }

  /** Waits for the exited process's last output (at most 1 s per stream). */
  private async drainOutput(child: ChildHandle): Promise<void> {
    await Promise.all([child.stdout, child.stderr].map(async (stream) => {
      if (!stream || stream.readableEnded || stream.destroyed) return;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1000);
        const done = (): void => { clearTimeout(t); resolve(); };
        stream.once('end', done);
        stream.once('close', done);
      });
    }));
  }

  private ensureTmpDir(): string {
    if (this.tmpDir) return this.tmpDir;
    const root = this.opts.tmpRoot ?? tmpdir();
    this.cleanup.add('tmp', () => { if (this.tmpDir) rmSync(this.tmpDir, { recursive: true, force: true }); });
    const dir = mkdtempSync(path.join(root, 'apollo-network-'));
    chmodSync(dir, 0o700);
    this.tmpDir = dir;
    return dir;
  }

  private ensureConfdir(): string {
    if (this.confdirPath) return this.confdirPath;
    const root = this.opts.tmpRoot ?? tmpdir();
    this.cleanup.add('confdir', () => { if (this.ownsConfdir && this.confdirPath) rmSync(this.confdirPath, { recursive: true, force: true }); });
    const dir = mkdtempSync(path.join(root, 'apollo-mitmproxy-'));
    chmodSync(dir, 0o700);
    this.confdirPath = dir;
    return dir;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason: unknown = signal.reason;
  if (reason instanceof Error) throw reason;
  const e = new Error('The operation was aborted', { cause: reason });
  e.name = 'AbortError';
  throw e;
}

function isAbort(e: unknown): boolean {
  return e instanceof Error && (e.name === 'AbortError' || (e as NodeJS.ErrnoException).code === 'ABORT_ERR');
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
