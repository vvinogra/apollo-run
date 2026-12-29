// Modified by apollo-run: no logger dependency, configurable range, `release`
// is idempotent and every allocation is paired with a cleanup by the caller.
//
// Licensed under the Apache License, Version 2.0.
import * as net from 'node:net';

export const DEFAULT_PORT_START = 47_100;

/**
 * Per-device port pool for gRPC driver connections. One instance is shared by
 * Android and iOS adapters in a process so two drivers never pick the same
 * loopback port. Bindability is probed so ports held by other processes (for
 * example another runner, or a forward leaked by a crashed run) are skipped.
 * The same port is used on both sides of an adb forward, so the
 * host and device ports cannot drift apart.
 */
export class PortAllocator {
  private readonly start: number;
  private readonly end: number;
  private readonly byKey = new Map<string, number>();
  private readonly used = new Set<number>();
  private lock: Promise<void> = Promise.resolve();
  private readonly isBindable: (port: number) => Promise<boolean>;
  /** Whether something on this computer accepts a connection to `port` on 127.0.0.1; true in doubt. */
  readonly isListening: (port: number) => Promise<boolean>;

  constructor(params: { start?: number; end?: number; isBindable?: (port: number) => Promise<boolean>; isListening?: (port: number) => Promise<boolean> } = {}) {
    this.start = params.start ?? DEFAULT_PORT_START;
    this.end = params.end ?? this.start + 100;
    this.isBindable = params.isBindable ?? defaultIsBindable;
    this.isListening = params.isListening ?? defaultIsListening;
  }

  /**
   * A free port for `key` (the same one while it is held). `exclude` skips
   * ports the caller already found taken, e.g. an adb forward another runner
   * process created between our probe and our `forward --no-rebind`.
   */
  allocate(key: string, opts: { exclude?: ReadonlySet<number> } = {}): Promise<number> {
    return this.withLock(async () => {
      const existing = this.byKey.get(key);
      if (existing !== undefined && !opts.exclude?.has(existing)) return existing;
      if (existing !== undefined) { this.byKey.delete(key); this.used.delete(existing); }
      for (let port = this.start; port < this.end; port++) {
        if (this.used.has(port) || opts.exclude?.has(port)) continue;
        if (!(await this.isBindable(port))) continue;
        this.used.add(port);
        this.byKey.set(key, port);
        return port;
      }
      throw new Error(`no free driver port in ${this.start}-${this.end} for ${key}`);
    });
  }

  get(key: string): number | undefined { return this.byKey.get(key); }

  release(key: string): Promise<void> {
    return this.withLock(async () => {
      const port = this.byKey.get(key);
      if (port === undefined) return;
      this.byKey.delete(key);
      this.used.delete(port);
    });
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.lock;
    let unlock!: () => void;
    this.lock = new Promise<void>((r) => { unlock = r; });
    try {
      await previous;
      return await fn();
    } finally {
      unlock();
    }
  }
}

function defaultIsBindable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

function defaultIsListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const answer = (listening: boolean): void => {
      socket.destroy();
      resolve(listening);
    };
    socket.once('connect', () => answer(true));
    // Only a refused connection says nothing listens; any other failure proves nothing.
    socket.once('error', (e: NodeJS.ErrnoException) => answer(e.code !== 'ECONNREFUSED'));
    socket.setTimeout(2_000, () => answer(true));
  });
}

let sharedAllocator: PortAllocator | undefined;
export function sharedPortAllocator(): PortAllocator {
  sharedAllocator ??= new PortAllocator();
  return sharedAllocator;
}
