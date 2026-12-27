import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeClock } from '../testing/fakes.js';
import { makeAndroid } from './helpers.js';

test('Android press_key: Home and Recents return only when Android can no longer drop the next gesture', async () => {
  const clock = new FakeClock();
  const { driver } = makeAndroid({ clock });
  await driver.start();
  try {
    const took = async (key: string) => {
      const before = clock.now();
      await driver.perform({ type: 'press_key', key });
      return clock.now() - before;
    };
    assert.equal(await took('home'), 600);
    assert.equal(await took('app_switch'), 600);
    assert.equal(await took('enter'), 0);
  } finally {
    await driver.dispose();
  }
});
