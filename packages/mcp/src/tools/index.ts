import type { AnyTool } from '../registry.js';
import { diagnoseSetupTool } from './diagnose.js';
import { isToolEnabled, type ToolGroup } from './groups.js';
import { acquireDeviceTool, actOnDeviceTool, listDevicesTool, observeDeviceTool, releaseDeviceTool } from './host.js';
import { getAppLogsTool, getNetworkRequestsTool, getUiTreeTool, installAppTool, saveAsTestTool } from './host-debug.js';
import { waitForConditionTool } from './host-wait.js';
import { exportBugReportTool, recordScreenTool } from './host-report.js';
import { setNetworkFaultsTool } from './host-network-fault.js';
import { getAppPerformanceTool, getAppStateTool } from './host-appstate.js';
import { inspectTraceTool } from './inspect-trace.js';
import { listTestsTool } from './list-tests.js';
import { answerRunTool, getRunTool, runTestsTool, stopRunTool } from './run.js';
import { getServerInfoTool } from './server-info.js';

/**
 * Every tool of the server, in the order `tools/list` gives them: the two that are always exposed,
 * then the tests, device and debug groups (./groups.ts holds which tool is in which).
 */
export const BUILTIN_TOOLS: readonly AnyTool[] = [
  getServerInfoTool,
  diagnoseSetupTool,
  // tests
  listTestsTool,
  runTestsTool,
  getRunTool,
  answerRunTool,
  stopRunTool,
  inspectTraceTool,
  // device
  listDevicesTool,
  acquireDeviceTool,
  observeDeviceTool,
  actOnDeviceTool,
  waitForConditionTool,
  getUiTreeTool,
  installAppTool,
  saveAsTestTool,
  releaseDeviceTool,
  // debug
  getAppLogsTool,
  getNetworkRequestsTool,
  setNetworkFaultsTool,
  getAppStateTool,
  getAppPerformanceTool,
  recordScreenTool,
  exportBugReportTool,
];

/** The tools of `tools` a server with `groups` enabled exposes: the always-on ones, those of the groups, and any that is in no group. */
export function enabledTools(groups: readonly ToolGroup[], tools: readonly AnyTool[] = BUILTIN_TOOLS): AnyTool[] {
  return tools.filter((tool) => isToolEnabled(tool.name, groups));
}

export {
  acquireDeviceTool,
  actOnDeviceTool,
  answerRunTool,
  diagnoseSetupTool,
  exportBugReportTool,
  getAppLogsTool,
  getAppPerformanceTool,
  getAppStateTool,
  getNetworkRequestsTool,
  getRunTool,
  getServerInfoTool,
  getUiTreeTool,
  inspectTraceTool,
  installAppTool,
  listDevicesTool,
  listTestsTool,
  observeDeviceTool,
  recordScreenTool,
  releaseDeviceTool,
  runTestsTool,
  saveAsTestTool,
  setNetworkFaultsTool,
  stopRunTool,
  waitForConditionTool,
};
