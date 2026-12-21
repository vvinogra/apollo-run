/**
 * get_app_state's SQLite query, off the server: `node:sqlite` runs synchronously, so a runaway query
 * (an endless recursive CTE, a huge cross join) would freeze the MCP server. It runs in a child
 * Node process instead, killed (SIGKILL) after a timeout or when the tool call is aborted. Not a
 * worker thread: Worker.terminate() cannot stop a thread busy inside SQLite's native code, so the
 * query would keep a core busy and the server could not exit; and SQLite's own memory is outside
 * a worker's V8 limits, while a child's is its own (the OS can kill it, not the server). Its
 * memory is capped twice: `PRAGMA hard_heap_limit` (a query past it fails with "out of memory";
 * only where SQLite counts its memory, which Node's own build does not), and a watchdog thread in
 * the child that kills the process once its resident size passes a limit (SQLite's native code
 * cannot be interrupted from its own thread). The
 * child's source is a string passed with `-e` (argument array, no shell), so it also works from
 * the npm bundle, where this module is part of a chunk and has no file of its own; its input arrives on stdin and its result leaves on stdout as JSON.
 *
 * The child returns at most `maxRows` rows as arrays (duplicate column names stay apart), each
 * cell a number, a string cut to `maxChars`, `{ blob: <bytes> }` or null, and every column's
 * output name and origin column (`SELECT password AS p` keeps `password` as the origin), so the
 * caller can mask by either, and the column names of the whole schema (schemaColumns).
 */
import { spawn } from 'node:child_process';
import { HostRefusal } from './host.js';

/** A query still running after this long is stopped. */
export const DB_QUERY_TIMEOUT_MS = 10_000;
/** SQLite's heap limit in the query process (`PRAGMA hard_heap_limit`). */
export const DB_HEAP_LIMIT_BYTES = 256 * 1024 * 1024;
/** The query process is killed once its resident size passes this (the heap limit, Node and SQLite's page cache). */
export const DB_PROCESS_MEMORY_BYTES = DB_HEAP_LIMIT_BYTES + 256 * 1024 * 1024;

export type SqliteCell = number | string | { blob: number } | null;

export interface SqliteColumn {
  /** The output name (an alias when the query gives one). */
  name: string;
  /** The table column the value comes from, or null for an expression. */
  column: string | null;
}

export interface SqliteQueryResult {
  columns: SqliteColumn[];
  rows: SqliteCell[][];
  /** More rows than maxRows. */
  truncated: boolean;
  /**
   * The column names of every table and view of the database (read before the query), or null
   * when they could not be read (a view over a missing table, a virtual table without its module).
   */
  schemaColumns: string[] | null;
}

// CommonJS (`node -e`). The ExperimentalWarning of node:sqlite is kept off stderr by --no-warnings.
const CHILD_SOURCE = `
'use strict';
const chunks = [];
process.stdin.on('data', (d) => chunks.push(d));
process.stdin.on('end', () => {
  const reply = (m) => process.stdout.write(JSON.stringify(m), () => process.exit(0));
  let sqlite;
  try {
    sqlite = require('node:sqlite');
  } catch (err) {
    reply({ ok: false, kind: 'load', message: String(err && err.message) });
    return;
  }
  const { file, query, maxRows, maxChars, heapLimit, memoryLimit } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  // The watchdog: a thread that runs while the main one is inside SQLite, and kills the process past the limit.
  const { Worker } = require('node:worker_threads');
  const watchdog = new Worker(
    "const { workerData } = require('node:worker_threads'); setInterval(() => { if (process.memoryUsage.rss() > workerData) process.kill(process.pid, 'SIGKILL'); }, 25);",
    { eval: true, workerData: memoryLimit },
  );
  watchdog.unref();
  let db;
  try {
    db = new sqlite.DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA hard_heap_limit=' + String(Math.floor(Number(heapLimit))));
    // Every table's and view's column names, before the query: the caller masks expression columns
    // whenever one of them names a secret (null: they could not be read, so it masks them anyway).
    let schemaColumns = null;
    try {
      schemaColumns = db.prepare("SELECT DISTINCT p.name AS name FROM sqlite_master AS m, pragma_table_info(m.name) AS p WHERE m.type IN ('table', 'view') LIMIT 20000").all().map((r) => String(r.name));
    } catch {}
    const stmt = db.prepare(query);
    if (typeof stmt.setReturnArrays === 'function') stmt.setReturnArrays(true);
    const meta = stmt.columns().map((c) => ({ name: String(c.name), column: c.column == null ? null : String(c.column) }));
    const rows = [];
    let truncated = false;
    for (const raw of stmt.iterate()) {
      if (rows.length >= maxRows) { truncated = true; break; }
      const values = Array.isArray(raw) ? raw : meta.map((c) => raw[c.name]);
      rows.push(values.map((v) => {
        if (v === null || v === undefined) return null;
        if (typeof v === 'number') return Number.isFinite(v) ? v : String(v);
        if (typeof v === 'bigint') return v.toString();
        if (v instanceof Uint8Array) return { blob: v.length };
        const s = String(v);
        return s.length > maxChars ? s.slice(0, maxChars) : s;
      }));
    }
    try { db.close(); } catch {}
    reply({ ok: true, columns: meta, rows, truncated, schemaColumns });
  } catch (err) {
    try { if (db) db.close(); } catch {}
    reply({ ok: false, kind: 'query', message: String(err && err.message) });
  }
});
`;

/** The most bytes read from the child's stdout (rows x columns x maxChars stay far below). */
const MAX_REPLY_BYTES = 64 * 1024 * 1024;

type ChildReply =
  | { ok: true; columns: SqliteColumn[]; rows: SqliteCell[][]; truncated: boolean; schemaColumns: string[] | null }
  | { ok: false; kind: 'load' | 'query'; message: string };

/**
 * Run one (already checked) read-only `query` on the SQLite file `file` in a child Node process.
 * A query error is a HostRefusal (`query failed: ...`, unmasked: the caller masks it); a query
 * still running after `timeoutMs`, or one whose process died (out of memory), is a HostRefusal
 * too; an abort of `signal` kills the process and rejects with the signal's reason.
 */
export function runSqliteQuery(
  file: string,
  query: string,
  opts: { maxRows: number; maxChars: number; timeoutMs?: number; heapLimitBytes?: number; memoryLimitBytes?: number; signal?: AbortSignal },
): Promise<SqliteQueryResult> {
  opts.signal?.throwIfAborted();
  const timeoutMs = opts.timeoutMs ?? DB_QUERY_TIMEOUT_MS;
  return new Promise<SqliteQueryResult>((resolve, reject) => {
    const child = spawn(process.execPath, ['--no-warnings', '--max-old-space-size=256', '-e', CHILD_SOURCE], {
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: {},
    });
    const out: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      fn();
    };
    const onAbort = (): void => finish(() => reject(opts.signal!.reason));
    const timer = setTimeout(() => finish(() => reject(new HostRefusal(
      `query stopped after ${timeoutMs / 1000} s: it ran too long (an endless recursive CTE or a large join?); narrow it with WHERE or LIMIT`,
    ))), timeoutMs);
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => finish(() => reject(err)));
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > MAX_REPLY_BYTES) finish(() => reject(new HostRefusal('query stopped: its result is too large; narrow it with WHERE or LIMIT')));
      else out.push(d);
    });
    child.stdin.on('error', () => undefined);
    child.on('close', (code, sig) => finish(() => {
      let m: ChildReply;
      try {
        m = JSON.parse(Buffer.concat(out).toString('utf8')) as ChildReply;
      } catch {
        reject(new HostRefusal(`query stopped: the SQLite process ended (${sig ?? `exit ${String(code)}`}) without a result, likely out of memory; narrow it with WHERE or LIMIT`));
        return;
      }
      if (m.ok) resolve({ columns: m.columns, rows: m.rows, truncated: m.truncated, schemaColumns: m.schemaColumns ?? null });
      else if (m.kind === 'load') reject(new HostRefusal(`kind "db" needs node:sqlite (Node 22.13 or later; this is Node ${process.versions.node}): ${m.message}`));
      else reject(new HostRefusal(`query failed: ${m.message}`));
    }));
    child.stdin.end(JSON.stringify({ file, query, maxRows: opts.maxRows, maxChars: opts.maxChars, heapLimit: opts.heapLimitBytes ?? DB_HEAP_LIMIT_BYTES, memoryLimit: opts.memoryLimitBytes ?? DB_PROCESS_MEMORY_BYTES }));
  });
}
