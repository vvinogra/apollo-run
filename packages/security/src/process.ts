import { spawn } from 'node:child_process';

export interface RunResult { code: number; stdout: string; stderr: string }
export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  input?: string;
  /** Cap captured output so a chatty process cannot exhaust memory (finalrun #158). */
  maxOutputBytes?: number;
}

/**
 * The only sanctioned way to run a host process. Arguments are passed as an
 * array and never through a shell, so values such as package names or URLs
 * cannot inject commands (artemis #55, #99, #139).
 */
export function run(file: string, args: readonly string[], opts: RunOptions = {}): Promise<RunResult> {
  for (const a of [file, ...args]) {
    if (typeof a !== 'string' || a.includes('\0')) throw new TypeError(`invalid argument: ${JSON.stringify(a)}`);
  }
  const max = opts.maxOutputBytes ?? 16 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, signal: opts.signal, shell: false, windowsHide: true, timeout: opts.timeoutMs });
    let out = '', err = '';
    child.stdout.on('data', (d: Buffer) => { if (out.length < max) out += d.toString('utf8'); });
    child.stderr.on('data', (d: Buffer) => { if (err.length < max) err += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? -1, stdout: out, stderr: err }));
    if (opts.input !== undefined) child.stdin.end(opts.input); else child.stdin.end();
  });
}

/** Like run, but rejects on a non-zero exit with the command and stderr. */
export async function runChecked(file: string, args: readonly string[], opts: RunOptions = {}): Promise<string> {
  const r = await run(file, args, opts);
  if (r.code !== 0) throw new Error(`${file} ${args.join(' ')} exited ${r.code}: ${r.stderr.trim().slice(0, 2000)}`);
  return r.stdout;
}
