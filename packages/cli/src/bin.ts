#!/usr/bin/env node
import { debugRequested, jsonRequested, main, unexpectedError } from './main.js';

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    const argv = process.argv.slice(2);
    // With --json the command's stdout is one JSON document, also now: the error document.
    process.exitCode = unexpectedError(err, process.stderr, { debug: debugRequested(argv, process.env), ...(jsonRequested(argv) ? { json: process.stdout } : {}) });
  },
);
