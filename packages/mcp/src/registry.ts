/**
 * The tool registry: every MCP tool is a `ToolDefinition` with zod input and output schemas.
 * The server's own tools are `BUILTIN_TOOLS` in `tools/index.ts`, in groups (`tools/groups.ts`);
 * `registerTools` wires each tool of the enabled groups to an `McpServer` the same way:
 *
 * - arguments are validated against `input` with unknown keys rejected at every level, before `run`
 *   sees them (nested objects must be `z.strictObject`; registration fails otherwise);
 * - `input` and `output` must convert to JSON Schema, as `tools/list` needs (no transforms in
 *   `output`, no dates, a recursive schema through one shared `z.lazy`); registration fails otherwise;
 * - every string value of the result is redacted first, then the result is validated against
 *   `output` and keys it does not declare are dropped, so a tool cannot leak a field by accident.
 *   Object keys are never renamed: a result with a secret in a key, or one that no longer matches
 *   `output` once its secrets are masked, is a generic tool error (details, redacted, to stderr);
 * - an error becomes a tool error result (`isError`) with a redacted message, never a stack, that
 *   starts with its code (errors.ts: `busy: ...`; `failed` for an error that is no ToolError);
 * - `ctx.signal` aborts when the client cancels the call or the server shuts down, and shutdown
 *   waits (bounded) for running calls to finish their cleanup;
 * - `ctx.progress` sends progress notifications when the client asked for them (a `progressToken`),
 *   redacted, only while the call runs and only with an increasing `progress`;
 * - `ctx.attachImage` adds an image content block after the result's JSON text (bounded, dropped
 *   when the call fails). Pixels cannot be redacted: a tool attaches only images it may show, and
 *   the registry fails closed: when redaction changed any string of the result, the images are
 *   dropped too (the secret it masked may be on them).
 */
import type { Workspace } from '@apollo-run/spec';
import type { CallToolResult, ImageContent, McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { errorCode } from './errors.js';
import type { RunService } from './runs.js';
import { TOOL_GROUPS, type ToolGroup } from './tools/groups.js';

/** Tool names: lower snake case, as the host shows them (`mcp__apollo__run_tests`). */
export const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * MCP tool hints. All four are required so every tool states whether it changes anything (a
 * device, files, budget) and whether it reaches outside the host. Hosts use them to decide
 * what to confirm with the user; they are hints, not a security boundary. They must say what the
 * tool really does in its widest use (any argument, any platform); `tool-text.test.ts` holds the
 * expected value of each with the reason.
 */
export interface ToolHints {
  /**
   * The call changes nothing on a device, in the workspace or on this machine. The session's own
   * bookkeeping (its idle timer, last observation and read marks) does not count.
   */
  readOnlyHint: boolean;
  /**
   * The call may replace or remove something it does not put back (app data, a file, a device
   * setting, the installed build), where a non-destructive one only adds or gives back what the
   * session took.
   */
  destructiveHint: boolean;
  /**
   * The same call again changes nothing more. For a read-only tool: and reads the same window; false
   * when a call moves a mark the next one reads from (`since: last_read`, observe_device's `changes`)
   * or counts only what happens after it starts (wait_for_condition).
   */
  idempotentHint: boolean;
  /** The call can make something outside this machine and its devices act: a model provider, or the app under test, which may reach the network. */
  openWorldHint: boolean;
}

/** One progress notification (MCP `notifications/progress`). */
export interface ProgressUpdate {
  /** Must increase from one notification to the next; one that does not is dropped. */
  progress: number;
  total?: number;
  /** Redacted before it is sent. */
  message?: string;
}

/** Images one call may attach (`ctx.attachImage`). */
export const MAX_TOOL_IMAGES = 4;
/** Largest image one call may attach, before base64 (2 MiB). */
export const MAX_TOOL_IMAGE_BYTES = 2 * 1024 * 1024;

/** An image a tool sends after its result (an MCP image content block). */
export interface ToolImage {
  data: Uint8Array;
  mimeType: 'image/png' | 'image/jpeg';
}

/** What a tool's `run` gets besides its arguments. */
export interface ToolContext {
  /** Aborted when the client cancels the call or the server shuts down. Pass it to long-running work. */
  readonly signal: AbortSignal;
  /**
   * The apollo workspace, found upward from the server's working directory (or the project `set_workspace`
   * named) the way `apollo-run run` finds it. Rejects when there is none or its config is invalid. Nothing in it is executed.
   */
  workspace(): Promise<Workspace>;
  /** Masks secret values; apply it to any free text a tool returns. */
  redact(text: string): string;
  /**
   * Mask `value` from now on in every result, error message and log line of this server, e.g. a
   * password read from the workspace's secrets file. Values shorter than 8 characters are ignored.
   */
  addSecret(value: string): void;
  /** Names of the tools this server exposes, in registration order. */
  readonly toolNames: readonly string[];
  /** The tool groups this server exposes (tools/groups.ts), in TOOL_GROUPS order. */
  readonly toolGroups: readonly ToolGroup[];
  /**
   * Sends a progress notification for this call. Undefined when the client sent no `progressToken`.
   * Updates after the call has returned are dropped.
   */
  readonly progress: ((update: ProgressUpdate) => void) | undefined;
  /** The server's test runs, device pool and host-agent sessions (`runs.host`). */
  readonly runs: RunService;
  /**
   * Send `image` as an image content block after the result's JSON text, e.g. a screenshot. It is
   * not redacted (pixels cannot be): attach only what may be shown. Throws past MAX_TOOL_IMAGES
   * images or for one over MAX_TOOL_IMAGE_BYTES. Images of a call that fails are not sent, nor
   * those of a result in which redaction masked any string.
   */
  attachImage(image: ToolImage): void;
}

/** Whether the server exposes the tool of this name: what a description asks before it points at a tool of another group. */
export type HasTool = (name: string) => boolean;

export interface ToolDefinition<In extends z.ZodObject = z.ZodObject, Out extends z.ZodObject = z.ZodObject> {
  readonly name: string;
  readonly title: string;
  /**
   * What the tool does and when to call it; hosts show it to the model. A function when the text
   * points at a tool of another group: it is called once, at registration, and leaves the pointer
   * out when the server does not expose that tool (`has`). A pointer at a tool of the same group, or
   * of a group this one needs, can be plain text.
   */
  readonly description: string | ((has: HasTool) => string);
  /**
   * Arguments. Registered strict: unknown keys are an input error. The top level is made strict
   * for you; a nested object must be `z.strictObject(...)` (or `.strict()`), or registration fails.
   */
  readonly input: In;
  /**
   * Result. Its strings are redacted, then it is validated and undeclared keys are dropped. What is
   * sent must still match `output` (the SDK checks it again; transforms are refused at
   * registration). Do not put free text in object keys: keys are not redacted, a key with a secret
   * fails the call.
   */
  readonly output: Out;
  readonly hints: ToolHints;
  run(input: z.output<In>, ctx: ToolContext): Promise<z.input<Out>>;
}

/** A tool of any schema, for lists of tools. */
export type AnyTool = ToolDefinition<z.ZodObject, z.ZodObject>;

/** A tool's description on a server that exposes `toolNames` (every pointer kept when left out). */
export function descriptionOf(tool: Pick<AnyTool, 'description'>, toolNames?: readonly string[]): string {
  if (typeof tool.description === 'string') return tool.description;
  return tool.description(toolNames ? (name) => toolNames.includes(name) : () => true);
}

/** Identity, for type inference of `run`'s argument and result. */
export function defineTool<In extends z.ZodObject, Out extends z.ZodObject>(tool: ToolDefinition<In, Out>): ToolDefinition<In, Out> {
  return tool;
}

/**
 * How long shutdown waits for running tool calls to finish their cleanup and the server to close.
 * After it, `runStdio` resolves anyway: a tool that ignores its signal cannot hold the process.
 */
export const DEFAULT_CLOSE_TIMEOUT_MS = 5_000;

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
  /** Adds a secret to what `redact` masks (`ToolContext.addSecret`). */
  addSecret(value: string): void;
  /** Aborted at shutdown. Calls that arrive after it are refused without running. */
  shutdown: AbortSignal;
  /** Every call's `run` is tracked here, so shutdown can wait for it. */
  inflight: InflightCalls;
  /** One diagnostic line, to stderr. */
  log(line: string): void;
  /** Shared by every call (and every server instance of the process). */
  runs: RunService;
  /** The enabled tool groups (`ToolContext.toolGroups`). Default: every group. */
  toolGroups?: readonly ToolGroup[];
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
    // What tools/list will do; a schema it cannot convert would fail the listing of every tool.
    for (const [io, schema] of [
      ['input', tool.input.strict()],
      ['output', tool.output],
    ] as const) {
      try {
        z.toJSONSchema(schema, { target: 'draft-2020-12', io });
      } catch (err) {
        throw new Error(`MCP tool "${tool.name}": its ${io} schema cannot be converted to JSON Schema for tools/list: ${describe(err)}`);
      }
    }
  }
  for (const tool of tools) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: descriptionOf(tool, toolNames),
        inputSchema: tool.input.strict(),
        outputSchema: tool.output,
        annotations: { title: tool.title, ...tool.hints },
      },
      (args, sdk): Promise<CallToolResult> => {
        if (host.shutdown.aborted) return Promise.resolve(toolError(`${tool.name} was not started: the server is shutting down`));
        const progress = progressReporter(sdk.mcpReq, host);
        const images: ImageContent[] = [];
        const ctx: ToolContext = {
          signal: AbortSignal.any([sdk.mcpReq.signal, host.shutdown]),
          workspace: host.workspace,
          redact: host.redact,
          addSecret: host.addSecret,
          toolNames,
          toolGroups: host.toolGroups ?? TOOL_GROUPS,
          progress: progress?.send,
          runs: host.runs,
          attachImage: (image) => {
            if (images.length >= MAX_TOOL_IMAGES) throw new Error(`a tool call attaches at most ${MAX_TOOL_IMAGES} images`);
            if (image.data.byteLength > MAX_TOOL_IMAGE_BYTES) throw new Error(`an attached image is at most ${MAX_TOOL_IMAGE_BYTES} bytes`);
            images.push({ type: 'image', data: Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength).toString('base64'), mimeType: image.mimeType });
          },
        };
        return host.inflight.track(callTool(tool, args, ctx, host, images).finally(() => progress?.close()));
      },
    );
  }
}

/** What `progressReporter` needs from the SDK's request context. */
interface ProgressRequest {
  _meta?: { progressToken?: string | number } & Record<string, unknown>;
  notify(notification: { method: string; params?: Record<string, unknown> }): Promise<void>;
}

/**
 * `send` for `ctx.progress` when the request carries a `progressToken`, else undefined. Sends only
 * increasing `progress` values, redacts the message, and stops at `close` (the call returned): a
 * notification must name the token of a request still in flight.
 */
function progressReporter(req: ProgressRequest, host: ToolHost): { send(update: ProgressUpdate): void; close(): void } | undefined {
  const token = req._meta?.progressToken;
  if (token === undefined) return undefined;
  let open = true;
  let last = -Infinity;
  return {
    send(update) {
      if (!open || !Number.isFinite(update.progress) || update.progress <= last) return;
      last = update.progress;
      const params = {
        progressToken: token,
        progress: update.progress,
        ...(update.total !== undefined ? { total: update.total } : {}),
        ...(update.message !== undefined ? { message: host.redact(update.message) } : {}),
      };
      req.notify({ method: 'notifications/progress', params }).catch((err: unknown) => host.log(`progress notification failed: ${describe(err)}`));
    },
    close() {
      open = false;
    },
  };
}

/**
 * One call: run, redact, validate, then the images the tool attached, unless redaction masked a
 * string of the result. Never rejects: every failure is a tool error result (without the images).
 */
async function callTool(tool: AnyTool, args: unknown, ctx: ToolContext, host: ToolHost, images: readonly ImageContent[]): Promise<CallToolResult> {
  let raw: unknown;
  try {
    raw = await tool.run(args as Record<string, unknown>, ctx);
  } catch (err) {
    const message = host.redact(describe(err));
    const code = errorCode(err);
    host.log(`tool ${tool.name} failed (${code}): ${message}`);
    return toolError(`${code}: ${message}`);
  }
  // A bug in the tool, not the caller: details go to stderr only (host.log redacts the line), and
  // the caller gets a generic message that cannot quote a value.
  const invalid = (problem: string): CallToolResult => {
    host.log(`tool ${tool.name} ${problem}`);
    return toolError(`failed: internal error: ${tool.name} produced an invalid result`);
  };
  // Redact before anything reads the result, so a schema failure never sees or reports a secret.
  // Values only: renaming a key could merge two keys or break a schema.
  /** Strings redaction changed: any at all, and the images are not sent. */
  const masked = { count: 0 };
  let redacted: unknown;
  try {
    redacted = redactValues(toJson(raw), host.redact, masked);
  } catch (err) {
    return invalid(`returned a result that is not JSON: ${describe(err)}`);
  }
  const parsed = await tool.output.safeParseAsync(redacted);
  if (!parsed.success) return invalid(`returned a result that does not match its output schema: ${parsed.error.message}`);
  // What goes on the wire: the declared keys only, as JSON, redacted again in case parsing
  // rewrote a string (`.overwrite`).
  let result: unknown;
  try {
    result = redactValues(toJson(parsed.data), host.redact, masked);
  } catch (err) {
    return invalid(`returned a result that is not JSON: ${describe(err)}`);
  }
  if (!isPlainObject(result)) return invalid('returned a result that is not a JSON object');
  const keyPath = secretKeyPath(result, host.redact, 'result');
  if (keyPath !== undefined) return invalid(`returned an object key with a secret in it, at ${keyPath}`);
  // The SDK validates structuredContent against `output` once more and would send its own message,
  // which can quote a value. Fail here, generically, whenever it would fail there.
  if (!(await tool.output.safeParseAsync(result)).success) {
    return invalid('returned a result that does not match its output schema once its secrets are masked');
  }
  // Fail closed on pixels: the value masked in the text may be on an image too.
  const sent = masked.count > 0 ? [] : images;
  if (sent.length < images.length) host.log(`tool ${tool.name}: ${images.length} attached image(s) not sent: redaction masked a value in its result`);
  return { content: [{ type: 'text', text: JSON.stringify(result) }, ...sent], structuredContent: result };
}

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** `value` as JSON would carry it (`toJSON` applied, `undefined` members dropped). Throws if it is not JSON. */
function toJson(value: unknown): unknown {
  const text = JSON.stringify(value);
  if (text === undefined) throw new Error(`${typeof value} is not a JSON value`);
  return JSON.parse(text) as unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** A JSON value with `redact` applied to every string value; `changed.count` counts the strings it changed. Keys are kept as they are. */
function redactValues(value: unknown, redact: (text: string) => string, changed: { count: number }): unknown {
  if (typeof value === 'string') {
    const out = redact(value);
    if (out !== value) changed.count++;
    return out;
  }
  if (Array.isArray(value)) return value.map((item) => redactValues(item, redact, changed));
  if (isPlainObject(value)) {
    // fromEntries defines own properties, so a `__proto__` key stays data.
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactValues(item, redact, changed)]));
  }
  return value;
}

/** The path of the first object key in a JSON value that `redact` would change, if any. */
function secretKeyPath(value: unknown, redact: (text: string) => string, path: string): string | undefined {
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      const found = secretKeyPath(item, redact, `${path}[${i}]`);
      if (found !== undefined) return found;
    }
  } else if (isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      const here = `${path}.${redact(key)}`;
      if (redact(key) !== key) return here;
      const found = secretKeyPath(item, redact, here);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

interface ZodNode {
  _zod: { def: Record<string, unknown> & { type: string }; innerType?: unknown };
}

function isZodNode(value: unknown): value is ZodNode {
  return typeof value === 'object' && value !== null && '_zod' in value && typeof (value as ZodNode)._zod?.def?.type === 'string';
}

/**
 * Paths (`input.options.device`) of the objects nested in `input` that accept unknown keys (strip,
 * loose or catchall). The walk follows every schema in each node's definition (optional, array,
 * union, record, pipe, lazy, ...), so it needs no list of wrapper kinds. `input` itself is exempt:
 * `registerTools` registers it `.strict()`.
 *
 * A lazy schema is resolved once per getter and its schema checked once, so a recursive one ends
 * the walk even when each resolution builds new schemas (`const tree = () => z.strictObject({
 * children: z.array(z.lazy(tree)) })`).
 */
function nonStrictObjects(input: z.ZodObject): string[] {
  const found: string[] = [];
  const seen = new Set<unknown>();
  const visit = (node: ZodNode, path: string, root: boolean): void => {
    if (seen.has(node)) return;
    seen.add(node);
    const def = node._zod.def;
    if (def.type === 'lazy') {
      if (seen.has(def.getter)) return;
      seen.add(def.getter);
      // zod's own resolution (cached on the definition): the schema calls are validated against.
      const inner = node._zod.innerType;
      if (isZodNode(inner)) visit(inner, path, false);
      return;
    }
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
