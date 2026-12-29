// Whether the system relaunched an app since a time, from the device's event log on stdin
// (packages/devices/src/testing/relaunch.ts): prints the event and exits 0 when it did, else exits 1.
// Usage: adb logcat -d -b events -v epoch | node scripts/e2e/system-relaunch.mjs <app id> <device seconds>
import { text } from 'node:stream/consumers';
import { systemRelaunch } from '../../packages/devices/dist/testing/relaunch.js';

const [appId, since] = process.argv.slice(2);
if (!appId || !(Number(since) > 0)) {
  console.error('usage: system-relaunch.mjs <app id> <device seconds>');
  process.exit(2);
}
const event = systemRelaunch(await text(process.stdin), appId, Number(since));
if (event) console.log(event);
process.exitCode = event ? 0 : 1;
