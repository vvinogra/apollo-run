import type { AnyTool } from '../registry.js';
import { diagnoseTool } from './diagnose.js';
import { acquireDeviceTool, actTool, listDevicesTool, observeTool, releaseDeviceTool } from './host.js';
import { installAppTool, logsTool, networkTool, saveAsTestTool, uiTreeTool } from './host-debug.js';
import { waitForTool } from './host-wait.js';
import { exportReportTool, recordTool } from './host-report.js';
import { networkFaultTool } from './host-network-fault.js';
import { appStateTool, perfTool } from './host-appstate.js';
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
  waitForTool,
  recordTool,
  exportReportTool,
  networkFaultTool,
  appStateTool,
  perfTool,
  diagnoseTool,
];

export {
  acquireDeviceTool,
  actTool,
  appStateTool,
  diagnoseTool,
  exportReportTool,
  getRunTool,
  inspectTraceTool,
  installAppTool,
  listDevicesTool,
  listTestsTool,
  logsTool,
  networkFaultTool,
  networkTool,
  observeTool,
  recordTool,
  perfTool,
  releaseDeviceTool,
  runSuiteTool,
  runTestTool,
  saveAsTestTool,
  stopRunTool,
  uiTreeTool,
  versionTool,
  waitForTool,
};
