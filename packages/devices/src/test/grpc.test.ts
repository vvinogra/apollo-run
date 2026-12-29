import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type AddressInfo } from 'node:net';
import * as grpc from '@grpc/grpc-js';
import { GrpcDriverClient, driverServiceConstructor } from '../grpc/client.js';
import type { RpcMap } from '../grpc/messages.js';

const METHODS: (keyof RpcMap)[] = [
  'tap', 'tapPercent', 'longPress', 'enterText', 'eraseText', 'back', 'home', 'hideKeyboard', 'pressKey', 'swipe', 'drag', 'pinch',
  'setOrientation', 'openDeepLink', 'launchApp', 'killApp', 'checkAppInForeground', 'getAppList', 'updateAppIds', 'getDeviceScale',
  'getScreenDimension', 'setLocation', 'setAppearance', 'setLocale', 'setPermissions', 'getDriverInfo', 'getScreenshot',
  'getRawScreenshot', 'getHierarchy', 'getScreenshotAndHierarchy', 'stopExecution',
];

test('every RPC the host uses exists in proto/apollo/driver.proto', () => {
  const service = driverServiceConstructor().service as Record<string, { originalName?: string }>;
  const names = new Set(Object.values(service).map((m) => m.originalName));
  for (const m of METHODS) assert.ok(names.has(m), `missing rpc ${m}`);
});

async function startServer(impl: grpc.UntypedServiceImplementation): Promise<{ server: grpc.Server; port: number }> {
  const server = new grpc.Server();
  server.addService(driverServiceConstructor().service, impl);
  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync('127.0.0.1:0', grpc.ServerCredentials.createInsecure(), (err, p) => (err ? reject(err) : resolve(p)));
  });
  return { server, port };
}

test('client talks to a fake gRPC driver server over the real proto', async () => {
  const seen: unknown[] = [];
  const { server, port } = await startServer({
    pinch: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => { seen.push(call.request); cb(null, { success: true }); },
    setAppearance: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => { seen.push(call.request); cb(null, { success: true }); },
    getHierarchy: (_c: unknown, cb: grpc.sendUnaryData<unknown>) => cb(null, { success: true, hierarchy: '[{}]', screenWidth: 10, screenHeight: 20 }),
    getRawScreenshot: (_c: unknown, cb: grpc.sendUnaryData<unknown>) => cb(null, { success: true, screenshot: Buffer.from([1, 2]), screenWidth: 1, screenHeight: 1 }),
    getHierarchyStuck: () => undefined,
    back: () => undefined, // never answers
  });
  const client = new GrpcDriverClient();
  client.connect('127.0.0.1', port);
  try {
    assert.deepEqual(await client.call('pinch', { center: { x: 5, y: 6 }, scale: 0.5, durationMs: 400 }), { success: true });
    await client.call('setAppearance', { appearance: 'APPEARANCE_DARK' });
    assert.deepEqual(seen, [{ center: { x: 5, y: 6 }, scale: 0.5, durationMs: 400 }, { appearance: 'APPEARANCE_DARK' }]);
    const h = await client.call('getHierarchy', {});
    assert.equal(h.screenHeight, 20);
    const raw = await client.call('getRawScreenshot', {});
    assert.deepEqual([...raw.screenshot!], [1, 2]);
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('user abort')), 20);
    await assert.rejects(client.call('back', {}, { signal: ac.signal }), /user abort/);
    await assert.rejects(client.call('back', {}, { timeoutMs: 50 }), (e: unknown) => (e as { code: number }).code === grpc.status.DEADLINE_EXCEEDED);
  } finally {
    client.close();
    server.forceShutdown();
  }
  await assert.rejects(client.call('back', {}), /not connected/);
});

test('the client sends the session token as metadata, and GetDriverInfo carries device_id', async () => {
  const tokens: unknown[] = [];
  const { server, port } = await startServer({
    getDriverInfo: (call: grpc.ServerUnaryCall<unknown, unknown>, cb: grpc.sendUnaryData<unknown>) => {
      tokens.push(call.metadata.get('x-apollo-token')[0]);
      cb(null, { success: true, protocolVersion: 'apollo.driver/1', deviceId: 'emulator-5554' });
    },
  });
  const client = new GrpcDriverClient();
  client.connect('127.0.0.1', port, { token: 'abc123' });
  try {
    const info = await client.call('getDriverInfo', {});
    assert.equal(info.deviceId, 'emulator-5554');
    assert.deepEqual(tokens, ['abc123']);
  } finally {
    client.close();
    server.forceShutdown();
  }
});

test('the client reaches a driver at an IPv6 address', async () => {
  const server = new grpc.Server();
  server.addService(driverServiceConstructor().service, { back: (_c: unknown, cb: grpc.sendUnaryData<unknown>) => cb(null, { success: true }) });
  const port = await new Promise<number>((resolve, reject) => {
    server.bindAsync('[::1]:0', grpc.ServerCredentials.createInsecure(), (err, p) => (err ? reject(err) : resolve(p)));
  });
  const client = new GrpcDriverClient();
  client.connect('::1', port);
  try {
    assert.deepEqual(await client.call('back', {}, { timeoutMs: 5_000 }), { success: true });
  } finally {
    client.close();
    server.forceShutdown();
  }
});

test('the client goes to the driver itself, as adb does, whatever proxy the environment names', async () => {
  const proxied: unknown[] = [];
  const proxy = createServer((socket) => { proxied.push(socket.remotePort); socket.destroy(); });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const names = ['grpc_proxy', 'no_grpc_proxy', 'no_proxy'] as const;
  const before = names.map((n) => process.env[n]);
  process.env['grpc_proxy'] = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  delete process.env['no_grpc_proxy'];
  delete process.env['no_proxy'];
  const { server, port } = await startServer({ back: (_c: unknown, cb: grpc.sendUnaryData<unknown>) => cb(null, { success: true }) });
  const client = new GrpcDriverClient();
  try {
    client.connect('127.0.0.1', port);
    assert.deepEqual(await client.call('back', {}, { timeoutMs: 3_000 }), { success: true });
    assert.equal(proxied.length, 0);
  } finally {
    names.forEach((n, i) => { if (before[i] === undefined) delete process.env[n]; else process.env[n] = before[i]; });
    client.close();
    server.forceShutdown();
    proxy.close();
  }
});
