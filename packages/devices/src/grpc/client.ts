// Modified by apollo-run: one generic `call` with per-call deadline and
// AbortSignal (cancels the RPC), no automatic retries of state-changing RPCs,
// ESM proto path resolution for `proto/apollo/driver.proto`.
//
// Licensed under the Apache License, Version 2.0.
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SESSION_TOKEN_METADATA_KEY, type CallOptions, type DriverConnectOptions, type DriverRpc, type RpcMap, type RpcMethod } from './messages.js';
import { abortError } from '../core/process.js';

const here = dirname(fileURLToPath(import.meta.url));

export function resolveProtoPath(): string {
  const candidates = [
    process.env['APOLLO_DRIVER_PROTO_PATH'],
    // The npm package `apollo-run`: dist/ (bin.js and its chunks) next to proto/.
    resolve(here, '../proto/apollo/driver.proto'),
    resolve(here, '../../proto/apollo/driver.proto'),
    resolve(here, '../../../../proto/apollo/driver.proto'),
  ].filter((c): c is string => Boolean(c));
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error(`apollo driver.proto not found. Searched: ${candidates.join(', ')}`);
}

let cachedDefinition: grpc.GrpcObject | undefined;
export function loadDriverPackage(): grpc.GrpcObject {
  if (!cachedDefinition) {
    const def = protoLoader.loadSync(resolveProtoPath(), { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
    cachedDefinition = grpc.loadPackageDefinition(def);
  }
  return cachedDefinition;
}

export function driverServiceConstructor(): grpc.ServiceClientConstructor {
  const pkg = loadDriverPackage() as unknown as { apollo: { driver: { DriverService: grpc.ServiceClientConstructor } } };
  return pkg.apollo.driver.DriverService;
}

type UnaryFn = (req: unknown, md: grpc.Metadata, opts: grpc.CallOptions, cb: (err: grpc.ServiceError | null, res: unknown) => void) => grpc.ClientUnaryCall;

/** gRPC client for the on-device driver. One channel per driver; `close` is idempotent. */
export class GrpcDriverClient implements DriverRpc {
  private client: grpc.Client | null = null;
  private token: string | undefined;

  connect(host: string, port: number, opts: DriverConnectOptions = {}): void {
    this.close();
    this.token = opts.token;
    const Ctor = driverServiceConstructor();
    // An IPv6 address goes in brackets.
    this.client = new Ctor(`${host.includes(':') ? `[${host}]` : host}:${port}`, grpc.credentials.createInsecure(), {
      // The port is one adb forwards, reached as adb reaches its server: never through a proxy,
      // which grpc-js would take from http_proxy even for this computer's own address.
      'grpc.enable_http_proxy': 0,
      'grpc.keepalive_time_ms': 10_000,
      'grpc.keepalive_timeout_ms': 5_000,
      'grpc.max_receive_message_length': 64 * 1024 * 1024,
      // While the driver starts, connects fail and grpc-js backs off exponentially (up to 120 s by
      // default), so a server that came up could go unnoticed for many seconds. Retry within 1 s.
      'grpc.initial_reconnect_backoff_ms': 250,
      'grpc.max_reconnect_backoff_ms': 1_000,
    });
  }

  close(): void {
    this.client?.close();
    this.client = null;
  }

  call<M extends RpcMethod>(method: M, request: RpcMap[M][0], opts: CallOptions = {}): Promise<RpcMap[M][1]> {
    return new Promise((resolvePromise, reject) => {
      const client = this.client;
      if (!client) { reject(new Error(`gRPC ${method}: not connected`)); return; }
      if (opts.signal?.aborted) { reject(abortError(opts.signal)); return; }
      const fn = (client as unknown as Record<string, UnaryFn>)[method];
      if (typeof fn !== 'function') { reject(new Error(`gRPC method ${method} is not in driver.proto`)); return; }
      const deadline = new Date(Date.now() + (opts.timeoutMs ?? 30_000));
      const onAbort = (): void => { call.cancel(); };
      const md = new grpc.Metadata();
      if (this.token) md.set(SESSION_TOKEN_METADATA_KEY, this.token);
      const call = fn.call(client, request, md, { deadline }, (err, res) => {
        opts.signal?.removeEventListener('abort', onAbort);
        if (opts.signal?.aborted) { reject(abortError(opts.signal)); return; }
        if (err) reject(err); else resolvePromise(res as RpcMap[M][1]);
      });
      opts.signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
