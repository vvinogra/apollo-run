/**
 * The tool registry: every MCP tool is a `ToolDefinition` with zod input and output schemas.
 * Later tools (run, trace, host-agent, diagnose) are added to `BUILTIN_TOOLS` in `tools/index.ts`;
 * `registerTools` wires each one to an `McpServer` the same way:
 *
 * - arguments are validated against `input` with unknown keys rejected, before `run` sees them;
 * - the result is validated against `output`, and keys it does not declare are dropped, so a tool
 *   cannot leak a field by accident;
 * - an error becomes a tool error result (`isError`) with a redacted message, never a stack;
 * - `ctx.signal` aborts when the client cancels the call or the server shuts down.
 */
import type { Workspace } from '@appolo/spec';
import type { CallToolResult, McpServer } from '@modelcontextprotocol/server';
import type { z } from 'zod';

/** Tool names: lower snake case, as the host shows them (`mcp__appolo__run_test`). */
export const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * MCP tool hints. All four are required so every tool states whether it changes anything (a
 * device, files, budget) and whether it reaches outside the host. Hosts use them to decide
 * what to confirm with the user; they are hints, not a security boundary.
 */
export interface ToolHints {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/** What a tool's `run` gets besides its arguments. */
export interface ToolContext {
  /** Aborted when the client cancels the call or the server shuts down. Pass it to long-running work. */
  readonly signal: AbortSignal;
  /**
   * The appolo workspace, found upward from the server's working directory the way `appolo run`
   * finds it. Rejects when there is none or its config is invalid. Nothing in it is executed.
   */
  workspace(): Promise<Workspace>;
  /** Masks secret values; apply it to any free text a tool returns. */
  redact(text: string): string;
  /** Names of the tools this server exposes, in registration order. */
  readonly toolNames: readonly string[];
}

export interface ToolDefinition<In extends z.ZodObject = z.ZodObject, Out extends z.ZodObject = z.ZodObject> {
  readonly name: string;
  readonly title: string;
  /** What the tool does and when to call it; hosts show it to the model. */
  readonly description: string;
  /** Arguments. Registered strict: unknown keys are an input error. */
  readonly input: In;
  /** Result. Validated before it is sent; undeclared keys are dropped. */
  readonly output: Out;
  readonly hints: ToolHints;
  run(input: z.output<In>, ctx: ToolContext): Promise<z.input<Out>>;
}

/** A tool of any schema, for lists of tools. */
export type AnyTool = ToolDefinition<z.ZodObject, z.ZodObject>;

/** Identity, for type inference of `run`'s argument and result. */
export function defineTool<In extends z.ZodObject, Out extends z.ZodObject>(tool: ToolDefinition<In, Out>): ToolDefinition<In, Out> {
  return tool;
}

/** What `registerTools` needs from the server. */
export interface ToolHost {
  workspace(): Promise<Workspace>;
  redact(text: string): string;
  /** Aborted at shutdown. */
  shutdown: AbortSignal;
  /** One diagnostic line, to stderr. */
  log(line: string): void;
}

export function registerTools(server: McpServer, tools: readonly AnyTool[], host: ToolHost): void {
  const toolNames = tools.map((t) => t.name);
  const seen = new Set<string>();
  for (const tool of tools) {
    if (!TOOL_NAME.test(tool.name)) throw new Error(`invalid MCP tool name "${tool.name}": use ${TOOL_NAME.source}`);
    if (seen.has(tool.name)) throw new Error(`duplicate MCP tool "${tool.name}"`);
    seen.add(tool.name);
  }
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input.strict(),
        outputSchema: tool.output,
        annotations: { title: tool.title, ...tool.hints },
      },
      async (args, sdk): Promise<CallToolResult> => {
        const ctx: ToolContext = {
          signal: AbortSignal.any([sdk.mcpReq.signal, host.shutdown]),
          workspace: host.workspace,
          redact: host.redact,
          toolNames,
        };
        let raw: unknown;
        try {
          raw = await tool.run(args, ctx);
        } catch (err) {
          const message = host.redact(err instanceof Error ? err.message : String(err));
          host.log(`tool ${tool.name} failed: ${message}`);
          return toolError(message);
        }
        const parsed = tool.output.safeParse(raw);
        if (!parsed.success) {
          // A bug in the tool, not the caller: details go to stderr only.
          host.log(`tool ${tool.name} returned a result that does not match its output schema: ${host.redact(parsed.error.message)}`);
          return toolError(`internal error: ${tool.name} produced an invalid result`);
        }
        const result = parsed.data as Record<string, unknown>;
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      },
    );
  }
}

function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}
