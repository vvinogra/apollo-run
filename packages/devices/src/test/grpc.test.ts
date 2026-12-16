import { test } from 'node:test';
import assert from 'node:assert/strict';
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
