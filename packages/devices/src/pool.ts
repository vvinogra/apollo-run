import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeviceFilter, DeviceInfo, DevicePool, Driver } from './types.js';
import { sleep, throwIfAborted } from './core/process.js';

export interface DeviceLockOptions {
  /** How often the holder refreshes the lock file's mtime. Default 10 s. */
  heartbeatMs?: number;
  /**
   * A lock whose owner pid is alive but whose heartbeat is older than this is
   * stale (the pid was reused by another process). Default 60 s.
   */
  staleAfterMs?: number;
  /** An unreadable or empty lock file older than this is stale. Default 5 s. */
  unreadableStaleMs?: number;
  /** A `<lock>.takeover` guard older than this is left over from a crash and is removed. Default 10 s. */
  takeoverStaleMs?: number;
}

/** Locks this process holds; removed synchronously on process exit (Ctrl-C included). */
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

/**
 * Cross-process device lock: a lock file under the OS temp dir with the
 * owner's pid, process start time and a token. Two runner processes (or
 * shards) therefore never drive the same device. Idea from artemis'
 * DeviceExecutionLock.
 *
 * - The lock file is written to a temp file first and `link`ed into place,
 *   which fails if the lock exists. A crash can therefore never leave an
 *   empty or half-written lock behind.
 * - A stale lock (dead owner, reused pid, unreadable for a few seconds) is
 *   taken over only under an exclusive `<lock>.takeover` guard, and only if
 *   the lock still carries the stale token that was judged stale. Without the
 *   guard, two processes could both delete the stale lock and one of them
 *   could delete the other's fresh lock, so both would hold the device.
 * - The holder refreshes the lock's mtime as a heartbeat and records its
 *   process start time, so a reused pid does not keep the lock alive.
 * - Held locks are released on process exit.
 */
export class DeviceLock {
  private token: string | null = null;
  private heartbeat: NodeJS.Timeout | null = null;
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
        if (readOwner(this.path)?.token !== this.token) return;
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
    try {
      writeFileSync(guard, JSON.stringify({ pid: process.pid, host: hostname(), since: new Date().toISOString() }), { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      // Someone else is taking over. A guard left by a crash is removed after a while.
      const age = ageMs(guard);
      if (age !== null && age > this.takeoverStaleMs) rmSync(guard, { force: true });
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
      rmSync(guard, { force: true });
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
    if (owner.startTime !== undefined) {
      const now = processStartTime(owner.pid);
      if (now !== undefined && now !== owner.startTime) return true;
    }
    if (owner.pid === process.pid && owner.startTime === processStartTime(process.pid)) {
      // This process: held only if a lock object here still owns it.
      return ![...heldLocks].some((l) => l.token === owner.token);
    }
    if (owner.heartbeatMs !== undefined && age > Math.max(this.staleAfterMs, owner.heartbeatMs * 3)) return true;
    return false;
  }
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
  return join(tmpdir(), 'appolo-device-locks');
}

export interface LocalDevicePoolOptions {
  discover: (signal?: AbortSignal) => Promise<DeviceInfo[]>;
  createDriver: (device: DeviceInfo, signal?: AbortSignal) => Promise<Driver>;
  lockDir?: string;
  /** How often to re-check for a free device while waiting. Default 500 ms. */
  pollMs?: number;
  /**
   * How long to wait for a matching device that is still booting or offline
   * before giving up. Devices that are unauthorized or shut down fail at once.
   * Default 120 s.
   */
  notReadyTimeoutMs?: number;
  /** Options for the per-device lock files. */
  lock?: DeviceLockOptions;
}

/** Device states the pool waits for; every other non-ready state fails acquire at once. */
const TRANSIENT_STATES = new Set<DeviceInfo['state']>(['booting', 'offline']);

function notReadyReason(d: DeviceInfo): string {
  switch (d.state) {
    case 'unauthorized': return `${d.id} is unauthorized (accept the USB debugging prompt on the device)`;
    case 'shutdown': return `${d.id} is shut down (boot it first, e.g. xcrun simctl boot ${d.id})`;
    case 'booting': return `${d.id} is still booting`;
    case 'offline': return `${d.id} is offline`;
    default: return `${d.id} is ${String(d.state)}`;
  }
}

/**
 * Device pool with per-device leases: at most one test per device at a time,
 * across processes, and the lease is released whatever way the test ends
 * (use `withDevice`, or call `release` in a finally).
 */
export class LocalDevicePool implements DevicePool {
  private readonly leases = new Map<string, { lock: DeviceLock; driver?: Driver }>();
  private readonly byDriver = new Map<Driver, string>();
  private readonly waiters = new Set<() => void>();

  constructor(private readonly opts: LocalDevicePoolOptions) {}

  list(signal?: AbortSignal): Promise<DeviceInfo[]> {
    return this.opts.discover(signal);
  }

  /** Devices this process currently leases. */
  leased(): string[] { return [...this.leases.keys()]; }

  async acquire(filter: DeviceFilter, signal?: AbortSignal): Promise<Driver> {
    let notReadySince: number | null = null;
    const notReadyTimeoutMs = this.opts.notReadyTimeoutMs ?? 120_000;
    for (;;) {
      throwIfAborted(signal);
      const devices = (await this.opts.discover(signal)).filter((d) => matches(d, filter));
      if (filter.id && devices.length === 0) throw new Error(`device ${filter.id} not found`);
      const usable = devices.filter((d) => (d.state ?? 'ready') === 'ready');
      if (devices.length === 0) throw new Error(`no ${filter.platform ?? 'matching'} device connected`);
      if (usable.length === 0) {
        // Waiting only makes sense for a device that may become ready by itself.
        const reasons = devices.map(notReadyReason).join('; ');
        if (!devices.some((d) => TRANSIENT_STATES.has(d.state))) {
          throw new Error(`no usable ${filter.platform ?? 'matching'} device: ${reasons}`);
        }
        notReadySince ??= Date.now();
        if (Date.now() - notReadySince >= notReadyTimeoutMs) {
          throw new Error(`no ${filter.platform ?? 'matching'} device became ready within ${Math.round(notReadyTimeoutMs / 1000)}s: ${reasons}`);
        }
      } else {
        notReadySince = null;
      }
      for (const device of usable) {
        if (this.leases.has(device.id)) continue;
        const lock = new DeviceLock(device.id, this.opts.lockDir, this.opts.lock);
        if (!lock.tryAcquire()) continue;
        const lease: { lock: DeviceLock; driver?: Driver } = { lock };
        this.leases.set(device.id, lease);
        try {
          const driver = await this.opts.createDriver(device, signal);
          lease.driver = driver;
          this.byDriver.set(driver, device.id);
          return driver;
        } catch (e) {
          this.free(device.id);
          throw e;
        }
      }
      await this.waitForRelease(signal);
    }
  }

  async release(driver: Driver): Promise<void> {
    const id = this.byDriver.get(driver);
    if (id === undefined) return;
    this.byDriver.delete(driver);
    try {
      await driver.dispose();
    } finally {
      this.free(id);
    }
  }

  /** Lease a device for the duration of `fn`; released on success, throw or abort. */
  async withDevice<T>(filter: DeviceFilter, fn: (driver: Driver) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const driver = await this.acquire(filter, signal);
    try {
      return await fn(driver);
    } finally {
      await this.release(driver);
    }
  }

  /** Release every lease (for shutdown paths). */
  async releaseAll(): Promise<void> {
    await Promise.allSettled([...this.byDriver.keys()].map((d) => this.release(d)));
  }

  private free(id: string): void {
    this.leases.get(id)?.lock.release();
    this.leases.delete(id);
    for (const w of [...this.waiters]) w();
  }

  private async waitForRelease(signal?: AbortSignal): Promise<void> {
    let wake!: () => void;
    const woken = new Promise<void>((r) => { wake = r; });
    this.waiters.add(wake);
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      await Promise.race([woken, sleep(this.opts.pollMs ?? 500, controller.signal).catch(() => undefined)]);
    } finally {
      this.waiters.delete(wake);
      signal?.removeEventListener('abort', onAbort);
      controller.abort();
    }
    throwIfAborted(signal);
  }
}

function matches(d: DeviceInfo, f: DeviceFilter): boolean {
  return (!f.platform || d.platform === f.platform) && (!f.id || d.id === f.id);
}
