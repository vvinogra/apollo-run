import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeAndroid, makeIos } from './helpers.js';

const APP = 'com.example.app';
const ARGS = { user: 'qa', count: '42' };
/** The type names the Android driver knows are capitalized; one it does not know fails the launch. */
const SENT = { user: { type: 'String', value: 'qa' }, count: { type: 'String', value: '42' } };

for (const [name, make] of [['Android', makeAndroid], ['iOS simulator', makeIos]] as const) {
  test(`${name}: launch_app sends each argument as a String`, async () => {
    const { driver, rpc } = make();
    await driver.start();
    try {
      await driver.perform({ type: 'launch_app', appId: APP, args: ARGS });
      const sent = rpc.calls.find((c) => c.method === 'launchApp')!.req as { arguments: unknown };
      assert.deepEqual(sent.arguments, SENT);
    } finally {
      await driver.dispose();
    }
  });
}
