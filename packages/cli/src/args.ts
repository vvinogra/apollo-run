/**
 * Argument parsing shared by every command: node:util `parseArgs` in strict mode, with its errors
 * turned into one clean line (parseArgs's own text explains `--` and positionals at length) and a
 * "did you mean" when the flag is close to a real one. Loads nothing but node:util, so a usage
 * error costs no more than `--version`.
 */
import { parseArgs, type ParseArgsConfig } from 'node:util';

export const EXIT_USAGE = 2;

export class UsageError extends Error {
  override readonly name = 'UsageError';
}

export interface Output {
  write(text: string): unknown;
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

/** What is wrong with `config.args`, in one line that names the flag as the user typed it. */
function parseProblem(config: ParseArgsConfig, err: unknown): string {
  const options = config.options ?? {};
  let tokens: NonNullable<ReturnType<typeof parseArgs>['tokens']> = [];
  try {
    // Non-strict parsing never throws on these: it reports what it saw, and the checks are ours.
    tokens = parseArgs({ args: [...(config.args ?? [])], options, strict: false, allowPositionals: true, tokens: true }).tokens ?? [];
  } catch {
    // The fallback below.
  }
  for (const token of tokens) {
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
 * error. Pass `strict: true`, as every command does.
 */
export function parseFlags<T extends ParseArgsConfig>(config: T): ReturnType<typeof parseArgs<T>> {
  try {
    return parseArgs(config);
  } catch (err) {
    throw new UsageError(parseProblem(config, err));
  }
}

/** Whether `-h` or `--help` is among `args` (before a `--`): the command then only shows its help. */
export function wantsHelp(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === '--') return false;
    if (arg === '-h' || arg === '--help') return true;
  }
  return false;
}

/**
 * A usage error on stderr: `apollo-run <command>: <message>`, then where the options are. `command`
 * is the words after `apollo-run` (`run`, `mcp install`); empty for the CLI itself. Returns EXIT_USAGE.
 */
export function usageError(stderr: Output, command: string, message: string, helpCommand = command): number {
  stderr.write(`apollo-run${command ? ` ${command}` : ''}: ${message}\nRun "apollo-run${helpCommand ? ` ${helpCommand}` : ''} --help" for usage.\n`);
  return EXIT_USAGE;
}
