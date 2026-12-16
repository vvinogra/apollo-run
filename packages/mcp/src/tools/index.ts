import type { AnyTool } from '../registry.js';
import { diagnoseTool } from './diagnose.js';
import { acquireDeviceTool, actTool, listDevicesTool, observeTool, releaseDeviceTool } from './host.js';
import { installAppTool, logsTool, networkTool, saveAsTestTool, uiTreeTool } from './host-debug.js';
import { inspectTraceTool } from './inspect-trace.js';
import { listTestsTool } from './list-tests.js';
import { getRunTool, runSuiteTool, runTestTool, stopRunTool } from './run.js';
import { versionTool } from './version.js';

/**
 * The tools `createServer` exposes, in this order.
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
  logsTool,
  saveAsTestTool,
  uiTreeTool,
  networkTool,
  installAppTool,
  diagnoseTool,
];

export {
  acquireDeviceTool,
  actTool,
  diagnoseTool,
  getRunTool,
  inspectTraceTool,
  installAppTool,
  listDevicesTool,
  listTestsTool,
  logsTool,
  networkTool,
  observeTool,
  releaseDeviceTool,
  runSuiteTool,
  runTestTool,
  saveAsTestTool,
  stopRunTool,
  uiTreeTool,
  versionTool,
};
