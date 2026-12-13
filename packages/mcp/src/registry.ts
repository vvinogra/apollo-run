/**
 * The tool registry: every MCP tool is a `ToolDefinition` with zod input and output schemas.
 * Later tools (run, trace, host-agent, diagnose) are added to `BUILTIN_TOOLS` in `tools/index.ts`;
 * `registerTools` wires each one to an `McpServer` the same way:
 *
 * - arguments are validated against `input` with unknown keys rejected at every level, before `run`
 *   sees them (nested objects must be `z.strictObject`; registration fails otherwise);
 * - the result is validated against `output`, and keys it does not declare are dropped, so a tool
 *   cannot leak a field by accident; every string in it is then redacted;
 * - an error becomes a tool error result (`isError`) with a redacted message, never a stack;
 * - `ctx.signal` aborts when the client cancels the call or the server shuts down, and shutdown
 *   waits (bounded) for running calls to finish their cleanup.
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
  /**
   * Arguments. Registered strict: unknown keys are an input error. The top level is made strict
   * for you; a nested object must be `z.strictObject(...)` (or `.strict()`), or registration fails.
   */
  readonly input: In;
  /** Result. Validated before it is sent; undeclared keys are dropped and strings redacted. */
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

/**
 * Tool calls still running. Shutdown aborts their signals, then waits for `settled()` (bounded by
 * a timeout), so a tool can clean up (stop a device session, kill a child) before the process exits.
 */
export class InflightCalls {
  readonly #calls = new Set<Promise<void>>();

  /** Track `call` until it settles; returns it unchanged. */
  track<T>(call: Promise<T>): Promise<T> {
    const done = call.then(
      () => undefined,
      () => undefined,
    );
    this.#calls.add(done);
    void done.then(() => this.#calls.delete(done));
    return call;
  }

  /** Calls running now. */
  get size(): number {
    return this.#calls.size;
  }

  /** Resolves once no call is running, including calls that start while it waits. Never rejects. */
  async settled(): Promise<void> {
    while (this.#calls.size > 0) await Promise.allSettled([...this.#calls]);
  }
}

/** What `registerTools` needs from the server. */
export interface ToolHost {
  workspace(): Promise<Workspace>;
  /** Applied to every string of a successful result and to every error message and log line. */
  redact(text: string): string;
  /** Aborted at shutdown. Calls that arrive after it are refused without running. */
  shutdown: AbortSignal;
  /** Every call's `run` is tracked here, so shutdown can wait for it. */
  inflight: InflightCalls;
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
    const loose = nonStrictObjects(tool.input);
    if (loose.length > 0) {
      throw new Error(
        `MCP tool "${tool.name}": nested input objects must reject unknown keys; use z.strictObject at ${loose.join(', ')}`,
      );
    }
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
      (args, sdk): Promise<CallToolResult> => {
        if (host.shutdown.aborted) return Promise.resolve(toolError(`${tool.name} was not started: the server is shutting down`));
        const ctx: ToolContext = {
          signal: AbortSignal.any([sdk.mcpReq.signal, host.shutdown]),
          workspace: host.workspace,
          redact: host.redact,
          toolNames,
        };
        return host.inflight.track(callTool(tool, args, ctx, host));
      },
    );
  }
}

/** One call: run, validate, redact. Never rejects: every failure is a tool error result. */
async function callTool(tool: AnyTool, args: unknown, ctx: ToolContext, host: ToolHost): Promise<CallToolResult> {
  let raw: unknown;
  try {
    raw = await tool.run(args as Record<string, unknown>, ctx);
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
  // What goes on the wire (JSON), with every string, keys included, redacted: a secret a
  // dependency quoted in a free-text field must not reach the model.
  let result: Record<string, unknown>;
  try {
    result = redactStrings(JSON.parse(JSON.stringify(parsed.data)), host.redact) as Record<string, unknown>;
  } catch (err) {
    host.log(`tool ${tool.name} returned a result that is not JSON: ${host.redact(err instanceof Error ? err.message : String(err))}`);
    return toolError(`internal error: ${tool.name} produced an invalid result`);
  }
  return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
}

/** A JSON value with `redact` applied to every string and object key. */
function redactStrings(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === 'string') return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactStrings(item, redact));
  if (value !== null && typeof value === 'object') {
    // fromEntries defines own properties, so a `__proto__` key stays data.
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [redact(key), redactStrings(item, redact)]));
  }
  return value;
}

interface ZodNode {
  _zod: { def: Record<string, unknown> & { type: string } };
}

function isZodNode(value: unknown): value is ZodNode {
  return typeof value === 'object' && value !== null && '_zod' in value && typeof (value as ZodNode)._zod?.def?.type === 'string';
}

/**
 * Paths (`input.options.device`) of the objects nested in `input` that accept unknown keys (strip,
 * loose or catchall). The walk follows every schema in each node's definition (optional, array,
 * union, record, pipe, lazy, ...), so it needs no list of wrapper kinds. `input` itself is exempt:
 * `registerTools` registers it `.strict()`.
 */
function nonStrictObjects(input: z.ZodObject): string[] {
  const found: string[] = [];
  const seen = new Set<unknown>();
  const visit = (node: ZodNode, path: string, root: boolean): void => {
    if (seen.has(node)) return;
    seen.add(node);
    const def = node._zod.def;
    if (def.type === 'object' && !root) {
      const catchall = def.catchall;
      if (!isZodNode(catchall) || catchall._zod.def.type !== 'never') found.push(path);
    }
    for (const [key, value] of Object.entries(def)) {
      if (key === 'checks') continue; // refinements, not schemas
      if (key === 'shape' && def.type === 'object') {
        for (const [name, child] of Object.entries(value as Record<string, unknown>)) {
          if (isZodNode(child)) visit(child, `${path}.${name}`, false);
        }
      } else if (key === 'getter' && def.type === 'lazy' && typeof value === 'function') {
        const target: unknown = (value as () => unknown)();
        if (isZodNode(target)) visit(target, path, false);
      } else if (isZodNode(value)) {
        visit(value, key === 'element' ? `${path}[]` : key === 'valueType' ? `${path}.*` : path, false);
      } else if (Array.isArray(value)) {
        value.forEach((child, i) => {
          if (isZodNode(child)) visit(child, key === 'items' ? `${path}[${i}]` : path, false);
        });
      }
    }
  };
  visit(input as unknown as ZodNode, 'input', true);
  return found;
}

function toolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}
