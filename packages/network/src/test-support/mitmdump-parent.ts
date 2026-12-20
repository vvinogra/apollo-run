// A parent process for the mitmdump lifetime test: starts one NetworkCapture with a stdin pipe and
// the given extra arguments, prints `READY <mitmdump pid> <port>`, then waits to be killed.
// argv: <command> <json args before mitmdump's own> <json extra args> <tmp root>
import { NetworkCapture } from '../capture.js';

const [command, commandArgs, extraArgs, tmpRoot] = process.argv.slice(2);
const capture = new NetworkCapture({
  command: command!,
  commandArgs: JSON.parse(commandArgs!) as string[],
  extraArgs: JSON.parse(extraArgs!) as string[],
  stdinPipe: true,
  tmpRoot: tmpRoot!,
  signalCleanup: null,
});
const { port } = await capture.start();
process.stdout.write(`READY ${capture.pid} ${port}\n`);
setInterval(() => undefined, 60_000);
