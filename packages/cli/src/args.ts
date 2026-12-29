/**
 * Argument parsing shared by every command: node:util `parseArgs` in strict mode, with its errors
 * turned into one clean line (parseArgs's own text explains `--` and positionals at length) and a
 * "did you mean" when the flag is close to a real one; and the one form every error of the CLI is
 * written in, as text and as the error document of `--json`. Loads nothing but node:util, so a
 * usage error costs no more than `--version`.
 */
import { parseArgs, type ParseArgsConfig } from 'node:util';

export const EXIT_USAGE = 2;

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export interface Output {
  write(text: string): unknown;
  /** A stream says so when a write failed. */
  on?(event: 'error', listener: (error: NodeJS.ErrnoException) => void): unknown;
  /** A terminal (process.stdout and process.stderr say so): colour and the run's status line are for one only. */
  isTTY?: boolean;
  /** The terminal's width, when it is one. */
  columns?: number;
}

/**
 * Edit distance where a swap of two neighbours counts once (optimal string alignment), so
 * `rnu` is one step from `run`.
 */
export function editDistance(a: string, b: string): number {
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2]! + 1);
      row.push(d);
    }
    prev2 = prev;
    prev = row;
  }
  return prev[b.length]!;
}

/**
 * The candidate `input` was most likely meant to be: the nearest one within a third of its length
 * (at most 3 edits), else the only candidate `input` starts (3 letters or more: `--record` for
 * `--record-video`). Undefined when nothing is close; the first wins a tie.
 */
export function closest(input: string, candidates: readonly string[]): string | undefined {
  const wanted = input.toLowerCase();
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const d = editDistance(wanted, candidate.toLowerCase());
    if (d < bestDistance) [best, bestDistance] = [candidate, d];
  }
  if (best !== undefined && bestDistance <= Math.min(3, Math.max(1, Math.floor(Math.max(wanted.length, best.length) / 3)))) return best;
  if (wanted.length < 3) return undefined;
  const starts = candidates.filter((c) => c.toLowerCase().startsWith(wanted));
  return starts.length === 1 ? starts[0] : undefined;
}

/** `. Did you mean "x"?` to end a message with, or nothing. */
export function didYouMean(suggestion: string | undefined): string {
  return suggestion === undefined ? '' : `. Did you mean "${suggestion}"?`;
}

type Tokens = NonNullable<ReturnType<typeof parseArgs>['tokens']>;

/** What parseArgs saw in `config.args`, one token per flag and positional; empty when it cannot tell. */
function tokensOf(config: ParseArgsConfig): Tokens {
  try {
    // Non-strict parsing never throws: it reports what it saw, and the checks are ours.
    return parseArgs({ args: [...(config.args ?? [])], options: config.options ?? {}, strict: false, allowPositionals: true, tokens: true }).tokens ?? [];
  } catch {
    return [];
  }
}

/** The first single-value flag given twice: parseArgs would keep the last value and say nothing. */
function repeatedFlag(config: ParseArgsConfig): string | undefined {
  const options = config.options ?? {};
  const seen = new Set<string>();
  for (const token of tokensOf(config)) {
    if (token.kind !== 'option' || !Object.hasOwn(options, token.name)) continue;
    const spec = options[token.name]!;
    if (spec.type !== 'string' || spec.multiple) continue;
    if (seen.has(token.name)) return token.rawName;
    seen.add(token.name);
  }
  return undefined;
}

/** What is wrong with `config.args`, in one line that names the flag as the user typed it. */
function parseProblem(config: ParseArgsConfig, err: unknown): string {
  const options = config.options ?? {};
  for (const token of tokensOf(config)) {
    if (token.kind === 'option-terminator') continue;
    if (token.kind === 'positional') {
      if (!config.allowPositionals) return `unexpected argument "${token.value}"`;
      continue;
    }
    const spec = Object.hasOwn(options, token.name) ? options[token.name] : undefined;
    if (!spec) {
      const long = token.rawName.startsWith('--');
      return `unknown option "${token.rawName}"${didYouMean(long ? withDashes(closest(token.name, Object.keys(options))) : undefined)}`;
    }
    if (spec.type === 'string') {
      if (token.value === undefined) return `${token.rawName} needs a value`;
      if (!token.inlineValue && token.value.length > 1 && token.value.startsWith('-')) {
        return `${token.rawName} needs a value, got "${token.value}" (for a value that starts with a dash, write ${token.rawName}=${token.value})`;
      }
    } else if (token.value !== undefined) {
      return `${token.rawName} takes no value, got "${token.value}"`;
    }
  }
  // Something parseArgs refuses that the checks above do not know: its first sentence, no more.
  const text = err instanceof Error ? err.message : String(err);
  return text.split(/\.\s|\n/)[0]!.replace(/\.$/, '');
}

const withDashes = (name: string | undefined): string | undefined => (name === undefined ? undefined : `--${name}`);

/**
 * `parseArgs(config)`, throwing a UsageError with a one-line message instead of parseArgs's own
 * error, and for a single-value flag given twice. Pass `strict: true`, as every command does.
 */
export function parseFlags<T extends ParseArgsConfig>(config: T): ReturnType<typeof parseArgs<T>> {
  let parsed: ReturnType<typeof parseArgs<T>>;
  try {
    parsed = parseArgs(config);
  } catch (err) {
    throw new UsageError(parseProblem(config, err));
  }
  const repeated = repeatedFlag(config);
  if (repeated !== undefined) throw new UsageError(`${repeated} is given more than once`);
  return parsed;
}

/** `-h`, alone or grouped with `-q`, the only other short flag (`-qh`, `-hq`). */
const SHORT_HELP = /^-q*h[hq]*$/;

/** Whether `-h` or `--help` is among `args` (before a `--`): the command then only shows its help. */
export function wantsHelp(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') return false;
    if (arg === '--help' || SHORT_HELP.test(arg)) return true;
  }
  return false;
}

/** `--tag a,b --tag c`: every tag once, in order. An empty tag is a usage error. */
export function tagList(flag: string, raw: readonly string[] | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const tags = raw.flatMap((v) => v.split(',')).map((t) => t.trim());
  if (tags.some((t) => t === '')) throw new UsageError(`--${flag} takes tag names, comma-separated; got "${raw.join('", "')}"`);
  return [...new Set(tags)];
}

/** `value`, unless the flag was given an empty or blank one: a usage error. */
export function nonEmpty(flag: string, value: string | undefined): string | undefined {
  if (value !== undefined && value.trim() === '') throw new UsageError(`--${flag} must not be empty`);
  return value;
}

/** Whether `--json` is among `args` (before a `--`): the command's stdout is then one JSON document, an error included. */
export function wantsJson(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') return false;
    if (arg === '--json') return true;
  }
  return false;
}

/** An error as the CLI shows it: what went wrong, and what to do next when there is something to say. */
export interface ShownError {
  message: string;
  hint?: string | null;
}

/** An error with its code (openspec/specs/cli-setup, "Error codes"), as the error document carries it. */
export interface CodedShownError extends ShownError {
  code: string;
  hint: string | null;
  retryable: boolean;
}

/**
 * Errors as text (openspec/specs/cli-setup, "Errors in text"): `apollo-run <command>: <message>`,
 * then the hint on a line of its own. Errors that follow each other with the same hint share one
 * hint line, after the last of them. `command` is the words after `apollo-run`; empty for the CLI
 * itself. The code is not part of the text: text is for a person, and `--json` carries the code.
 */
export function errorText(command: string, errors: readonly ShownError[]): string {
  let text = '';
  errors.forEach((error, i) => {
    text += `apollo-run${command ? ` ${command}` : ''}: ${error.message}\n`;
    if (error.hint && error.hint !== errors[i + 1]?.hint) text += `${error.hint}\n`;
  });
  return text;
}

/** `schemaVersion` of the error document (CLI_ERROR_SCHEMA_VERSION in @apollo-run/runner; a test holds the two equal). */
export const ERROR_DOCUMENT_VERSION = 1;

/**
 * The error document, as text: what a command with `--json` writes to stdout when it cannot write
 * its own document. The same shape as `errorDocument` of @apollo-run/runner/error-codes, built here
 * so that a usage error loads nothing.
 */
export function errorDocumentText(error: CodedShownError, exitCode: number): string {
  const { code, message, hint, retryable } = error;
  return `${JSON.stringify({ schemaVersion: ERROR_DOCUMENT_VERSION, exitCode, error: { code, message, hint, retryable } }, null, 2)}\n`;
}

/**
 * The two codes the entry reports without loading the catalogue (ERROR_CODES in
 * @apollo-run/runner/error-codes): a usage error and an unexpected error must cost no more than
 * `--version`, and work where no other package can be resolved. A test holds them to the catalogue.
 */
export const ENTRY_ERROR_CODES = {
  usage_error: { exitCode: EXIT_USAGE, retryable: false },
  internal_error: { exitCode: EXIT_USAGE, retryable: false },
} as const;

/**
 * A usage error on stderr: `apollo-run <command>: <message>`, then where the options are. `command`
 * is the words after `apollo-run` (`run`, `mcp install`); empty for the CLI itself. With `json`
 * (the command was given `--json`: its stdout) the error document goes there too, code
 * `usage_error`. Returns EXIT_USAGE.
 */
export function usageError(stderr: Output, command: string, message: string, helpCommand = command, json?: Output): number {
  const hint = `Run "apollo-run${helpCommand ? ` ${helpCommand}` : ''} --help" for usage.`;
  stderr.write(errorText(command, [{ message, hint }]));
  json?.write(errorDocumentText({ code: 'usage_error', message, hint, retryable: ENTRY_ERROR_CODES.usage_error.retryable }, EXIT_USAGE));
  return EXIT_USAGE;
}

/**
 * An error of a command that is not a usage error: its text on `stderr`, with `json` (the command
 * was given `--json`: its stdout) the error document there, and with `debug` a line that names the
 * code. Returns `exitCode`.
 */
export function commandError(
  out: { stderr: Output; json?: Output | undefined; debug?: ((message: string) => void) | undefined },
  command: string,
  error: CodedShownError,
  exitCode: number,
): number {
  out.debug?.(codeLine(error, exitCode));
  out.stderr.write(errorText(command, [error]));
  out.json?.write(errorDocumentText(error, exitCode));
  return exitCode;
}

/** The debug line of an error: its code, the exit code it stands for and whether it can be retried. */
export function codeLine(error: { code: string; retryable: boolean; warning?: boolean }, exitCode: number | null): string {
  return `error code ${error.code}: ${error.warning || exitCode === null ? 'a warning, no exit code' : `exit code ${exitCode}`}, ${error.retryable ? 'retryable' : 'not retryable'}`;
}
