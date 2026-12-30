/**
 * Test doubles for the device adapters: a fake host (adb/simctl/plutil runner
 * and spawner) that keeps device state such as forwards, and a fake gRPC
 * driver connection. No real device, adb, Xcode or network is touched.
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { RunOptions, RunResult } from '@apollo-run/security';
import { abortError, type ChildHandle, type Runner } from '../core/process.js';
import type { Clock } from '../core/clock.js';
import type { CallOptions, DriverConnectOptions, DriverRpc, RpcMap, RpcMethod } from '../grpc/messages.js';
import { SignalCleanup } from '../core/cleanup.js';
import { PortAllocator } from '../core/ports.js';

export interface RunCall { file: string; args: string[]; opts?: RunOptions }

type Hook = (call: RunCall) => Promise<RunResult | undefined> | RunResult | undefined;

const ok = (stdout = ''): RunResult => ({ code: 0, stdout, stderr: '' });

/** Strip `-H host`, `-P port`, `-s serial` from adb args. */
export function stripAdbPrefix(args: string[]): { serial?: string; rest: string[] } {
  const rest = [...args];
  let serial: string | undefined;
  while (rest[0] === '-H' || rest[0] === '-P' || rest[0] === '-s') {
    const flag = rest.shift();
    const value = rest.shift();
    if (flag === '-s') serial = value;
  }
  return { serial, rest };
}

/** Fake adb + xcrun + plutil with enough state to check cleanup. */
export class FakeHost {
  readonly calls: RunCall[] = [];
  readonly forwards = new Set<string>(); // "serial tcp:L tcp:R"
  readonly running = new Set<string>(); // packages with a live process
  readonly spawned: FakeChild[] = [];
  readonly hooks: Hook[] = [];
  appIds = ['com.example.app'];

  readonly run: Runner = async (file, args, opts) => {
    const call: RunCall = { file, args: [...args], opts };
    this.calls.push(call);
    for (const hook of this.hooks) {
      const r = await hook(call);
      if (r) return r;
    }
    if (file === 'plutil') return ok(JSON.stringify(Object.fromEntries(this.appIds.map((id) => [id, {}]))));
    if (file === 'xcrun') {
      // The settings a driver reads before it changes them.
      const words = args.join(' ');
      if (/^simctl ui \S+ appearance$/.test(words)) return ok('light\n');
      if (words.endsWith('defaults read -g AppleLanguages')) return ok('(\n    "en-US"\n)\n');
      if (words.endsWith('defaults read -g AppleLocale')) return ok('en_US\n');
      return ok('');
    }
    const { serial, rest } = stripAdbPrefix([...args]);
    const [cmd, ...more] = rest;
    if (cmd === 'devices') return ok('List of devices attached\nemulator-5554 device product:sdk model:Pixel_7 transport_id:1\n');
    if (cmd === 'install') return ok('Success\n');
    if (cmd === 'forward') {
      if (more[0] === '--list') return ok([...this.forwards].join('\n') + '\n');
      if (more[0] === '--remove') {
        for (const f of [...this.forwards]) if (f.split(' ')[1] === more[1]) this.forwards.delete(f);
        return ok();
      }
      // Like the adb server: one forward per local port, whichever device it points at.
      const noRebind = more[0] === '--no-rebind';
      const [local, remote] = noRebind ? more.slice(1) : more;
      const existing = [...this.forwards].find((f) => f.split(' ')[1] === local);
      if (existing && noRebind) return { code: 1, stdout: '', stderr: `adb: error: cannot rebind existing socket\n` };
      if (existing) this.forwards.delete(existing);
      this.forwards.add(`${serial} ${local} ${remote}`);
      return ok();
    }
    if (cmd === 'shell') {
      const line = more.join(' ');
      if (line.startsWith('pm clear')) { this.running.delete(more[2]!); return ok('Success\n'); }
      if (line.startsWith('am force-stop')) {
        this.running.delete(more[2]!);
        // The instrumentation lives in the target package's process.
        if (more[2] === 'app.apollo.android') this.running.delete('app.apollo.android.test');
        return ok();
      }
      if (line.startsWith('pidof')) return this.running.has(more[1]!) ? ok('1234\n') : { code: 1, stdout: '', stderr: '' };
      if (line.startsWith('getprop sys.boot_completed')) return ok('1\n');
      if (line.startsWith('getprop ro.build.version.release')) return ok('14\n');
      if (line.startsWith('getprop')) return ok('\n');
      if (line.startsWith('appops get')) return ok('MOCK_LOCATION: allow\n');
      if (line === 'cmd uimode night') return ok('Night mode: no\n');
      if (line === 'settings get system system_locales') return ok('en-US\n');
      if (line === 'settings get system accelerometer_rotation' || line === 'settings get system user_rotation') return ok('0\n');
      return ok('');
    }
    return ok('');
  };

  /** What a runner started with `simctl launch --console` prints as it comes up. Null: nothing. */
  launchOutput: string | null = "Test Suite 'All tests' started";
  /** What a spawned `simctl io recordVideo` prints once it records; null: it says nothing. */
  recorderOutput: string | null = 'Recording started';

  readonly spawn = (file: string, args: readonly string[], opts?: { env?: NodeJS.ProcessEnv }): FakeChild => {
    const child = new FakeChild(file, [...args], opts?.env);
    this.spawned.push(child);
    if (args.includes('instrument')) { this.running.add('app.apollo.android'); this.running.add('app.apollo.android.test'); }
    const line = args.includes('recordVideo') ? this.recorderOutput : args.includes('--console') ? this.launchOutput : null;
    if (line !== null) queueMicrotask(() => { if (!child.hasExited()) child.stderr.write(`${line}\n`); });
    return child;
  };

  /** Adb commands (without server/serial prefix) as space-joined strings. */
  adbCommands(): string[] {
    return this.calls.filter((c) => c.file !== 'xcrun' && c.file !== 'plutil').map((c) => stripAdbPrefix(c.args).rest.join(' '));
  }

  simctlCommands(): string[] {
    return this.calls.filter((c) => c.file === 'xcrun').map((c) => c.args.join(' '));
  }
}

export class FakeChild implements ChildHandle {
  readonly pid = Math.floor(Math.random() * 10000) + 100;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly signals: string[] = [];
  /**
   * How SIGINT ends it: the exit code of a process that handles it (as a recorder does: it
   * finalises its file and exits 0), or null for one the signal itself kills.
   */
  sigintExitCode: number | null = 0;
  /** A process too slow to exit on SIGTERM: only SIGKILL ends it. */
  ignoresSigterm = false;
  private code: number | null | undefined = null;
  private done = false;
  private resolveExit!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
  readonly exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => { this.resolveExit = r; });

  constructor(readonly file: string, readonly args: string[], readonly env?: NodeJS.ProcessEnv) {}

  exitCode(): number | null | undefined { return this.code; }
  hasExited(): boolean { return this.done; }

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this.done) return false;
    this.signals.push(signal);
    if (signal === 'SIGTERM' && this.ignoresSigterm) return true;
    if (signal === 'SIGINT' && this.sigintExitCode !== null) this.exit(this.sigintExitCode);
    else this.exit(null, signal);
    return true;
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.done) return;
    this.done = true;
    this.code = code;
    this.stdout.end();
    this.stderr.end();
    this.resolveExit({ code, signal });
  }
}

type Handler<M extends RpcMethod> = (req: RpcMap[M][0], opts?: CallOptions) => Promise<RpcMap[M][1]> | RpcMap[M][1];

export const ANDROID_HIERARCHY = JSON.stringify([
  { uuid: 'a', class: 'android.widget.FrameLayout', package: 'com.example.app', bounds: { left: 0, top: 0, right: 1080, bottom: 2400 }, children: ['b'], is_enabled: true },
  { uuid: 'b', parent_uuid: 'a', class: 'android.widget.Button', package: 'com.example.app', text: 'Sign in', id: 'com.example.app:id/sign_in', bounds: { left: 100, top: 200, right: 500, bottom: 300 }, children: [], is_enabled: true },
]);
export const IOS_HIERARCHY = JSON.stringify([
  { uuid: 'a', elementType: 2, label: 'Example', bounds: { left: 0, top: 0, right: 390, bottom: 844 }, children: ['b'], is_enabled: true },
  { uuid: 'b', parent_uuid: 'a', elementType: 9, label: 'Sign in', identifier: 'sign_in', bounds: { left: 20, top: 100, right: 200, bottom: 150 }, children: [], is_enabled: true },
]);

/** Fake gRPC driver connection with per-method handlers and a call log. */
export class FakeRpc implements DriverRpc {
  readonly calls: { method: RpcMethod; req: unknown }[] = [];
  connected: { host: string; port: number } | null = null;
  connects = 0;
  /** Session token of the last connect. */
  token: string | undefined;
  /** Device id GetDriverInfo reports; the test helpers set it to the adapter's device. */
  deviceId: string | undefined;
  private readonly handlers = new Map<RpcMethod, Handler<RpcMethod>>();
  screenshots: Uint8Array[] = [];
  private shot = 0;

  constructor(readonly hierarchy: string, readonly foregroundApp = 'com.example.app') {}

  connect(host: string, port: number, opts: DriverConnectOptions = {}): void { this.connected = { host, port }; this.connects++; this.token = opts.token; }
  close(): void { this.connected = null; }

  on<M extends RpcMethod>(method: M, handler: Handler<M>): this {
    this.handlers.set(method, handler as unknown as Handler<RpcMethod>);
    return this;
  }

  async call<M extends RpcMethod>(method: M, req: RpcMap[M][0], opts?: CallOptions): Promise<RpcMap[M][1]> {
    if (opts?.signal?.aborted) throw opts.signal.reason instanceof Error ? opts.signal.reason : new Error('aborted');
    this.calls.push({ method, req });
    if (!this.connected) throw Object.assign(new Error('not connected'), { code: 14 });
    const h = this.handlers.get(method) as Handler<M> | undefined;
    if (h) return h(req, opts);
    return this.defaultResponse(method) as RpcMap[M][1];
  }

  methods(): RpcMethod[] { return this.calls.map((c) => c.method); }

  private nextShot(): Uint8Array {
    if (this.screenshots.length === 0) return new Uint8Array([1, 2, 3]);
    const s = this.screenshots[Math.min(this.shot, this.screenshots.length - 1)]!;
    this.shot++;
    return s;
  }

  private defaultResponse(method: RpcMethod): unknown {
    switch (method) {
      case 'getHierarchy': return { success: true, hierarchy: this.hierarchy, screenWidth: 1080, screenHeight: 2400 };
      case 'getScreenshotAndHierarchy':
        return { success: true, screenshot: Buffer.from(this.nextShot()).toString('base64'), hierarchy: this.hierarchy, screenWidth: 1080, screenHeight: 2400, foregroundApp: this.foregroundApp };
      case 'getRawScreenshot': return { success: true, screenshot: this.nextShot(), screenWidth: 1080, screenHeight: 2400 };
      case 'tap': case 'longPress': return { success: true, x: 0, y: 0 };
      case 'setOrientation': return { success: true, orientation: 'portrait' };
      case 'getDriverInfo':
        return { success: true, protocolVersion: 'apollo.driver/1', platform: '', osVersion: '', hierarchyReady: true, capabilities: ['reset_location'], deviceId: this.deviceId ?? '' };
      default: return { success: true };
    }
  }
}

/** A SignalCleanup wired to a private emitter, so tests can "press Ctrl-C". */
export function fakeSignals(): { signals: SignalCleanup; emitter: EventEmitter; exits: string[] } {
  const emitter = new EventEmitter();
  const exits: string[] = [];
  const signals = new SignalCleanup(emitter as unknown as NodeJS.Process, (s) => { exits.push(s); });
  return { signals, emitter, exits };
}

export function testPorts(): PortAllocator {
  return new PortAllocator({ start: 50_000, end: 50_010, isBindable: async () => true, isListening: async () => true });
}

/** A pending wake-up on a `FakeClock` timeline: a sleep, or the signal of a `timeout()`. */
interface VirtualTimer { at: number; sleep: boolean; fire: () => void }

/**
 * Virtual time for deadline logic: one timeline with a queue of timers (sleeps
 * and `timeout()` signals). Time moves only while code sleeps on this clock, or
 * when the test calls `advance`. While a sleep is pending, the clock lets the
 * event loop turn once, then jumps to the earliest timer and fires it (with any
 * others due at the same time), and repeats. It never jumps past a timer, so a
 * sleep aborted by a `timeout()` signal ends at that timeout, not at its own
 * end, and concurrent sleeps share the timeline instead of adding up. A
 * `timeout()` alone does not move time. A readiness budget therefore plays out
 * the same way however slow or loaded the machine is.
 *
 * Meant for code whose work between sleeps settles within a turn of the event
 * loop (promises, the fakes in this file). Code that waits on real I/O while
 * another path sleeps sees time jump past it.
 */
export class FakeClock implements Clock {
  private t: number;
  private readonly queue: VirtualTimer[] = [];
  private stepScheduled = false;

  constructor(start = 1_700_000_000_000) { this.t = start; }

  now(): number { return this.t; }

  /** Timers (sleeps and timeouts) neither fired nor cancelled yet. */
  get pending(): number { return this.queue.length; }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError(signal));
    return new Promise<void>((resolve, reject) => {
      const timer = this.add(ms, true, () => { signal?.removeEventListener('abort', onAbort); resolve(); });
      const onAbort = (): void => { this.remove(timer); reject(abortError(signal)); };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.scheduleStep();
    });
  }

  timeout(ms: number): AbortSignal {
    const controller = new AbortController();
    this.add(ms, false, () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')));
    this.fireDue();
    return controller.signal;
  }

  /** Move time forward by `ms`, firing every timer due on the way in time order, each at its own time. */
  advance(ms: number): void {
    const target = this.t + Math.max(0, ms);
    for (let next = this.earliest(); next && next.at <= target; next = this.earliest()) {
      this.t = Math.max(this.t, next.at);
      this.fireDue();
    }
    this.t = target;
  }

  private add(ms: number, sleep: boolean, fire: () => void): VirtualTimer {
    const timer: VirtualTimer = { at: this.t + Math.max(0, ms), sleep, fire };
    this.queue.push(timer);
    return timer;
  }

  private remove(timer: VirtualTimer): void {
    const i = this.queue.indexOf(timer);
    if (i >= 0) this.queue.splice(i, 1);
  }

  /** Earliest timer; of timers due at the same time, the one added first. */
  private earliest(): VirtualTimer | undefined {
    let best: VirtualTimer | undefined;
    for (const timer of this.queue) if (!best || timer.at < best.at) best = timer;
    return best;
  }

  /** Fire every timer due now. Firing can cancel others (an aborted sleep) or add new ones. */
  private fireDue(): void {
    for (let next = this.earliest(); next && next.at <= this.t; next = this.earliest()) {
      this.remove(next);
      next.fire();
    }
  }

  /** While a sleep is pending: after one turn of the event loop, jump to the earliest timer and fire it. */
  private scheduleStep(): void {
    if (this.stepScheduled) return;
    this.stepScheduled = true;
    setImmediate(() => {
      this.stepScheduled = false;
      if (!this.queue.some((timer) => timer.sleep)) return;
      this.t = Math.max(this.t, this.earliest()!.at);
      this.fireDue();
      if (this.queue.some((timer) => timer.sleep)) this.scheduleStep();
    });
  }
}
