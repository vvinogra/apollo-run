import { z } from 'zod';
import { PACKAGE_INFO } from '../package-info.js';
import { defineTool } from '../registry.js';

/**
 * The version of the tool interface (names, arguments, results and error codes). It changes only
 * when a tool is renamed or removed or an argument or result field changes incompatibly, so a skill
 * or script can check it instead of the package version. 2: apollo-run 0.2.0. 3: observe decides
 * about the screenshot when includeScreenshot is left out (it no longer sends one with every call).
 */
export const MCP_API_VERSION = 3;

/** Proves the wiring: no arguments, reads no files but the workspace marker, runs nothing. */
export const versionTool = defineTool({
  name: 'version',
  title: 'apollo-run version',
  description:
    'The server\'s version, the version of its tool interface (apiVersion), its tools, and the apollo workspace it found (the ' +
    'nearest directory with .apollo/ or apollo.config.yaml, upward from where the server was started). Call it to check that the ' +
    'server works and which project it will test.',
  input: z.object({}),
  output: z.object({
    name: z.string(),
    version: z.string(),
    /** MCP_API_VERSION. */
    apiVersion: z.number().int(),
    node: z.string(),
    tools: z.array(z.string()),
    /** null when no workspace was found; `workspaceProblem` says why. */
    workspace: z.object({ root: z.string(), testsDir: z.string() }).nullable(),
    workspaceProblem: z.string().optional(),
  }),
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(_input, ctx) {
    const base = { name: PACKAGE_INFO.name, version: PACKAGE_INFO.version, apiVersion: MCP_API_VERSION, node: process.versions.node, tools: [...ctx.toolNames] };
    try {
      const ws = await ctx.workspace();
      return { ...base, workspace: { root: ws.root, testsDir: ws.testsDir } };
    } catch (err) {
      return { ...base, workspace: null, workspaceProblem: ctx.redact(err instanceof Error ? err.message : String(err)) };
    }
  },
});
