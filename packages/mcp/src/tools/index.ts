import type { AnyTool } from '../registry.js';
import { inspectTraceTool } from './inspect-trace.js';
import { listTestsTool } from './list-tests.js';
import { getRunTool, runSuiteTool, runTestTool, stopRunTool } from './run.js';
import { versionTool } from './version.js';

/**
 * The tools `createServer` exposes, in this order. Planned (later beads): observe, act (host-agent
 * mode, no API key); diagnose; generate_test.
 */
export const BUILTIN_TOOLS: readonly AnyTool[] = [versionTool, listTestsTool, runTestTool, runSuiteTool, getRunTool, stopRunTool, inspectTraceTool];

export { getRunTool, inspectTraceTool, listTestsTool, runSuiteTool, runTestTool, stopRunTool, versionTool };
