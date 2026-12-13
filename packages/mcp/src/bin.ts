#!/usr/bin/env node
// appolo-mcp: an MCP server on stdio. stdout carries only JSON-RPC; everything else goes to stderr.
import { homedir } from 'node:os';
import { envSecretRedactor } from './redaction.js';
import { routeConsoleToStderr, runStdio } from './stdio.js';

/** After shutdown, a handle left open (a stuck child, a paused stdin) must not keep the process alive. */
const EXIT_BACKSTOP_MS = 1_000;

routeConsoleToStderr();
runStdio({
  cwd: process.cwd(),
  home: homedir(),
  stdin: process.stdin,
  stdout: process.stdout,
  stderr: process.stderr,
  signals: process,
  redact: envSecretRedactor(process.env),
}).then(
  (code) => {
    process.exitCode = code;
    setTimeout(() => process.exit(code), EXIT_BACKSTOP_MS).unref();
  },
  (err: unknown) => {
    process.stderr.write(`appolo-mcp: unexpected error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  },
);
