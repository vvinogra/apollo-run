import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AcquireOptions, DeviceFilter, DeviceInfo, DevicePool, Driver, ListOptions, ReleaseOptions } from './types.js';
import { DeviceResetError } from './types.js';
import { sleep, throwIfAborted } from './core/process.js';

export interface DeviceLockOptions {
  /** How often the holder refreshes the lock file's mtime. Default 10 s. */
  heartbeatMs?: number;
  /**
   * Only where the owner's process start time cannot be read (not Linux): a
   * lock whose owner pid is alive but whose heartbeat is older than this is
   * stale (the pid may have been reused). Default 60 s. With a known start
   * time, a live owner with the same start time always holds the lock, even if
   * it missed heartbeats (stopped with SIGSTOP, laptop asleep).
   */
  staleAfterMs?: number;
  /** An unreadable or empty lock file older than this is stale. Default 5 s. */
  unreadableStaleMs?: number;
  /** A `<lock>.takeover` guard older than this is left over from a crash and is removed. Default 10 s. */
  takeoverStaleMs?: number;
}

/**
 * Locks this process holds; removed synchronously on process exit. Signals
 * only reach `exit` if something calls `process.exit` (the CLI's SIGINT
 * handler does; `@apollo-run/security` re-raises signals after killing tracked
 * process groups, which skips `exit`). A lock left by a process that died on a
 * signal is detected as stale (dead pid) and taken over by the next runner.
 */
const heldLocks = new Set<DeviceLock>();
let exitHookInstalled = false;
function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    for (const lock of [...heldLocks]) {
      try { lock.release(); } catch { /* exiting anyway */ }
    }
  });
}

/** The lock file no longer carries our token: another runner took the device. */
export class DeviceLockLostError extends Error {
  constructor(readonly deviceId: string, readonly lockPath: string) {
    super(`device lock for ${deviceId} was lost (${lockPath} was taken over by another runner); stop driving this device`);
    this.name = 'DeviceLockLostError';
  }
}

/**
 * Cross-process device lock: a lock file under the OS temp dir with the
 * owner's pid, process start time and a token. Two runner processes (or
 * shards) therefore never drive the same device.
 *
 * - The lock file is written to a temp file first and `link`ed into place,
 *   which fails if the lock exists. A crash can therefore never leave an
 *   empty or half-written lock behind.
 * - A stale lock (dead owner, reused pid, unreadable for a few seconds) is
 *   taken over only under an exclusive `<lock>.takeover` guard, and only if
 *   the lock still carries the stale token that was judged stale. Without the
 *   guard, two processes could both delete the stale lock and one of them
 *   could delete the other's fresh lock, so both would hold the device.
 * - The owner records its process start time. A live owner with the same
 *   start time always holds the lock; a different start time means the pid
 *   was reused. Only where the start time cannot be read does the heartbeat
 *   (the lock's mtime) decide, after `staleAfterMs`.
 * - Every heartbeat checks that the lock still carries our token. If it does
 *   not (taken over after a missed heartbeat), `lost` aborts with
 *   `DeviceLockLostError` and the lock counts as released: the lease holder
 *   must stop driving the device.
 * - Held locks are released on process exit.
 */
export class DeviceLock {
  private token: string | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
  private lostController = new AbortController();
  readonly path: string;
  private readonly heartbeatMs: number;
  private readonly staleAfterMs: number;
  private readonly unreadableStaleMs: number;
  private readonly takeoverStaleMs: number;

  constructor(readonly deviceId: string, lockDir = defaultLockDir(), opts: DeviceLockOptions = {}) {
    mkdirSync(lockDir, { recursive: true });
    this.path = join(lockDir, `${deviceId.replace(/[^A-Za-z0-9._-]/g, '_')}.lock`);
    this.heartbeatMs = opts.heartbeatMs ?? 10_000;
    this.staleAfterMs = opts.staleAfterMs ?? 60_000;
    this.unreadableStaleMs = opts.unreadableStaleMs ?? 5_000;
    this.takeoverStaleMs = opts.takeoverStaleMs ?? 10_000;
  }

  get held(): boolean { return this.token !== null; }

  /**
   * Aborted (with `DeviceLockLostError`) when a heartbeat or `verify()` finds the
   * lock taken by someone else. A fresh signal for each acquisition.
   */
  get lost(): AbortSignal { return this.lostController.signal; }

  /**
   * Check now that the lock file still carries our token. On loss, stops the
   * heartbeat, aborts `lost` and returns false.
   */
  verify(): boolean {
    if (!this.token) return false;
    const raw = readRaw(this.path);
    const gone = raw === null && ageMs(this.path) === null;
    const other = raw !== null && parseOwner(raw)?.token !== this.token;
    if (!gone && !other) return true;
    const token = this.token;
    this.stopHeartbeat();
    heldLocks.delete(this);
    this.token = null;
    if (token) this.lostController.abort(new DeviceLockLostError(this.deviceId, this.path));
    return false;
  }

  tryAcquire(): boolean {
    if (this.token) return true;
    for (let attempt = 0; attempt < 3; attempt++) {
      const token = randomUUID();
      const owner: LockOwner = {
        pid: process.pid, host: hostname(), token, deviceId: this.deviceId, since: new Date().toISOString(),
        startTime: processStartTime(process.pid), heartbeatMs: this.heartbeatMs,
      };
      const tmp = `${this.path}.${token}.tmp`;
      writeFileSync(tmp, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
      let linked = false;
      try {
        linkSync(tmp, this.path); // atomic: fails with EEXIST if the lock exists
        linked = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      } finally {
        rmSync(tmp, { force: true });
      }
      if (linked) {
        this.token = token;
        if (this.lostController.signal.aborted) this.lostController = new AbortController();
        heldLocks.add(this);
        installExitHook();
        this.startHeartbeat();
        return true;
      }
      if (!this.takeOverIfStale()) return false;
    }
    return false;
  }

  release(): void {
    if (!this.token) return;
    this.stopHeartbeat();
    heldLocks.delete(this);
    const owner = readOwner(this.path);
    if (owner?.token === this.token) rmSync(this.path, { force: true });
    this.token = null;
  }

  private startHeartbeat(): void {
    this.heartbeat = setInterval(() => {
      if (!this.token) return;
      try {
        if (!this.verify()) return;
        const now = new Date();
        utimesSync(this.path, now, now);
      } catch { /* the next beat retries */ }
    }, this.heartbeatMs);
    this.heartbeat.unref();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  /** Remove a stale lock under the takeover guard. Returns true if the caller should retry acquiring. */
  private takeOverIfStale(): boolean {
    const guard = `${this.path}.takeover`;
    const guardToken = randomUUID();
    try {
      writeFileSync(guard, JSON.stringify({ pid: process.pid, host: hostname(), since: new Date().toISOString(), token: guardToken }), { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      // Someone else is taking over. A guard left by a crash is removed after a while,
      // but only the guard judged stale: never one another process created meanwhile.
      const raw = readRaw(guard);
      const age = ageMs(guard);
      if (raw !== null && age !== null && age > this.takeoverStaleMs) removeIfContent(guard, raw);
      return false;
    }
    try {
      // Re-read inside the guard: only the stale token judged here may be deleted.
      const raw = readRaw(this.path);
      if (raw === null) return true; // released meanwhile
      const owner = parseOwner(raw);
      if (!this.isStale(owner)) return false;
      if (readRaw(this.path) !== raw) return false; // replaced since we read it
      rmSync(this.path, { force: true });
      return true;
    } finally {
      removeIfOwned(guard, guardToken);
    }
  }

  private isStale(owner: LockOwner | null): boolean {
    const age = ageMs(this.path);
    if (age === null) return false; // gone; the caller retries
    // Unreadable, empty or foreign content: a crashed legacy writer. Give a live writer a moment.
    if (!owner) return age > this.unreadableStaleMs;
    if (owner.host !== hostname()) return false;
    if (!isAlive(owner.pid)) return true;
    // The pid is alive. Is it still the process that took the lock?
    const startNow = processStartTime(owner.pid);
    if (owner.startTime !== undefined && startNow !== undefined) {
      if (startNow !== owner.startTime) return true; // pid reused
      // Same live process. In this process: held only if a lock object here still owns it.
      if (owner.pid === process.pid) return ![...heldLocks].some((l) => l.token === owner.token);
      // Another live process with the same start time holds it, however old its heartbeat:
      // it may be stopped (SIGSTOP, Ctrl-Z, debugger) or the machine was asleep.
      return false;
    }
    // Start time unknown: fall back to the heartbeat.
    if (owner.pid === process.pid && owner.startTime === processStartTime(process.pid)) {
      return ![...heldLocks].some((l) => l.token === owner.token);
    }
    if (owner.heartbeatMs !== undefined && age > Math.max(this.staleAfterMs, owner.heartbeatMs * 3)) return true;
    return false;
  }
}

/**
 * Move `path` aside atomically, then check what was moved. Removes it if `remove`
 * says so; otherwise puts it back (unless a new file took its place meanwhile).
 */
function moveAsideAndCheck(path: string, remove: (raw: string | null) => boolean): void {
  const aside = `${path}.${randomUUID()}.rm`;
  try {
    renameSync(path, aside);
  } catch {
    return; // already gone
  }
  if (remove(readRaw(aside))) {
    rmSync(aside, { force: true });
    return;
  }
  try {
    linkSync(aside, path); // fails if someone created a new one meanwhile
  } catch { /* a newer file is in place; the one we moved is obsolete */ }
  rmSync(aside, { force: true });
}

/** Remove `path` only if it still has exactly the content judged stale. Internal; exported for tests. */
export function removeIfContent(path: string, raw: string): void {
  moveAsideAndCheck(path, (now) => now === raw);
}

/** Remove a guard only if it carries our token. Internal; exported for tests. */
export function removeIfOwned(path: string, token: string): void {
  moveAsideAndCheck(path, (now) => {
    try {
      return now !== null && (JSON.parse(now) as { token?: unknown }).token === token;
    } catch {
      return false;
    }
  });
}

interface LockOwner { pid: number; host: string; token: string; deviceId?: string; since?: string; startTime?: string; heartbeatMs?: number }

function readRaw(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function parseOwner(raw: string): LockOwner | null {
  try {
    const o = JSON.parse(raw) as Partial<LockOwner>;
    return typeof o.pid === 'number' && typeof o.token === 'string' && typeof o.host === 'string' ? (o as LockOwner) : null;
  } catch {
    return null;
  }
}

function readOwner(path: string): LockOwner | null {
  const raw = readRaw(path);
  return raw === null ? null : parseOwner(raw);
}

function ageMs(path: string): number | null {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Process start time where the OS exposes it cheaply (Linux `/proc`), so a
 * reused pid is told apart from the original owner. Elsewhere the heartbeat
 * covers pid reuse.
 */
export function processStartTime(pid: number): string | undefined {
  if (process.platform !== 'linux') return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Field 22 (starttime); the command name in field 2 may contain spaces and parens.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return fields[19];
  } catch {
    return undefined;
  }
}

export function defaultLockDir(): string {
  return join(tmpdir(), 'apollo-device-locks');
}

export interface LocalDevicePoolOptions {
  discover: (signal?: AbortSignal, opts?: ListOptions) => Promise<DeviceInfo[]>;
  /**
   * Create the driver for a leased device. `lease.signal` aborts (with
   * `DeviceLockLostError`) if the device lock is lost, e.g. taken over after
   * this process was stopped; the driver must then stop driving the device
   * (the built-in drivers take it as `leaseSignal`).
   */
  createDriver: (device: DeviceInfo, signal: AbortSignal | undefined, lease: DeviceLease) => Promise<Driver>;
  lockDir?: string;
  /**
   * How often a waiting acquire re-checks for a device freed by another process. Default 500 ms.
   * A device released in this process is handed to the oldest waiting acquire at once.
   */
  pollMs?: number;
  /**
   * How long to wait for a matching device that is still booting or offline
   * before giving up. Devices that are unauthorized or shut down fail at once.
   * Default 120 s.
   */
  notReadyTimeoutMs?: number;
  /** Options for the per-device lock files. */
  lock?: DeviceLockOptions;
  /**
   * How long `releaseAll` waits for drivers still being created (their `signal` is aborted at
   * shutdown) to finish and give their device back. Default 5 s.
   */
  closeTimeoutMs?: number;
}

/** A device lease handed to `createDriver`. */
export interface DeviceLease {
  readonly deviceId: string;
  /** Aborted with `DeviceLockLostError` when the cross-process lock is lost. */
  readonly signal: AbortSignal;
}

/** Device states the pool waits for; every other non-ready state fails acquire at once. */
const TRANSIENT_STATES: ReadonlySet<NonNullable<DeviceInfo['state']>> = new Set<NonNullable<DeviceInfo['state']>>(['booting', 'offline']);

/**
 * Device states an acquire leases (`ready`, also for a device with no state) or waits for
 * (TRANSIENT_STATES, from which it is derived). A device in any other state (shut down,
 * unauthorized, needs action, unsupported) fails an acquire at once, so it is no device to plan a
 * run on, nor an alternative to a busy one.
 */
export const LEASABLE_STATES: ReadonlySet<NonNullable<DeviceInfo['state']>> = new Set<NonNullable<DeviceInfo['state']>>(['ready', ...TRANSIENT_STATES]);

/** Whether an acquire would lease `device` or wait for it (LEASABLE_STATES); quarantine is not looked at (see usableDevices). */
export function leasable(device: Pick<DeviceInfo, 'state'>): boolean {
  return LEASABLE_STATES.has(device.state ?? 'ready');
}

/**
 * The devices of `devices` an acquire of `pool` would lease or wait for: `leasable` ones the pool
 * has not quarantined (a device whose reset failed is never leased again by that pool).
 */
export function usableDevices<D extends Pick<DeviceInfo, 'id' | 'state'>>(devices: readonly D[], pool: Pick<DevicePool, 'quarantinedDevices'>): D[] {
  const quarantined = pool.quarantinedDevices?.();
  return devices.filter((d) => leasable(d) && !quarantined?.has(d.id));
}

/**
 * `d` as a user is told of it. A device that a run would lease or wait for is `needs_action`, with
 * why, when its adb server counts as remote (`remoteAdbHost`) or was found to be tunneled
 * (`adbTunneled`). Only for telling: the pool still leases it, as a remote name may reach this
 * computer, and a run's own listing does not look for a tunnel.
 */
export function shownDevice(d: DeviceInfo): DeviceInfo {
  if ((d.remoteAdbHost === undefined && !d.adbTunneled) || !leasable(d)) return d;
  const stateReason = d.remoteAdbHost !== undefined
    ? `adb's server counts as on another computer (${d.remoteAdbHost}): if it is one, Android tests cannot drive or record this device, since \`adb forward\` opens ` +
      'the driver\'s port there. Run apollo-run on that computer; if the server is on this one, name it `localhost`.'
    : 'adb\'s server seems to be reached through a tunnel or a forwarded port: Android tests cannot drive or record this device, since `adb forward` opens ' +
      'the driver\'s port where the server runs. Run apollo-run there.';
  return { ...d, state: 'needs_action', stateReason };
}

/**
 * The devices of `devices` a choice is made from: those not behind an adb server on another
 * computer, or all of them when there is no other. Give it the ones an acquire would lease or wait
 * for (`usableDevices`, or a leased one).
 */
export function preferNear<D extends Pick<DeviceInfo, 'remoteAdbHost'>>(devices: readonly D[]): readonly D[] {
  const near = devices.filter((d) => d.remoteAdbHost === undefined);
  return near.length > 0 ? near : devices;
}

function notReadyReason(d: DeviceInfo): string {
  switch (d.state) {
    case 'unauthorized': return `${d.id} is unauthorized (${d.stateReason ?? (d.platform === 'ios' ? 'unlock the device and tap Trust' : 'accept the USB debugging prompt on the device')})`;
    case 'shutdown': return `${d.id} is shut down (boot it first, e.g. xcrun simctl boot ${d.id})`;
    case 'booting': return `${d.id} is still booting`;
    case 'offline': return `${d.id} is offline${d.stateReason ? ` (${d.stateReason})` : ''}`;
    case 'needs_action': return `${d.id} needs action${d.stateReason ? `: ${d.stateReason}` : ''}`;
    case 'unsupported': return `${d.id} is not supported${d.stateReason ? ` (${d.stateReason})` : ''}`;
    default: return `${d.id} is ${String(d.state)}`;
  }
}

/**
 * Device pool with per-device leases: at most one test per device at a time,
 * across processes, and the lease is released whatever way the test ends
 * (use `withDevice`, or call `release` in a finally).
 *
 * Single-use: after `releaseAll` the pool stays closed and every acquire fails with
 * `PoolClosedError`; create a new pool to lease devices again.
 */
export class LocalDevicePool implements DevicePool {
  private readonly leases = new Map<string, { lock: DeviceLock; driver?: Driver }>();
  /** Devices whose reset failed (appolo-gmd.2): never leased again by this pool. */
  private readonly quarantined = new Map<string, string>();
  private readonly byDriver = new Map<Driver, string>();
  /** Acquires waiting for a device, oldest first. */
  private readonly waiters: Waiter[] = [];
  /** Devices freed in this process and held for the waiter they were handed to. */
  private readonly reserved = new Map<string, Waiter>();
  /** The discover() call in flight, shared by every acquire that needs a device list now. */
  /** Set by releaseAll (shutdown): no more leases or handoffs. */
  private closing = false;
  /** Aborted by releaseAll: cancels drivers still being created. */
  private readonly shutdown = new AbortController();
  /** Releases under way; releaseAll waits for them too. */
  private readonly releases = new Set<Promise<void>>();
  /** Driver creations in flight; releaseAll waits for them (bounded by closeTimeoutMs). */
  private readonly creating = new Set<Promise<unknown>>();
  private discovering: { promise: Promise<DeviceInfo[]>; controller: AbortController; users: number } | undefined;

  constructor(private readonly opts: LocalDevicePoolOptions) {}

  list(signal?: AbortSignal, opts?: ListOptions): Promise<DeviceInfo[]> {
    return this.opts.discover(signal, opts);
  }

  /** Devices this process currently leases. */
  leased(): string[] { return [...this.leases.keys()]; }

  /** The lease signal of a driver from this pool: aborted if its device lock was lost. */
  leaseSignal(driver: Driver): AbortSignal | undefined {
    const id = this.byDriver.get(driver);
    return id === undefined ? undefined : this.leases.get(id)?.lock.lost;
  }

  /**
   * Lease a matching device. When none is free, the acquire waits in a FIFO queue: a device
   * released in this process goes to the oldest waiting acquire it matches (a later acquire,
   * also one from the worker that just released it, cannot take it first); devices released by
   * other processes are found by polling (`pollMs`). Waiting acquires share one discover() call.
   */
  async acquire(filter: DeviceFilter, signal?: AbortSignal, opts: AcquireOptions = {}): Promise<Driver> {
    return this.acquireExcept(filter, signal, new Set(), opts);
  }

  /**
   * `acquire`, ignoring the devices in `exclude` (those an `acquireMany` already leased), so the
   * not-ready timeout sees only devices that could still become available to this acquire.
   */
  private async acquireExcept(filter: DeviceFilter, signal: AbortSignal | undefined, exclude: ReadonlySet<string>, opts: AcquireOptions = {}): Promise<Driver> {
    let notReadySince: number | null = null;
    const notReadyTimeoutMs = this.opts.notReadyTimeoutMs ?? 120_000;
    let waiter: Waiter | undefined;
    let leasedId: string | undefined;
    try {
      for (;;) {
        throwIfAborted(signal);
        this.throwIfClosing();
        const devices = (await this.discover(signal)).filter((d) => matches(d, filter) && !exclude.has(d.id));
        this.throwIfClosing();
        if (filter.id && devices.length === 0) throw new Error(`device ${filter.id} not found`);
        if (filter.ids && devices.length === 0) throw new Error(`none of the devices ${filter.ids.join(', ')} is connected${filter.platform ? ` as an ${filter.platform} device` : ''}`);
        // A device behind an adb server on another computer is likely out of reach: it is taken only
        // when no other matching device can be leased, now or once that one is free.
        const near = devices.filter((d) => d.remoteAdbHost === undefined && leasable(d) && !this.quarantined.has(d.id));
        const candidates = near.length > 0 ? near : devices;
        const usable = candidates.filter((d) => (d.state ?? 'ready') === 'ready' && !this.quarantined.has(d.id));
        if (usable.length === 0 && devices.length > 0 && devices.every((d) => this.quarantined.has(d.id))) {
          throw new DeviceResetError(devices.map((d) => d.id).join(', '), `not leased again: ${devices.map((d) => this.quarantined.get(d.id)).join('; ')}`);
        }
        if (devices.length === 0) throw new Error(`no ${filter.platform ?? 'matching'} device connected`);
        if (usable.length === 0) {
          // Waiting only makes sense for a device that may become ready by itself.
          const reasons = candidates.map(notReadyReason).join('; ');
          if (!candidates.some((d) => d.state !== undefined && TRANSIENT_STATES.has(d.state))) {
            throw new Error(`no usable ${filter.platform ?? 'matching'} device: ${reasons}`);
          }
          notReadySince ??= Date.now();
          if (Date.now() - notReadySince >= notReadyTimeoutMs) {
            throw new Error(`no ${filter.platform ?? 'matching'} device became ready within ${Math.round(notReadyTimeoutMs / 1000)}s: ${reasons}`);
          }
        } else {
          notReadySince = null;
        }
        // The device handed to this acquire first, then the others in discovery order.
        const mine = waiter?.reservation;
        const ordered = mine === undefined ? usable : [...usable.filter((d) => d.id === mine), ...usable.filter((d) => d.id !== mine)];
        for (const device of ordered) {
          if (this.leases.has(device.id)) continue;
          const holder = this.reserved.get(device.id);
          if (holder && holder !== waiter) continue;
          const lock = new DeviceLock(device.id, this.opts.lockDir, this.opts.lock);
          if (!lock.tryAcquire()) continue;
          const lease: { lock: DeviceLock; driver?: Driver } = { lock };
          this.leases.set(device.id, lease);
          leasedId = device.id;
          if (waiter) {
            // This acquire stops waiting before it creates the driver (which can take minutes), so
            // a device freed meanwhile goes to the next waiter, and one handed to it is passed on.
            this.dequeue(waiter);
            const handed = this.unreserve(waiter);
            if (handed !== undefined && handed !== device.id && !this.leases.has(handed)) this.handOff(handed);
            waiter = undefined;
          }
          const creation = this.createLeased(device, lease, signal, opts.startSignal);
          this.creating.add(creation);
          try {
            return await creation;
          } catch (e) {
            leasedId = undefined;
            throw e;
          } finally {
            this.creating.delete(creation);
          }
        }
        if (waiter) {
          // The device handed to this acquire could not be taken (not ready, missing from a stale
          // device list, or locked by another process): pass it on to a later waiter at once.
          const handed = this.unreserve(waiter);
          if (handed !== undefined && !this.leases.has(handed)) this.handOff(handed, waiter);
        }
        waiter ??= this.enqueue(filter);
        await this.waitForRelease(waiter, signal);
      }
    } finally {
      if (waiter) {
        this.dequeue(waiter);
        // A device handed to this acquire that it did not take goes to the next waiter.
        const handed = this.unreserve(waiter);
        if (handed !== undefined && handed !== leasedId && !this.leases.has(handed)) this.handOff(handed);
      }
    }
  }

  /**
   * Create the driver for a device this acquire just leased. Creation is cancelled when the
   * caller's signal (with `startSignal`, what it returns instead) or the pool's shutdown aborts;
   * on failure or shutdown the device and its lock are freed before this rejects (with
   * `PoolClosedError` if the pool shut down meanwhile).
   */
  private async createLeased(device: DeviceInfo, lease: { lock: DeviceLock; driver?: Driver }, signal?: AbortSignal, startSignal?: AcquireOptions['startSignal']): Promise<Driver> {
    let driver: Driver;
    try {
      const bound = startSignal ? startSignal(device) : signal;
      const createSignal = bound ? AbortSignal.any([bound, this.shutdown.signal]) : this.shutdown.signal;
      driver = await this.opts.createDriver(device, createSignal, { deviceId: device.id, signal: lease.lock.lost });
    } catch (e) {
      this.free(device.id);
      throw this.closing ? new PoolClosedError() : e;
    }
    lease.driver = driver;
    this.byDriver.set(driver, device.id);
    if (this.closing) {
      // The pool shut down while the driver was being created: give the device back. A dispose
      // error must not hide why this acquire failed (release frees the lease either way).
      try { await this.release(driver); } catch { /* the device is freed regardless */ }
      throw new PoolClosedError();
    }
    return driver;
  }

  /**
   * Give a device back. With `reset`, the driver resets the device after it stops (appolo-gmd.2);
   * if that fails the device is quarantined: this pool never leases it again, and the release
   * rejects with `DeviceResetError`. The lock is released either way.
   */
  async release(driver: Driver, opts: ReleaseOptions = {}): Promise<void> {
    const id = this.byDriver.get(driver);
    if (id === undefined) return;
    this.byDriver.delete(driver);
    const released = this.disposeLeased(driver, id, opts);
    this.releases.add(released);
    try {
      await released;
    } finally {
      this.releases.delete(released);
    }
  }

  private async disposeLeased(driver: Driver, id: string, opts: ReleaseOptions): Promise<void> {
    try {
      await driver.dispose(opts.reset ? { reset: true } : undefined);
    } catch (e) {
      // Only a failed reset leaves the device dirty; a cleanup error alone does not.
      if (e instanceof DeviceResetError) this.quarantined.set(id, e.message);
      throw e;
    } finally {
      this.free(id);
    }
  }

  /** Devices this pool will not lease again because their reset failed, with the reason. */
  quarantinedDevices(): ReadonlyMap<string, string> { return this.quarantined; }

  /**
   * Lease one device per filter, all or none; drivers come back in filter order (for the roles of
   * a multi-device test).
   *
   * 1. Checks the connected devices once: it fails at once when they cannot cover every filter,
   *    each device counted once (`needs 2 android devices, 1 connected`). Devices that are booting
   *    or offline count, since `acquire` waits for them.
   * 2. Leases the most constrained filters first (with an `id`, then a `platform`, then the rest),
   *    each through `acquire` and its FIFO queue, so a filter without a platform cannot take the
   *    only device another filter of the same call can use.
   * 3. Calls run one at a time in this pool, so two of them never each hold part of what the
   *    other needs while waiting (no hold-and-wait); single `acquire`s never hold while they wait.
   * 4. On any failure or abort, the devices already leased are released (every one, even if a
   *    release throws) before it rejects with the original error.
   *
   * One call waiting (say for a busy iOS pair) also holds up later calls that need other devices.
   * The wait is bounded by `signal` and, for devices that stay booting or offline, by
   * `notReadyTimeoutMs`. Across processes the lock files still give one test
   * per device, but two processes each leasing part of one set can wait for each other until a
   * signal stops them: run one multi-device process per set of devices.
   */
  async acquireMany(filters: readonly DeviceFilter[], signal?: AbortSignal): Promise<Driver[]> {
    throwIfAborted(signal);
    this.throwIfClosing();
    if (filters.length === 0) return [];
    const previous = this.multiTail;
    let done!: () => void;
    const mine = new Promise<void>((r) => { done = r; });
    this.multiTail = previous.then(() => mine);
    const leased = new Map<number, Driver>();
    try {
      await untilAborted(previous, signal);
      this.throwIfClosing();
      const devices = await this.discover(signal);
      const missing = coverageProblem(devices, filters);
      if (missing) throw new Error(`cannot lease ${filters.length} devices at once: ${missing}`);
      const order = filters.map((f, i) => ({ f, i })).sort((a, b) => rank(a.f) - rank(b.f) || a.i - b.i);
      const taken = new Set<string>();
      for (const { f, i } of order) {
        const driver = await this.acquireExcept(f, signal, taken);
        leased.set(i, driver);
        taken.add(this.byDriver.get(driver) ?? driver.device.id);
      }
      return filters.map((_, i) => leased.get(i)!);
    } catch (err) {
      await Promise.allSettled([...leased.values()].map((d) => this.release(d)));
      throw err;
    } finally {
      done();
    }
  }

  /** The end of the chain of `acquireMany` calls: each waits for the one before it. */
  private multiTail: Promise<void> = Promise.resolve();

  /** Lease a device for the duration of `fn`; released on success, throw or abort. */
  async withDevice<T>(filter: DeviceFilter, fn: (driver: Driver) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const driver = await this.acquire(filter, signal);
    try {
      return await fn(driver);
    } finally {
      await this.release(driver);
    }
  }

  /**
   * Shut the pool down: release every lease, and wait for the releases already under way. From then
   * on, waiting and new acquires fail with
   * `PoolClosedError`, and freed devices are not handed to anyone. Drivers still being created
   * are cancelled (their signal aborts) and awaited, up to `closeTimeoutMs`, so they give their
   * device and lock back before this returns. The pool cannot be reopened.
   */
  async releaseAll(): Promise<void> {
    this.closing = true;
    this.shutdown.abort(new PoolClosedError());
    for (const w of [...this.waiters]) w.wake();
    const inFlight = Promise.allSettled([...this.creating]);
    let timer: NodeJS.Timeout | undefined;
    const cap = new Promise<void>((r) => { timer = setTimeout(r, this.opts.closeTimeoutMs ?? 5_000); });
    try {
      await Promise.all([
        Promise.allSettled([...this.releases]), // taken before the releases below add to it
        Promise.allSettled([...this.byDriver.keys()].map((d) => this.release(d))),
        Promise.race([inFlight, cap]),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private free(id: string): void {
    this.leases.get(id)?.lock.release();
    this.leases.delete(id);
    this.handOff(id);
  }

  /**
   * Hand the free device `id` to the oldest waiting acquire that matches it and holds none yet;
   * with `after`, only to one queued behind `after` (so a device nobody can take is passed down
   * the queue once, not back and forth).
   */
  private handOff(id: string, after?: Waiter): void {
    if (this.closing || this.reserved.has(id) || this.quarantined.has(id)) return;
    const from = after === undefined ? 0 : this.waiters.indexOf(after) + 1;
    const w = this.waiters.slice(from).find((x) => x.reservation === undefined && x.matches(id));
    if (!w) return;
    w.reservation = id;
    this.reserved.set(id, w);
    w.wake();
  }

  /** Drop the device held for `w`; returns its id. */
  private unreserve(w: Waiter): string | undefined {
    const id = w.reservation;
    if (id === undefined) return undefined;
    w.reservation = undefined;
    if (this.reserved.get(id) === w) this.reserved.delete(id);
    return id;
  }

  private dequeue(w: Waiter): void {
    const i = this.waiters.indexOf(w);
    if (i >= 0) this.waiters.splice(i, 1);
  }

  private throwIfClosing(): void {
    if (this.closing) throw new PoolClosedError();
  }

  private enqueue(filter: DeviceFilter): Waiter {
    const w: Waiter = {
      wake: () => undefined,
      // Known devices are matched by their last discovered info; an id never seen matches by filter id only.
      matches: (id) => {
        const d = this.lastSeen.get(id);
        return d ? matches(d, filter) : !filter.platform && (!filter.id || filter.id === id) && (!filter.ids || filter.ids.includes(id));
      },
    };
    this.waiters.push(w);
    return w;
  }

  /** The last discovered info per device id, so a freed device can be matched to a waiter's filter. */
  private readonly lastSeen = new Map<string, DeviceInfo>();

  /**
   * `opts.discover`, shared: an acquire joins the call in flight if there is one. The call is
   * aborted only when every acquire waiting on it was aborted.
   */
  private discover(signal?: AbortSignal): Promise<DeviceInfo[]> {
    throwIfAborted(signal);
    let shared = this.discovering;
    if (!shared) {
      const controller = new AbortController();
      const promise = this.opts.discover(controller.signal).then((list) => {
        for (const d of list) this.lastSeen.set(d.id, d);
        return list;
      });
      const entry = { promise, controller, users: 0 };
      const clear = (): void => { if (this.discovering === entry) this.discovering = undefined; };
      promise.then(clear, clear);
      this.discovering = shared = entry;
    }
    const entry = shared;
    entry.users++;
    return new Promise<DeviceInfo[]>((resolve, reject) => {
      let left = false;
      const leave = (): void => {
        if (left) return;
        left = true;
        entry.users--;
        signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        leave();
        if (entry.users === 0) {
          if (this.discovering === entry) this.discovering = undefined;
          entry.controller.abort(signal?.reason);
        }
        try { throwIfAborted(signal); } catch (e) { reject(e); }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (list) => { leave(); resolve(list); },
        (e: unknown) => { leave(); reject(e); },
      );
    });
  }

  private async waitForRelease(waiter: Waiter, signal?: AbortSignal): Promise<void> {
    const woken = new Promise<void>((r) => { waiter.wake = r; });
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([woken, sleep(this.opts.pollMs ?? 500, controller.signal).catch(() => undefined)]);
    } finally {
      waiter.wake = () => undefined;
      signal?.removeEventListener('abort', onAbort);
      controller.abort();
    }
    throwIfAborted(signal);
  }
}

/** An acquire on a pool that is shutting down (`releaseAll` was called). */
export class PoolClosedError extends Error {
  constructor() {
    super('device pool is shutting down (all devices are being released)');
    this.name = 'PoolClosedError';
  }
}

/** An acquire waiting for a device. */
interface Waiter {
  /** Ends the current wait (a device was handed to it). */
  wake: () => void;
  /** Whether the device `id` matches this acquire's filter. */
  matches: (id: string) => boolean;
  /** The device handed to this acquire, held for it until it tries it. */
  reservation?: string;
}

/** `promise`, or a rejection with the signal's reason as soon as `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => { try { throwIfAborted(signal); } catch (e) { reject(e); } };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e: unknown) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/** How constrained a filter is, for leasing order: an id, then a platform, then anything. */
function rank(f: DeviceFilter): number {
  return f.id ? 0 : (f.ids ? 2 : 4) - (f.platform ? 1 : 0);
}

/**
 * Why the connected devices cannot give every filter its own device (undefined when they can),
 * counting only the devices an acquire leases or waits for (leasable): not a shut-down,
 * unauthorized, needs-action or unsupported one.
 */
function coverageProblem(devices: readonly DeviceInfo[], filters: readonly DeviceFilter[]): string | undefined {
  const usable = devices.filter(leasable);
  // Bipartite matching (augmenting paths): filters are few, so this is cheap.
  const owner = new Map<string, number>();
  const assign = (fi: number, seen: Set<string>): boolean => {
    for (const d of usable) {
      if (!matches(d, filters[fi]!) || seen.has(d.id)) continue;
      seen.add(d.id);
      const other = owner.get(d.id);
      if (other === undefined || assign(other, seen)) {
        owner.set(d.id, fi);
        return true;
      }
    }
    return false;
  };
  if (filters.every((_, fi) => assign(fi, new Set()))) return undefined;
  const label = (f: DeviceFilter): string => (f.id ? `device ${f.id}` : f.ids ? `${f.platform ?? 'any'} device of ${f.ids.join(', ')}` : `${f.platform ?? 'any'} device`);
  const wanted = new Map<string, { need: number; have: number }>();
  for (const f of filters) {
    const key = label(f);
    const entry = wanted.get(key) ?? { need: 0, have: usable.filter((d) => matches(d, f)).length };
    // (A filter's devices are counted once per label, so `have` can be shared by several roles.)
    entry.need++;
    wanted.set(key, entry);
  }
  const short = [...wanted].filter(([, w]) => w.need > w.have);
  const parts = (short.length ? short : [...wanted]).map(([k, w]) => `needs ${w.need} ${k}${w.need > 1 ? 's' : ''}, ${w.have} usable connected`);
  return `${parts.join('; ')} (${usable.length} usable device${usable.length === 1 ? '' : 's'} connected in all)`;
}

function matches(d: DeviceInfo, f: DeviceFilter): boolean {
  return (!f.platform || d.platform === f.platform) && (!f.id || d.id === f.id) && (!f.ids || f.ids.includes(d.id));
}
