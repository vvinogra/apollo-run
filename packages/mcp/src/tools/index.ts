import type { AnyTool } from '../registry.js';
import { acquireDeviceTool, actTool, listDevicesTool, observeTool, releaseDeviceTool } from './host.js';
import { inspectTraceTool } from './inspect-trace.js';
import { listTestsTool } from './list-tests.js';
import { getRunTool, runSuiteTool, runTestTool, stopRunTool } from './run.js';
import { versionTool } from './version.js';

/**
 * The tools `createServer` exposes, in this order. Planned (later beads): diagnose; generate_test.
 */
export const BUILTIN_TOOLS: readonly AnyTool[] = [
  versionTool,
  listTestsTool,
  runTestTool,
  runSuiteTool,
  getRunTool,
  stopRunTool,
  inspectTraceTool,
  listDevicesTool,
  acquireDeviceTool,
  observeTool,
  actTool,
  releaseDeviceTool,
];

export {
  acquireDeviceTool,
  actTool,
  getRunTool,
  inspectTraceTool,
  listDevicesTool,
  listTestsTool,
  observeTool,
  releaseDeviceTool,
  runSuiteTool,
  runTestTool,
  stopRunTool,
  versionTool,
};
