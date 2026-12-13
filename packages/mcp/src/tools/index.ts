import type { AnyTool } from '../registry.js';
import { versionTool } from './version.js';

/**
 * The tools `createServer` exposes, in this order. Planned (later beads): run_test, run_suite,
 * get_run, stop_run (run); inspect_trace (trace); observe, act (host-agent mode, no API key);
 * diagnose; generate_test.
 */
export const BUILTIN_TOOLS: readonly AnyTool[] = [versionTool];

export { versionTool };
