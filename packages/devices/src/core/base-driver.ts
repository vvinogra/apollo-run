import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rerunningSignalled } from '@apollo-run/security';
import type {
  DeviceInfo, DisposeOptions, Driver, DriverAction, DriverReadiness, Observation, PerformResult, PermissionState, RecordingStop, StableObservation, WaitForStableOptions,
} from '../types.js';
import { DeviceResetError, DriverActionError, DriverNotReadyError, DriverStopError } from '../types.js';
import type { Ack, DriverRpc, ObserveWhenStableResponse, RpcMap, RpcMethod, ScreenshotResponse } from '../grpc/messages.js';
import { CleanupStack, sharedSignalCleanup, type SignalCleanup } from './cleanup.js';
import { parseHierarchy } from './hierarchy.js';
import { assertCoordinates, assertFinite } from './quote.js';
import { DEFAULT_STABLE_CAP_MS, pollUntilStable } from './stable.js';
import { abortError, stopChild, type ChildHandle, type Spawner } from './process.js';
import { systemClock, type Clock } from './clock.js';

export interface BaseDriverOptions {
  device: DeviceInfo;
  rpc: DriverRpc;
  signals?: SignalCleanup;
  /** Parent directory for this driver's temp dir. Default: OS temp dir. */
  tempRoot?: string;
  /** JPEG quality requested from the driver for observations. */
  screenshotQuality?: number;
  /**
   * The device lease (`DeviceLease.signal` from the pool). When it aborts (the
   * cross-process device lock was lost), in-flight calls are cancelled, no
   * restart happens and every later call fails: another runner owns the device.
   */
  leaseSignal?: AbortSignal;
  /** Time source for readiness deadlines, process-gone polling and the waitForStable poll. Default: wall clock. */
  clock?: Clock;
}

/** gRPC status codes that mean the driver process is gone, not that the action failed. */
const DRIVER_GONE = new Set([14 /* UNAVAILABLE */, 1 /* CANCELLED by server shutdown */]);

/** iOS reads the language when an app starts, so the change does not show in a running one. */
const IOS_LOCALE_NOTE = 'the new language applies to apps launched from now on: an app that is already running keeps its language until it is launched again';

/** What the iOS runner says of keys that nothing was seen to take (`nothingSeenToTakeKeys` in GrpcDriverServer.swift). */
const IOS_UNSEEN_NOTE = 'no keyboard, and no field that takes input, is to be seen: check that the input had an effect';

/**
 * Shared behaviour of the Android and iOS adapters: one action mapping, one
 * observation path, one lifecycle. Platform classes add setup and the
 * host-side actions (adb/simctl). Both therefore expose the same contract, and
 * the agent never sees platform code.
 */
/** How long a reset (stopping the session's apps, going home) may take. */
const RESET_TIMEOUT_MS = 30_000;
/** How long putting one changed setting back may take. */
const RESTORE_TIMEOUT_MS = 20_000;
/** How long a second signal still waits for what a cleanup has under way: half of what `apollo-run run` gives before it exits. */
const HURRIED_WAIT_MS = 1_000;
/** How long one screenshot-and-hierarchy read may take. */
const OBSERVE_TIMEOUT_MS = 60_000;
/** Driver capability: ObserveWhenStable (settle and observe in one call). */
const OBSERVE_WHEN_STABLE = 'observe_when_stable';
/** The driver makes all the taps of a `repeat` itself. One without it taps once, whatever the request says. */
const TAP_REPEAT = 'tap_repeat';
/** SetLocation with `reset` takes the Android driver's mock location away again. */
export const RESET_LOCATION = 'reset_location';

/** Puts one changed setting back; `signal` bounds how long it may take. */
export type Restore = (signal: AbortSignal) => Promise<void>;

export abstract class GrpcDriverBase implements Driver {
  readonly device: DeviceInfo;
  protected readonly rpc: DriverRpc;
  protected readonly cleanup: CleanupStack;
  protected readonly lifetime = new AbortController();
  protected tempDir: string | null = null;
  protected readonly clock: Clock;
  private readonly signals: SignalCleanup;
  private unregisterSignals: (() => void) | null = null;
  private readonly tempRoot: string;
  private readonly quality: number;
  private disposed = false;
  private started = false;
  protected readonly leaseSignal: AbortSignal | undefined;
  /** The one in-flight driver restart; concurrent failures share it. */
  private restarting: Promise<void> | null = null;
  /**
   * Bumped when a restart completes. A call remembers the generation it started
   * on; if it fails after a newer generation is up, its failure was about the
   * old driver and must not restart the new one.
   */
  private generation = 0;
  /** The last start or restart of the on-device driver (see DriverReadiness). */
  readiness: DriverReadiness | undefined;
  /** What the connected driver reported in GetDriverInfo (see verifyDriverIdentity). */
  private capabilities = new Set<string>();
  /** Apps launched through this driver; a reset (`dispose({ reset: true })`) stops them. */
  private readonly launchedApps = new Set<string>();
  /** Settings this session changed, each with the restore registered for it (restoreAtDispose). */
  private readonly restores = new Map<string, Promise<void>>();
  /** Apps launched since the session changed the language on iOS (restoreLanguageOfApps). */
  private inNewLanguage: Set<string> | undefined;
  /** Set once a restore was registered that the on-device driver has to make (reviveForRestores). */
  protected restoresNeedDriver = false;
  /** The cleanup entries of those restores, in the order registered. */
  private readonly driverRestores: string[] = [];
  /** The run of them that release makes ahead of the rest (restoreThroughDriver). */
  private restoringThroughDriver: Promise<Error[]> | undefined;
  /** A driver could not be replaced during release: no restore tries again. */
  private notReplaceable = false;
  /** The cleanup entries `start` made: the driver itself and what it is reached through. */
  private readonly driverEntries = new Set<string>();
  /** The run of the other entries a signal makes while a dead driver is replaced. */
  private releasingWithoutDriver: Promise<Error[]> | undefined;
  /** What a signal's cleanup could not do where the process goes on: the release reports it. */
  private readonly signalErrors: Error[] = [];
  /** What the entries run by name could not do so far, and those still running: a wait given up says both. */
  private readonly entryErrors: Error[] = [];
  private readonly runningEntries = new Set<string>();
  /** A second signal ended the wait for the driver: no restore is tried through it any more. */
  private driverGivenUp = false;
  /** Set by an adapter whose apps launched in a changed language only the on-device driver can stop. */
  protected driverStopsApps = false;
  /** Set once dispose began: a driver started from here on serves the restores only. */
  protected releasing = false;
  /** Set while the driver is mended after a launch the caller gave up on: the next call waits for it. */
  private mending: Promise<void> | null = null;
  /**
   * Per-driver secret passed to the on-device driver at launch and sent as
   * gRPC metadata on every call. The driver rejects calls without it, so
   * another local process (or another runner's session on a reused port)
   * cannot drive this device, and this host notices when it reached a driver
   * it did not start.
   */
  protected readonly sessionToken = randomBytes(24).toString('hex');

  constructor(opts: BaseDriverOptions) {
    this.device = opts.device;
    this.rpc = opts.rpc;
    this.signals = opts.signals ?? sharedSignalCleanup();
    this.tempRoot = opts.tempRoot ?? tmpdir();
    this.quality = opts.screenshotQuality ?? 80;
    this.cleanup = new CleanupStack(this.lifetime);
    this.leaseSignal = opts.leaseSignal;
    this.clock = opts.clock ?? systemClock;
    const lease = opts.leaseSignal;
    if (lease) {
      const onLost = (): void => this.lifetime.abort(lease.reason);
      if (lease.aborted) onLost();
      else lease.addEventListener('abort', onLost, { once: true });
    }
  }

  /** Throws once the device lease was lost; otherwise the caller's signal joined with the lease. */
  protected withLease(signal?: AbortSignal): AbortSignal | undefined {
    const lease = this.leaseSignal;
    if (!lease) return signal;
    if (lease.aborted) {
      const reason: unknown = lease.reason;
      throw new DriverNotReadyError('aborted', `lease on ${this.device.id} lost: ${reason instanceof Error ? reason.message : String(reason)}`, { cause: reason });
    }
    return signal ? AbortSignal.any([signal, lease]) : lease;
  }

  /** Platform setup: install, start the driver, connect, readiness. Must register every resource in `cleanup` before creating it. */
  protected abstract setup(signal: AbortSignal): Promise<void>;
  /** Host-side handling of an action. Return true when handled, false to fall through to the gRPC driver. */
  protected abstract performOnHost(action: DriverAction, signal?: AbortSignal): Promise<boolean>;
  /** Restart the on-device driver after it died. Must leave it ready or throw. */
  protected abstract restartDriver(signal: AbortSignal): Promise<void>;
  abstract startRecording(path: string): Promise<void>;
  abstract stopRecording(): Promise<RecordingStop | void>;

  /**
   * Bring the driver up. On any failure, abort or SIGINT, every resource
   * created so far is released before this rejects.
   */
  async start(signal?: AbortSignal): Promise<this> {
    if (this.started) throw new Error('driver already started');
    this.started = true;
    // Ctrl-C runs dispose's first two steps, without marking the driver disposed: the release that
    // follows may still have to reset the device.
    const onSignal = new CleanupStack();
    onSignal.add(`of ${this.device.id}`, () => this.cleanUpForSignal());
    const unregister = this.signals.register(onSignal);
    const untell = this.signals.tellsWhatIsLeft(() => this.whatIsLeft());
    this.unregisterSignals = () => { unregister(); untell(); };
    const onAbort = (): void => this.lifetime.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    try {
      this.tempDir = mkdtempSync(join(this.tempRoot, `apollo-${this.device.platform}-`));
      const dir = this.tempDir;
      this.cleanup.add('temp-dir', () => rmSync(dir, { recursive: true, force: true }));
      await this.setup(this.lifetime.signal);
      if (this.lifetime.signal.aborted) throw abortError(this.lifetime.signal);
      for (const name of this.cleanup.names()) this.driverEntries.add(name);
      return this;
    } catch (e) {
      // Cleanup errors must not hide why setup failed; they are attached as the cause chain instead.
      const cleanupError = await this.dispose().then(() => undefined, (err: unknown) => err);
      if (cleanupError && e instanceof Error && e.cause === undefined) (e as { cause?: unknown }).cause = cleanupError;
      if (this.lifetime.signal.aborted && !(e instanceof DriverNotReadyError)) {
        throw new DriverNotReadyError('aborted', 'setup was cancelled', { cause: e });
      }
      throw e;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  async dispose(opts: DisposeOptions = {}): Promise<void> {
    this.releasing = true;
    const restored: Error[] = [];
    if (!this.disposed && this.restoresWaitForDriver()) {
      await this.reviveForRestores();
      restored.push(...await this.restoreThroughDriver());
    }
    if (this.disposed) {
      if (opts.reset) throw new DeviceResetError(this.device.id, 'the driver was already disposed without a reset');
      return;
    }
    this.disposed = true;
    const found = [...restored, ...await this.cleanup.runAll()];
    // A restart that was in flight stops at its next lifetime check; anything
    // it registered before that is cleaned up here.
    await this.mending;
    await this.restarting?.catch(() => undefined);
    if (this.cleanup.size > 0) found.push(...(await this.cleanup.runAll()));
    found.push(...await this.releasingWithoutDriver ?? [], ...this.signalErrors);
    // A run shared with a signal's cleanup gives both the same errors.
    const errors = [...new Set(found)];
    this.rpc.close();
    this.unregisterSignals?.();
    this.unregisterSignals = null;
    // The driver is stopped first, so no call that was still running can land after the reset.
    let resetError: DeviceResetError | undefined;
    // Skipped when the lease was lost: the device belongs to someone else now, and touching it
    // would disturb their test. That is not a dirty device, so it is no reset failure either.
    if (opts.reset && !this.leaseSignal?.aborted) {
      // The on-device driver may still be running (its stop failed): a call can still land, so no
      // reset can be trusted. The device is dirty, not just a cleanup left over.
      const notStopped = errors.find((e) => e.cause instanceof DriverStopError);
      if (notStopped) {
        resetError = new DeviceResetError(this.device.id, `the on-device driver did not stop: ${notStopped.message}`, { cause: notStopped });
      } else {
        const timeout = AbortSignal.timeout(RESET_TIMEOUT_MS);
        const signal = this.leaseSignal ? AbortSignal.any([timeout, this.leaseSignal]) : timeout;
        try {
          await rerunningSignalled(() => this.resetDevice([...this.launchedApps], signal));
        } catch (e) {
          // Lost the lease mid-reset: stop touching the device, and do not blame it.
          if (!this.leaseSignal?.aborted) resetError = new DeviceResetError(this.device.id, (e as Error).message, { cause: e });
        }
      }
    }
    // With cleanup errors too, they are the cause; the message keeps the reset's own reason (once).
    if (resetError) throw errors.length > 0 ? new DeviceResetError(this.device.id, resetError.reason, { cause: new AggregateError(errors) }) : resetError;
    if (errors.length > 0) throw new AggregateError(errors, `dispose ${this.device.id}: ${errors.map((e) => e.message).join('; ')}`);
  }

  /**
   * Call before changing a setting. The first call for `what` reads how to put it back and
   * registers that for dispose, ahead of the change, so that a change which fails half way is
   * undone too. Later calls do nothing: what comes back is the value from before the session.
   * A value that cannot be read does not stop the change; dispose then reports it as left changed.
   * Nothing is restored after a lost lease, as the device belongs to someone else.
   */
  protected restoreAtDispose(what: string, read: () => Promise<Restore>, signal?: AbortSignal, throughDriver = false): Promise<void> {
    let registered = this.restores.get(what);
    if (!registered) {
      registered = this.registerRestore(what, read, signal, throughDriver);
      this.restores.set(what, registered);
      // Only a cancelled read rejects: the next change reads again.
      registered.catch(() => this.restores.delete(what));
    }
    return registered;
  }

  private async registerRestore(what: string, read: () => Promise<Restore>, signal: AbortSignal | undefined, throughDriver: boolean): Promise<void> {
    let restore: Restore;
    try {
      restore = await read();
    } catch (e) {
      if (signal?.aborted) throw e;
      const why = e instanceof Error ? e.message : String(e);
      restore = () => Promise.reject(new Error(`left changed: the value from before could not be read (${why})`));
    }
    if (throughDriver) this.driverRestores.push(`restore ${what}`);
    this.cleanup.add(`restore ${what}`, async () => {
      if (this.leaseSignal?.aborted) return;
      if (throughDriver && this.driverGivenUp) throw new Error('left changed: a signal asked to stop before the driver put it back');
      const generation = this.generation;
      try {
        await restore(AbortSignal.timeout(RESTORE_TIMEOUT_MS));
      } catch (e) {
        if (!throughDriver || this.isShutDown()) throw e;
        // The driver can die or hang under a restore: it is replaced, and the restore made again.
        await this.restarting?.catch(() => undefined); // one the failed call began
        if (generation === this.generation) await this.reviveForRestores(e);
        if (generation === this.generation) throw e;
        await restore(AbortSignal.timeout(RESTORE_TIMEOUT_MS));
      }
    });
  }

  /**
   * The restores that go through the on-device driver, run ahead of the rest of the cleanup and
   * before the driver counts as disposed: one that dies under them can still be replaced. Every
   * caller of a release waits for the one run, so none stops the driver under it.
   */
  private restoreThroughDriver(): Promise<Error[]> {
    return (this.restoringThroughDriver ??= this.runEntries(this.driverRestores));
  }

  /** Run the named cleanup entries, the last one registered first. Never throws; returns the errors. */
  private async runEntries(names: readonly string[]): Promise<Error[]> {
    const errors: Error[] = [];
    for (const name of [...names].reverse()) {
      this.runningEntries.add(name);
      await this.cleanup.runOne(name).catch((e: unknown) => {
        const error = new Error(`cleanup ${name}: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
        errors.push(error);
        this.entryErrors.push(error);
      });
      this.runningEntries.delete(name);
    }
    return errors;
  }

  /** Waits for `work`, but no longer than `HURRIED_WAIT_MS` past a second signal. False: it was given up. */
  private async doneInTime(work: Promise<unknown>): Promise<boolean> {
    const { hurried } = this.signals;
    let timer: NodeJS.Timeout | undefined;
    let start = (): void => {};
    const late = new Promise<boolean>((resolve) => { start = () => { timer = setTimeout(resolve, HURRIED_WAIT_MS, false); }; });
    if (hurried.aborted) start();
    else hurried.addEventListener('abort', start, { once: true });
    try {
      return await Promise.race([work.then(() => true), late]);
    } finally {
      clearTimeout(timer);
      hurried.removeEventListener('abort', start);
    }
  }

  /** What a wait given up leaves: what failed, what did not finish, and the restores not tried. */
  private async giveUpOnDriver(): Promise<Error[]> {
    this.driverGivenUp = true;
    const unfinished = [...this.runningEntries].map((name) => new Error(`cleanup ${name}: not finished: a signal asked to stop`));
    // Taken from the stack now, so that nothing else runs one and keeps what it says.
    return [...this.entryErrors, ...unfinished, ...await this.runEntries(this.driverRestores)];
  }

  /** `spawn` for the processes this driver runs: a second signal must leave none of them running. */
  protected ownSpawner(spawn: Spawner): Spawner {
    return (file, args, opts) => {
      const child = spawn(file, args, opts);
      const remove = this.signals.atExit(() => { child.kill('SIGKILL'); });
      void child.exited.then(remove);
      return child;
    };
  }

  /** Ends such a process. After a second signal it gets little time before SIGKILL. */
  protected endOwnProcess(child: ChildHandle, graceMs: number): Promise<boolean> {
    return stopChild(child, { graceMs, hurried: this.signals.hurried });
  }

  /** True when the on-device driver reports the capability. */
  protected hasCapability(name: string): boolean {
    return this.capabilities.has(name);
  }

  /** An app keeps the language it was launched in: those launched after a change are stopped at dispose. */
  protected restoreLanguageOfApps(stop: (appId: string, signal: AbortSignal) => Promise<void>): Promise<void> {
    return this.restoreAtDispose('apps launched in the changed language', async () => {
      const apps = (this.inNewLanguage = new Set<string>());
      return async (signal) => {
        const failed: string[] = [];
        for (const app of apps) await stop(app, signal).catch((e: unknown) => failed.push(`${app}: ${e instanceof Error ? e.message : String(e)}`));
        if (failed.length) throw new Error(failed.join('; '));
      };
    }, undefined, this.driverStopsApps);
  }

  /**
   * Platform reset after the driver stopped: stop `apps` and bring the device to its home screen.
   * Runs with host tools only (adb, simctl); the on-device driver is gone by then.
   */
  protected abstract resetDevice(apps: readonly string[], signal: AbortSignal): Promise<void>;

  /**
   * Throws when `appId` is not an id this driver may launch (malformed, or outside the app lock).
   * Checked before a launch is recorded for reset. The platform's launch checks it again.
   */
  protected abstract assertLaunchable(appId: string): void;

  observe(signal?: AbortSignal): Promise<Observation> {
    return this.observeWith(this.quality, signal);
  }

  observeAtQuality(quality: number, signal?: AbortSignal): Promise<Observation> {
    return this.observeWith(Number.isFinite(quality) ? Math.min(100, Math.max(1, Math.round(quality))) : this.quality, signal);
  }

  private async observeWith(quality: number, signal?: AbortSignal): Promise<Observation> {
    signal = this.withLease(signal);
    const res = await this.read('getScreenshotAndHierarchy', { quality }, { timeoutMs: OBSERVE_TIMEOUT_MS, signal });
    return this.toObservation(res, 'observe');
  }

  /** An observation from a driver's screenshot-and-hierarchy reply; a missing image or hierarchy is an error. */
  private toObservation(res: ScreenshotResponse | undefined, action: string): Observation {
    if (!res?.success) throw new DriverActionError(action, res?.message ?? 'driver reported failure');
    // Never substitute a placeholder image: no screenshot is an error.
    if (!res.screenshot) throw new DriverActionError(action, 'driver returned no screenshot');
    const screenshot = Buffer.from(res.screenshot, 'base64');
    if (screenshot.length === 0) throw new DriverActionError(action, 'driver returned an empty screenshot');
    if (!res.hierarchy) throw new DriverActionError(action, 'driver returned no hierarchy');
    const hierarchy = parseHierarchy(res.hierarchy, this.device.platform);
    return {
      screenshot: new Uint8Array(screenshot),
      hierarchy,
      foregroundApp: res.foregroundApp || this.foregroundFromHierarchy(res.hierarchy),
      takenAt: Date.now(),
      screen: { width: res.screenWidth, height: res.screenHeight },
      ...(res.hierarchyTruncated ? { hierarchyTruncated: true } : {}),
    };
  }

  async waitForStable(opts: WaitForStableOptions = {}): Promise<StableObservation> {
    const leased = this.withLease(opts.signal);
    opts = { ...opts, ...(leased ? { signal: leased } : {}) };
    const generation = this.generation;
    try {
      return await this.settle(opts);
    } catch (e) {
      // Another session's driver refuses at once and goes on refusing, and a caller may only ever wait:
      // ours is restarted here, outside the cap, and the wait made again.
      if (!isRejected(e) || opts.signal?.aborted || this.isShutDown()) throw e;
      await this.restartOnce(opts.signal, generation);
      return this.settle(opts);
    }
  }

  private async settle(opts: WaitForStableOptions): Promise<StableObservation> {
    if (this.capabilities.has(OBSERVE_WHEN_STABLE)) {
      const settled = await this.observeWhenStable(opts);
      if (settled) return settled;
    }
    const started = this.clock.now();
    // No restart from inside the wait: a restart takes up to the readiness
    // timeout and would blow the cap. A dead driver fails the wait instead.
    const result = await pollUntilStable(async (signal, timeoutMs) => {
      const raw = await this.read('getRawScreenshot', { quality: 30 }, { timeoutMs, signal, restart: false });
      if (!raw.success || !raw.screenshot || raw.screenshot.length === 0) {
        throw new DriverActionError('waitForStable', raw.message ?? 'driver returned no screenshot');
      }
      return raw.screenshot;
    }, opts, this.clock);
    const observeStarted = this.clock.now();
    const obs = await this.observe(opts.signal);
    const now = this.clock.now();
    return { ...obs, ...result, observeMs: now - observeStarted, totalMs: now - started };
  }

  /**
   * Settle and observe in one driver call (capability `observe_when_stable`): the driver waits on
   * the device (accessibility idle, then two matching frames compared with a tolerance) and returns
   * the settled frame with the hierarchy. Undefined when the driver turns out not to implement it:
   * the capability is dropped and the caller polls as before.
   */
  private async observeWhenStable(opts: WaitForStableOptions): Promise<StableObservation | undefined> {
    const capMs = Math.max(0, opts.capMs ?? DEFAULT_STABLE_CAP_MS);
    const started = this.clock.now();
    let res: ObserveWhenStableResponse;
    try {
      // The cap, plus time for the frame's encoding and the hierarchy (as long as a plain observe may take).
      res = await this.read('observeWhenStable', { pollMs: Math.max(0, opts.pollMs ?? 0), capMs: Math.max(1, capMs), quality: this.quality }, {
        timeoutMs: capMs + OBSERVE_TIMEOUT_MS, ...(opts.signal ? { signal: opts.signal } : {}), restart: false,
      });
    } catch (e) {
      if ((e as { code?: unknown }).code === 12 /* UNIMPLEMENTED */ && !opts.signal?.aborted) {
        this.capabilities.delete(OBSERVE_WHEN_STABLE);
        return undefined;
      }
      throw e;
    }
    const obs = this.toObservation(res.observation, 'waitForStable');
    const totalMs = this.clock.now() - started;
    return { ...obs, stable: res.stable, waitedMs: res.waitedMs, polls: res.polls, observeMs: Math.max(0, totalMs - res.waitedMs), totalMs };
  }

  /**
   * A launch the caller gave up on may still be running, and one that hangs holds the on-device driver
   * for good. Unless the driver answers, `endApp` and a restart follow, behind the cancelled call; the
   * calls after it wait for both. Nothing is touched once the driver or its lease is gone.
   */
  protected mendAfterAbandonedLaunch(endApp: (signal: AbortSignal) => Promise<void>): void {
    // Every call waits for a mend, so a launch given up on while one runs never reached the driver.
    if (this.mending || this.isShutDown()) return;
    const generation = this.generation;
    const signal = this.lifetime.signal;
    this.mending = (async () => {
      try {
        await this.rpc.call('getDriverInfo', {}, { timeoutMs: 5_000, signal });
        return;
      } catch {
        // Held by the launch, or gone with it.
      }
      if (this.isShutDown()) return;
      // The app first: a new runner could not read a screen held by an app that answers nothing.
      await endApp(signal).catch(() => undefined);
      // A restart that fails is reported by the next call, which finds no driver.
      await this.restartOnce(undefined, generation).catch(() => undefined);
    })().finally(() => { this.mending = null; });
  }

  /** Wait until the driver is mended, or the caller gives up. */
  protected async mended(signal?: AbortSignal): Promise<void> {
    if (this.mending) await unlessAborted(this.mending, signal);
  }

  /** What a failed `launchApp` call ends with. An adapter that can say more, or mend the driver, does. */
  protected async launchError(e: unknown, _appId: string, _signal: AbortSignal | undefined): Promise<unknown> {
    return e;
  }

  async perform(action: DriverAction, signal?: AbortSignal): Promise<PerformResult | void> {
    signal = this.withLease(signal);
    if (signal?.aborted) throw abortError(signal);
    // Recorded before the launch (one that failed half way may still be running), but only once
    // the id is valid and allowed: reset must never touch an app the session could not launch.
    if (action.type === 'launch_app') {
      this.assertLaunchable(action.appId);
      this.launchedApps.add(action.appId);
      this.inNewLanguage?.add(action.appId);
    }
    if (await this.performOnHost(action, signal)) return;
    switch (action.type) {
      case 'tap': {
        assertFinite('tap target', action.target.x, action.target.y);
        const point = round(action.target);
        const repeat = action.repeat ?? 1;
        // One request, so that the driver spaces the taps and a double tap lands as one. An older
        // driver would tap once and say it succeeded: it gets a request for each tap instead.
        if (repeat > 1 && this.capabilities.has(TAP_REPEAT)) await this.write('tap', { point, repeat }, signal);
        else for (let i = 0; i < repeat; i++) await this.write('tap', { point }, signal);
        return;
      }
      case 'long_press':
        assertFinite('long_press target', action.target.x, action.target.y);
        await this.write('longPress', { point: round(action.target), durationMs: action.durationMs ?? 1000 }, signal);
        return;
      case 'input_text': {
        // The driver types a text a second time when characters went missing: a long one needs longer,
        // and so does iOS, which takes seconds for each read of a very deep screen.
        const limit = (this.device.platform === 'ios' ? 60_000 : 30_000) + action.text.length * 50;
        const typed = await this.write('enterText', { value: action.text, shouldEraseText: action.clear ?? false }, signal, limit);
        // Android: no field was seen to hold the text. Not `unseen`, as for a game or a terminal that
        // is how typing goes: a replay would miss every time.
        if (this.device.platform === 'android') return typed.message ? { note: typed.message } : undefined;
        return this.iosNote(typed);
      }
      case 'erase_text':
        return this.iosNote(await this.write('eraseText', action.count !== undefined ? { count: action.count } : {}, signal));
      case 'swipe':
        assertFinite('swipe', action.from.x, action.from.y, action.to.x, action.to.y);
        await this.write('swipe', { startX: Math.round(action.from.x), startY: Math.round(action.from.y), endX: Math.round(action.to.x), endY: Math.round(action.to.y), durationMs: action.durationMs ?? 400 }, signal);
        return;
      case 'drag':
        assertFinite('drag', action.from.x, action.from.y, action.to.x, action.to.y);
        await this.write('drag', { startX: Math.round(action.from.x), startY: Math.round(action.from.y), endX: Math.round(action.to.x), endY: Math.round(action.to.y), durationMs: action.durationMs ?? 800, holdMs: 600 }, signal);
        return;
      case 'pinch':
        assertFinite('pinch', action.center.x, action.center.y, action.scale);
        if (action.scale <= 0) throw new DriverActionError('pinch', `scale must be > 0, got ${action.scale}`);
        await this.write('pinch', { center: round(action.center), scale: action.scale, durationMs: 400 }, signal);
        return;
      case 'back': await this.write('back', {}, signal); return;
      case 'home': await this.write('home', {}, signal); return;
      case 'hide_keyboard': await this.write('hideKeyboard', {}, signal); return;
      case 'press_key': return this.iosNote(await this.write('pressKey', { key: action.key }, signal));
      case 'rotate':
        await this.write('setOrientation', { orientation: action.orientation === 'landscape' ? 'ORIENTATION_LANDSCAPE' : 'ORIENTATION_PORTRAIT' }, signal);
        return;
      case 'deep_link': await this.write('openDeepLink', { url: action.url }, signal); return;
      case 'set_location':
        assertCoordinates(action.lat, action.lon);
        await this.write('setLocation', { latitude: action.lat, longitude: action.lon }, signal);
        return;
      case 'set_appearance':
        await this.write('setAppearance', { appearance: action.mode === 'dark' ? 'APPEARANCE_DARK' : 'APPEARANCE_LIGHT' }, signal);
        return;
      case 'set_locale':
        await this.write('setLocale', { locale: action.locale }, signal);
        return this.device.platform === 'ios' ? { note: IOS_LOCALE_NOTE } : undefined;
      case 'set_permissions':
        await this.write('setPermissions', { packageName: action.appId, permissions: toProtoPermissions(action.permissions) }, signal);
        return;
      case 'launch_app':
        await this.write('launchApp', {
          appUpload: { packageName: action.appId },
          allowAllPermissions: false,
          arguments: toProtoArguments(action.args),
          permissions: toProtoPermissions(action.permissions ?? {}),
          shouldUninstallBeforeLaunch: false,
        }, signal, 60_000).catch(async (e: unknown) => { throw await this.launchError(e, action.appId, signal); });
        return;
      case 'kill_app': await this.write('killApp', { packageName: action.appId }, signal); return;
      case 'set_network':
        throw new DriverActionError('set_network', `network conditions are not supported on ${this.device.platform} ${this.device.kind} devices${this.device.kind === 'simulator' ? " (the iOS simulator uses the host's network)" : ''}`);
      case 'inject_image':
        throw new DriverActionError('inject_image', `image injection is not supported on ${this.device.platform} ${this.device.kind} devices`);
      case 'send_push':
        throw new DriverActionError('send_push', `push notifications are not supported on ${this.device.platform} ${this.device.kind} devices`);
      case 'biometric':
        // Host-only: adapters that support it handle it in performOnHost.
        throw new DriverActionError('biometric', `biometrics are not supported on ${this.device.platform} ${this.device.kind} devices`);
      default: {
        const never: never = action;
        throw new DriverActionError('perform', `unknown action ${JSON.stringify(never)}`);
      }
    }
  }

  /**
   * Read-only RPC. If the driver died, restart it once and retry: reads have
   * no side effects, so replaying them is safe.
   */
  protected async read<M extends RpcMethod>(method: M, req: RpcMap[M][0], opts: { timeoutMs?: number; signal?: AbortSignal; restart?: boolean } = {}): Promise<RpcMap[M][1]> {
    const signal = this.withLease(opts.signal);
    opts = { ...opts, ...(signal ? { signal } : {}) };
    const callOpts = { timeoutMs: opts.timeoutMs, signal };
    await this.mended(signal);
    const generation = this.generation;
    try {
      return await this.rpc.call(method, req, callOpts);
    } catch (e) {
      if (!(isDriverGone(e) || isRejected(e)) || opts.signal?.aborted || opts.restart === false || this.isShutDown()) throw e;
      await this.restartOnce(opts.signal, generation);
      return this.rpc.call(method, req, callOpts);
    }
  }

  /** Whether the cleanup entry of this name puts a device setting back: a forced exit lists those. */
  protected putsBack(name: string): boolean {
    return name.startsWith('restore ');
  }

  /** What is left changed or running where the process exits before the release is over. */
  private whatIsLeft(): string[] {
    const left = this.cleanup.leftOver();
    const said = left.filter(({ name }) => this.putsBack(name)).map(({ name, why }) => `cleanup ${name}: ${why}`);
    // The on-device driver's entry on Android, and on iOS.
    if (left.some(({ name }) => name === 'instrumentation' || name === 'runner')) said.push('the driver on the device may still be running');
    return said.map((line) => `${this.device.id}: ${line}`);
  }

  private async cleanUpForSignal(): Promise<void> {
    this.releasing = true;
    const errors: Error[] = [];
    const limit = this.signals.exitAfterMs;
    // A driver still starting has no release to come: `start` only attaches it to its own failure.
    const started = this.driverEntries.size > 0;
    // Once a release runs the cleanup (`disposed`), this shares that run instead of going beside it.
    if (!this.disposed && this.restoresWaitForDriver()) {
      // Replacing a dead driver takes long, and a second signal ends the process: what needs no
      // driver is released meanwhile.
      const others = (this.releasingWithoutDriver ??= this.runEntries(
        this.cleanup.names().filter((name) => !this.driverEntries.has(name) && !this.driverRestores.includes(name)),
      ));
      // Where the signal ends the process there is no time to replace a driver that dies from here
      // on, so only the restores a release already has under way are waited for: runAll would stop
      // the driver under them.
      const restored = this.reviveForRestores().then(async () => {
        if (this.driverGivenUp) return;
        errors.push(...await (limit === undefined ? this.restoreThroughDriver() : this.restoringThroughDriver) ?? []);
      });
      if (limit === undefined) {
        // A second signal ends this wait too, for a driver that hangs: the rest must still be released.
        if (await this.doneInTime(Promise.all([restored, others]))) errors.push(...await others);
        else errors.push(...await this.giveUpOnDriver());
      } else {
        // Half of the time is left for the cleanup itself.
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([restored, new Promise((r) => { timer = setTimeout(r, limit / 2); })]);
        clearTimeout(timer);
        errors.push(...await others);
      }
    }
    errors.push(...await this.cleanup.runAll());
    // Where the process goes on, a release follows and reports these: once is enough.
    if (limit === undefined && started && !this.signals.hurried.aborted) this.signalErrors.push(...errors);
    else if (errors.length > 0) throw new Error([...new Set(errors)].map((e) => e.message).join('; '));
  }

  /** Whether a restore that release makes goes through the on-device driver, which must then be alive. */
  private restoresWaitForDriver(): boolean {
    return this.restoresNeedDriver || (this.driverStopsApps && !!this.inNewLanguage?.size);
  }

  /**
   * Whether the on-device driver can no longer act on the device, although it may still answer.
   * `failure` is what a restore through it has just failed with.
   */
  protected lostTheDevice(_failure?: unknown): boolean {
    return false;
  }

  /**
   * Replaces a driver that died since the last call, while that is still possible: none is started once
   * dispose has, and the restores it serves would fail. A restart that fails leaves them to report it.
   */
  private async reviveForRestores(failure?: unknown): Promise<void> {
    if (this.leaseSignal?.aborted) return;
    const generation = this.generation;
    if (!this.lostTheDevice(failure)) {
      try {
        await this.rpc.call('getDriverInfo', {}, { timeoutMs: 5_000 });
        return;
      } catch (e) {
        // A driver that no longer answers in time, or another session's on the port, is as much use to
        // the restores as a dead one.
        if (!isDriverGone(e) && !isRejected(e) && (e as { code?: unknown }).code !== 4 /* DEADLINE_EXCEEDED */) return;
      }
    }
    await this.restartOnce(undefined, generation).catch(() => undefined);
  }

  /** A setting the on-device driver puts back, from what it kept: release needs a living driver for it. */
  protected restoreByDriver(what: string, restore: Restore): Promise<void> {
    this.restoresNeedDriver = true;
    return this.restoreAtDispose(what, async () => restore, undefined, true);
  }

  /** True once dispose (or a fatal setup failure) started; nothing may be (re)started after that. */
  protected isShutDown(): boolean {
    return this.disposed || this.lifetime.signal.aborted;
  }

  /** Throws if the driver is shutting down. Call right before creating a process or connection. */
  protected assertAlive(): void {
    if (this.isShutDown()) throw new DriverNotReadyError('aborted', `driver for ${this.device.id} was disposed`);
  }

  /**
   * Restart the on-device driver, at most once at a time: concurrent callers
   * that saw the driver die share one restart. Never restarts after dispose.
   * The restart runs on the driver's lifetime signal; a caller's own signal
   * only stops that caller's wait. `seenGeneration` is the generation the
   * failed call started on: if a restart has completed since, the failure was
   * about the old driver and nothing is restarted.
   */
  protected async restartOnce(signal?: AbortSignal, seenGeneration?: number): Promise<void> {
    this.assertAlive();
    if (seenGeneration !== undefined && seenGeneration !== this.generation && !this.restarting) return;
    if (this.notReplaceable) throw new DriverNotReadyError('aborted', `driver for ${this.device.id} could not be replaced during release`);
    const { hurried } = this.signals;
    if (hurried.aborted) throw new DriverNotReadyError('aborted', `driver for ${this.device.id} is not replaced: a signal asked to stop`);
    this.restarting ??= this.restartDriver(AbortSignal.any([this.lifetime.signal, hurried]))
      .then(() => { this.generation++; }, (e: unknown) => {
        if (this.releasing) this.notReplaceable = true;
        throw e;
      })
      .finally(() => { this.restarting = null; });
    await unlessAborted(this.restarting, signal);
  }

  /**
   * After readiness: ask the driver who it is. It must accept this session's
   * token and report the device this adapter was created for; otherwise the
   * port reaches some other driver (another runner's session, a stale forward).
   */
  protected async verifyDriverIdentity(signal: AbortSignal): Promise<void> {
    let info;
    try {
      info = await this.rpc.call('getDriverInfo', {}, { timeoutMs: 5_000, signal });
    } catch (e) {
      if (signal.aborted) throw e;
      const code = (e as { code?: unknown }).code;
      if (code === 16 /* UNAUTHENTICATED */) {
        throw new DriverNotReadyError('identity_mismatch', 'the driver on this port rejected our session token (it belongs to another session)', { cause: e });
      }
      throw new DriverNotReadyError('grpc_unreachable', `GetDriverInfo failed: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    if (!info.success) throw new DriverNotReadyError('identity_mismatch', `GetDriverInfo reported failure: ${info.message ?? ''}`);
    if (info.deviceId !== this.device.id) {
      throw new DriverNotReadyError('identity_mismatch', `the driver on this port serves device ${JSON.stringify(info.deviceId ?? '')}, expected ${JSON.stringify(this.device.id)}`);
    }
    this.capabilities = new Set(info.capabilities ?? []);
  }

  /**
   * iOS says on a success what the caller should know: that nothing arrived, or that nothing was
   * seen to take it. What an Android driver answers with is not for the caller, except to
   * `input_text` (see `perform`).
   */
  private iosNote(res: { message?: string }): PerformResult | undefined {
    if (this.device.platform !== 'ios' || !res.message) return undefined;
    return { note: res.message, ...(res.message === IOS_UNSEEN_NOTE ? { unseen: true } : {}) };
  }

  /**
   * State-changing RPC. Never replayed: if the driver died mid-action we
   * cannot know whether the tap/text/launch happened, so we restart the
   * driver for the next step and report this action as failed. A refused
   * one did not run, but is not replayed either: a restarted iOS runner
   * leaves the home screen in front, where a tap would land on something else.
   */
  protected async write<M extends RpcMethod>(method: M, req: RpcMap[M][0], signal?: AbortSignal, timeoutMs = 30_000): Promise<RpcMap[M][1]> {
    signal = this.withLease(signal);
    await this.mended(signal);
    const generation = this.generation;
    let res: RpcMap[M][1];
    try {
      res = await this.rpc.call(method, req, { signal, timeoutMs });
    } catch (e) {
      if ((isDriverGone(e) || isRejected(e)) && !signal?.aborted) {
        if (this.isShutDown()) throw new DriverActionError(method, 'driver connection lost: the driver was disposed', { cause: e });
        await this.restartOnce(signal, generation).catch(() => undefined);
        throw new DriverActionError(method, isRejected(e)
          ? 'another session\'s driver answered on this driver\'s port, so the action did not run; the driver was restarted'
          : 'driver connection lost during the action; the driver was restarted but the action was not replayed', { cause: e });
      }
      throw e;
    }
    const ack = res as Ack;
    if (!ack.success) throw new DriverActionError(method, ack.message ?? 'driver reported failure');
    return res;
  }

  /** Android payloads carry a package per node; the most common non-system one is the foreground app. */
  protected foregroundFromHierarchy(payload: string): string {
    try {
      const nodes: unknown = JSON.parse(payload);
      if (!Array.isArray(nodes)) return '';
      const counts = new Map<string, number>();
      for (const n of nodes) {
        const pkg = (n as Record<string, unknown>)['package'];
        if (typeof pkg === 'string' && pkg && pkg !== 'com.android.systemui') counts.set(pkg, (counts.get(pkg) ?? 0) + 1);
      }
      return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
    } catch {
      return '';
    }
  }
}

function round(p: { x: number; y: number }): { x: number; y: number } {
  return { x: Math.round(p.x), y: Math.round(p.y) };
}

/** `launch_app` arguments on the wire. The Android driver matches the type name exactly, and fails on one it does not know. */
export function toProtoArguments(args: Record<string, string> = {}): Record<string, { type: 'String'; value: string }> {
  return Object.fromEntries(Object.entries(args).map(([k, value]) => [k, { type: 'String' as const, value }]));
}

/** The driver protocol's permission values: "allow", "deny" or "unset" (proto/apollo/driver.proto). */
export function toProtoPermissions(perms: Record<string, PermissionState>): Record<string, string> {
  return Object.fromEntries(Object.entries(perms).map(([k, v]) => [k, v === 'grant' ? 'allow' : v === 'unset' ? 'unset' : 'deny']));
}

/** `shared` for every caller; a caller's `signal` only ends that caller's wait. */
async function unlessAborted(shared: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) return shared;
  if (signal.aborted) throw abortError(signal);
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([shared, new Promise<never>((_, reject) => {
      onAbort = () => reject(abortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
    })]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * UNAUTHENTICATED: what answers on the port is another session's driver, which refused our token and
 * ran nothing. Ours is gone from that port.
 */
function isRejected(e: unknown): boolean {
  return (e as { code?: unknown })?.code === 16;
}

export function isDriverGone(e: unknown): boolean {
  const code = (e as { code?: unknown })?.code;
  return typeof code === 'number' && DRIVER_GONE.has(code);
}
