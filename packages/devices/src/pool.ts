import { randomUUID } from 'node:crypto';
import { mkdirSync, openSync, readFileSync, rmSync, writeSync, closeSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DeviceFilter, DeviceInfo, DevicePool, Driver } from './types.js';
import { sleep, throwIfAborted } from './core/process.js';

/**
 * Cross-process device lock: an O_EXCL lock file under the OS temp dir with
 * the owner's pid and a token. Two runner processes (or shards) therefore
 * never drive the same device. A lock whose owner process is dead (same host)
 * is stale and is taken over. Idea from artemis' DeviceExecutionLock.
 */
export class DeviceLock {
  private token: string | null = null;
  readonly path: string;

  constructor(readonly deviceId: string, lockDir = defaultLockDir()) {
    mkdirSync(lockDir, { recursive: true });
    this.path = join(lockDir, `${deviceId.replace(/[^A-Za-z0-9._-]/g, '_')}.lock`);
  }

  get held(): boolean { return this.token !== null; }

  tryAcquire(): boolean {
    if (this.token) return true;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = randomUUID();
      try {
        const fd = openSync(this.path, 'wx', 0o600);
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), token, deviceId: this.deviceId, since: new Date().toISOString() }));
        } finally {
          closeSync(fd);
        }
        this.token = token;
        return true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        if (!this.removeIfStale()) return false;
      }
    }
    return false;
  }

  release(): void {
    if (!this.token) return;
    const owner = readOwner(this.path);
    if (owner?.token === this.token) rmSync(this.path, { force: true });
    this.token = null;
  }

  private removeIfStale(): boolean {
    const owner = readOwner(this.path);
    // Unreadable or half-written file: leave it; the writer is probably mid-write.
    if (!owner) return false;
    if (owner.host !== hostname()) return false;
    if (isAlive(owner.pid)) return false;
    rmSync(this.path, { force: true });
    return true;
  }
}

interface LockOwner { pid: number; host: string; token: string }

function readOwner(path: string): LockOwner | null {
  try {
    const o = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockOwner>;
    return typeof o.pid === 'number' && typeof o.token === 'string' && typeof o.host === 'string' ? (o as LockOwner) : null;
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

export function defaultLockDir(): string {
  return join(tmpdir(), 'appolo-device-locks');
}

export interface LocalDevicePoolOptions {
  discover: (signal?: AbortSignal) => Promise<DeviceInfo[]>;
  createDriver: (device: DeviceInfo, signal?: AbortSignal) => Promise<Driver>;
  lockDir?: string;
  /** How often to re-check for a free device while waiting. Default 500 ms. */
  pollMs?: number;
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
    for (;;) {
      throwIfAborted(signal);
      const devices = (await this.opts.discover(signal)).filter((d) => matches(d, filter));
      if (filter.id && devices.length === 0) throw new Error(`device ${filter.id} not found`);
      const usable = devices.filter((d) => (d.state ?? 'ready') === 'ready');
      if (devices.length === 0) throw new Error(`no ${filter.platform ?? 'matching'} device connected`);
      for (const device of usable) {
        if (this.leases.has(device.id)) continue;
        const lock = new DeviceLock(device.id, this.opts.lockDir);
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
