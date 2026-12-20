/**
 * What the CLI writes besides a command's own output: the `--debug` lines of every command, and
 * for `apollo-run run` the progress lines and, on a terminal, the transient status line. Loads
 * nothing: the entry imports it, and `--version` must stay as fast as node.
 *
 * Terminal extras are for a terminal only. A colour code is written only when stderr is a TTY,
 * `NO_COLOR` is unset or empty and `TERM` is not `dumb`; the status line only when stderr is a TTY
 * and `TERM` is not `dumb`. So a pipe or a file never gets an escape sequence or a carriage return.
 */
import type { Output } from './args.js';

type EnvLike = Readonly<Record<string, string | undefined>>;

/** Gets one debug line's text (no prefix, no newline). */
export type DebugLog = (message: string) => void;

/** On for `1` or `true`, as APOLLO_ALLOW_UNVERIFIED_HELPERS is read. */
const truthy = (value: string | undefined): boolean => value === '1' || value === 'true';

/** Whether `--debug` is among `argv` (before a `--`) or `APOLLO_DEBUG` is on. */
export function debugRequested(argv: readonly string[], env: EnvLike): boolean {
  if (truthy(env['APOLLO_DEBUG'])) return true;
  for (const arg of argv) {
    if (arg === '--') return false;
    if (arg === '--debug') return true;
  }
  return false;
}

/** Longest debug line (code units; a cut one ends in `…`). */
export const MAX_DEBUG_LINE = 500;

/** Terminal escape sequences: CSI (`ESC [ ... m`, also as the one C1 byte) and OSC (`ESC ] ... BEL`). */
// eslint-disable-next-line no-control-regex
const ESCAPES = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/gu;
/** Control characters (escape and newline among them), the Unicode line and paragraph separators, and the spaces around them. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu;

/** `text` as one printable line: escape sequences are removed, control characters and line breaks become one space, and it is cut to `max`. */
export function plainLine(text: string, max = MAX_DEBUG_LINE): string {
  const line = text.replace(ESCAPES, '').replace(CONTROL, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * The debug log of one command: each line goes to `stderr` as `debug: +12.345s <text>`, the time
 * since the log was made (the command's start). A run's lines arrive scrubbed (runFromOptions);
 * the other commands log paths, names and the host commands they start.
 */
export function createDebugLog(stderr: Output, now: () => number = () => performance.now()): DebugLog {
  const start = now();
  return (message) => {
    stderr.write(`debug: +${((now() - start) / 1000).toFixed(3)}s ${plainLine(message)}\n`);
  };
}

/** How many columns `text` takes at most: a character that may be drawn wide counts as two. */
function columnsOf(text: string): number {
  let n = 0;
  for (const ch of text) n += ch.codePointAt(0)! >= 0x1100 ? 2 : 1;
  return n;
}

/** `text` cut to fit in `columns` terminal columns (a cut one ends in `…`). */
export function fitColumns(text: string, columns: number): string {
  if (columnsOf(text) <= columns) return text;
  let out = '';
  let used = 1; // the `…`
  for (const ch of text) {
    const w = ch.codePointAt(0)! >= 0x1100 ? 2 : 1;
    if (used + w > columns) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

/** Carriage return and erase-line: back to the start of the status line, with nothing on it. */
const ERASE_LINE = '\r\u001b[2K';

export interface RunOutputOptions {
  stdout: Output;
  stderr: Output;
  env: EnvLike;
  /** `--quiet`: no progress lines and no status line. */
  quiet?: boolean;
  /** `--debug`: no status line (the debug lines say each step). */
  debug?: boolean;
}

export interface RunOutput {
  /** Write through these during the run: each write first erases the status line, and draws it again after. */
  stdout: Output;
  stderr: Output;
  /** Where the run's progress lines go; undefined with `--quiet`. */
  progress?: { line(text: string): void; color: boolean; status?(text: string | undefined): void };
  /** Erase the status line for good (the run is over). */
  close(): void;
}

/**
 * The streams of one `apollo-run run`. Progress lines go to stderr, one per line. When stderr is a
 * terminal the step each running test is on is kept on one transient last line: it is written
 * with a carriage return and erase-line only (the cursor never moves up), cut to the terminal's
 * width so it cannot wrap, erased before anything else is written to the terminal and drawn again
 * after. When stderr is not a terminal nothing of it is written.
 */
export function createRunOutput(opts: RunOutputOptions): RunOutput {
  const { stdout, stderr, env } = opts;
  const terminal = stderr.isTTY === true && env['TERM'] !== 'dumb';
  const color = terminal && !env['NO_COLOR'];
  const transient = terminal && !opts.quiet && !opts.debug;

  /** The status text to show, and whether it is on screen now. */
  let status: string | undefined;
  let drawn = false;
  /** The terminal holds a line without its newline: the status line waits for it to end. */
  let midLine = false;

  const erase = (): void => {
    if (!drawn) return;
    stderr.write(ERASE_LINE);
    drawn = false;
  };
  const draw = (): void => {
    if (!transient || drawn || midLine || status === undefined) return;
    // One column short of the width: a full last column makes some terminals wrap.
    stderr.write(`${ERASE_LINE}${fitColumns(status, Math.max(20, (stderr.columns ?? 80) - 1))}`);
    drawn = true;
  };

  const through = (target: Output, sharesTerminal: boolean): Output => {
    if (!transient) return target;
    return {
      ...(target.isTTY !== undefined ? { isTTY: target.isTTY } : {}),
      ...(target.columns !== undefined ? { columns: target.columns } : {}),
      write(text: string): unknown {
        if (!sharesTerminal) return target.write(text);
        erase();
        const result = target.write(text);
        if (text !== '') midLine = !text.endsWith('\n');
        draw();
        return result;
      },
    };
  };
  const err = through(stderr, true);
  // stdout shows on the same terminal unless it is redirected.
  const out = through(stdout, stdout.isTTY === true);

  return {
    stdout: out,
    stderr: err,
    ...(opts.quiet
      ? {}
      : {
          progress: {
            line: (text) => {
              err.write(`${text}\n`);
            },
            color,
            ...(transient
              ? {
                  status: (text: string | undefined) => {
                    const next = text === undefined ? undefined : plainLine(text, 1000);
                    if (next === status) return;
                    status = next;
                    erase();
                    draw();
                  },
                }
              : {}),
          },
        }),
    close: () => {
      status = undefined;
      erase();
    },
  };
}
