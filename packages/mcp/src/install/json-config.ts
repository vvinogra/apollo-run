/**
 * Adds or removes one server entry in a JSON MCP config (`mcpServers` or `servers`), keeping every
 * other key of the file. The file is parsed and written again with the indentation, line breaks
 * and final newline it had; a file that does not parse is an error and is never written.
 */
import { isDeepStrictEqual } from 'node:util';
import { TRANSPORT_KEYS } from './clients.js';

/** A config file the installer will not edit: not valid JSON or TOML, or not shaped as expected. */
export class ConfigFileError extends Error {
  override readonly name = 'ConfigFileError';
}

type JsonObject = Record<string, unknown>;

const isObject = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

/** How a JSON file is laid out, so a rewrite keeps it. */
interface JsonStyle {
  indent: string;
  eol: string;
  finalNewline: boolean;
}

function styleOf(text: string): JsonStyle {
  const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? '  ';
  return { indent, eol: text.includes('\r\n') ? '\r\n' : '\n', finalNewline: text === '' || /\n$/.test(text) };
}

function serialize(value: JsonObject, style: JsonStyle): string {
  const body = JSON.stringify(value, null, style.indent).replace(/\n/g, style.eol);
  return style.finalNewline ? body + style.eol : body;
}

/** The file's object; an empty file is `{}`. */
export function parseJsonConfig(text: string, file: string): JsonObject {
  if (text.trim() === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // JSON with comments (VS Code and Gemini CLI accept them) lands here too: a rewrite would drop them.
    throw new ConfigFileError(`${file} is not valid JSON (${err instanceof Error ? err.message : String(err)}); comments and trailing commas are not supported`);
  }
  if (!isObject(parsed)) throw new ConfigFileError(`${file} is not a JSON object`);
  return parsed;
}

function servers(config: JsonObject, container: string, file: string): JsonObject | undefined {
  const value = Object.hasOwn(config, container) ? config[container] : undefined;
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new ConfigFileError(`${file}: "${container}" is not an object`);
  return value;
}

export interface JsonEdit {
  /** The new file, or the old one when nothing changes. */
  content: string;
  action: 'updated' | 'unchanged' | 'removed' | 'absent';
  /** Our entry before and after (undefined: none). */
  before?: unknown;
  after?: unknown;
}

/**
 * Sets `<container>.<name>` to `entry`. Keys of an existing entry that are not transport keys
 * (`env`, `disabled`, ...) are kept. Unchanged when the entry would stay the same.
 */
export function upsertJsonServer(text: string, file: string, container: string, name: string, entry: JsonObject): JsonEdit {
  const config = parseJsonConfig(text, file);
  const existing = servers(config, container, file);
  const before = existing && Object.hasOwn(existing, name) ? existing[name] : undefined;
  if (before !== undefined && !isObject(before)) throw new ConfigFileError(`${file}: "${container}.${name}" is not an object`);
  const kept = before ? Object.fromEntries(Object.entries(before).filter(([k]) => !TRANSPORT_KEYS.has(k))) : {};
  const after = { ...entry, ...kept };
  if (before && isDeepStrictEqual(before, after)) return { content: text, action: 'unchanged', before, after };
  const target = existing ?? {};
  target[name] = after;
  if (!existing) config[container] = target;
  return { content: serialize(config, styleOf(text)), action: 'updated', before, after };
}

/** Deletes `<container>.<name>`, leaving the container (even empty) and everything else. */
export function removeJsonServer(text: string, file: string, container: string, name: string): JsonEdit {
  const config = parseJsonConfig(text, file);
  const existing = servers(config, container, file);
  if (!existing || !Object.hasOwn(existing, name)) return { content: text, action: 'absent' };
  const before = existing[name];
  delete existing[name];
  return { content: serialize(config, styleOf(text)), action: 'removed', before };
}

/**
 * Lines that show an entry without leaking what the user put in it: keys the installer owns are
 * shown in full, every other key's value as `(kept)`.
 */
export function describeJsonEntry(entry: unknown, owned: ReadonlySet<string>): string[] {
  if (!isObject(entry)) return [JSON.stringify(entry) ?? 'undefined'];
  const shown = Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, owned.has(k) ? v : '(kept)']));
  return JSON.stringify(shown, null, 2).split('\n');
}
