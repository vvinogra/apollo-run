import { z } from 'zod';
import { defineTool } from '../registry.js';

/**
 * Exposed only by a server started with `--choose-workspace` (not in BUILTIN_TOOLS): one that its
 * client starts outside the project, so the agent has to say which project it is about.
 */
export const setWorkspaceTool = defineTool({
  name: 'set_workspace',
  title: 'Set the project to work in',
  description:
    'Say which project this server works in: call it once, before the other tools, with the absolute path of the project (repository) ' +
    'you are working in. The server looks for the apollo workspace (.apollo/ or apollo.config.yaml) there and in the directories above. ' +
    'Call it again to change the project; refused while a run or a device session is active.',
  input: z.object({ path: z.string().min(1).max(4096).describe('Absolute path of the project directory') }),
  output: z.object({
    /** null when there is no workspace there; `workspaceProblem` says why. */
    workspace: z.object({ root: z.string(), testsDir: z.string() }).nullable(),
    workspaceProblem: z.string().optional(),
  }),
  hints: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(input, ctx) {
    await ctx.runs.setProject(input.path);
    try {
      const ws = await ctx.workspace();
      return { workspace: { root: ws.root, testsDir: ws.testsDir } };
    } catch (err) {
      return { workspace: null, workspaceProblem: ctx.redact(err instanceof Error ? err.message : String(err)) };
    }
  },
});
