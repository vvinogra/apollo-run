import type { AnyTool } from '../registry.js';
import { listTestsTool } from './list-tests.js';
import { getRunTool, runSuiteTool, runTestTool, stopRunTool } from './run.js';
import { versionTool } from './version.js';

/**
 * The tools `createServer` exposes, in this order. Planned (later beads): inspect_trace (trace);
 * observe, act (host-agent mode, no API key); diagnose; generate_test.
 */
export const BUILTIN_TOOLS: readonly AnyTool[] = [versionTool, listTestsTool, runTestTool, runSuiteTool, getRunTool, stopRunTool];

export { getRunTool, listTestsTool, runSuiteTool, runTestTool, stopRunTool, versionTool };
