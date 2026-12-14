import { z } from 'zod';
import { PACKAGE_INFO } from '../package-info.js';
import { defineTool } from '../registry.js';

/** Proves the wiring: no arguments, reads no files but the workspace marker, runs nothing. */
export const versionTool = defineTool({
  name: 'version',
  title: 'appolo-run version',
  description:
    'Report the appolo MCP server version, the Node.js version, the tools it exposes, and the appolo workspace it found ' +
    '(the nearest directory with .appolo/ or appolo.config.yaml, searched upward from where the server was started). ' +
    'Call it to check that the server works and which project it will test.',
  input: z.object({}),
  output: z.object({
    name: z.string(),
    version: z.string(),
    node: z.string(),
    tools: z.array(z.string()),
    /** null when no workspace was found; `workspaceProblem` says why. */
    workspace: z.object({ root: z.string(), testsDir: z.string() }).nullable(),
    workspaceProblem: z.string().optional(),
  }),
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(_input, ctx) {
    const base = { name: PACKAGE_INFO.name, version: PACKAGE_INFO.version, node: process.versions.node, tools: [...ctx.toolNames] };
    try {
      const ws = await ctx.workspace();
      return { ...base, workspace: { root: ws.root, testsDir: ws.testsDir } };
    } catch (err) {
      return { ...base, workspace: null, workspaceProblem: ctx.redact(err instanceof Error ? err.message : String(err)) };
    }
  },
});
