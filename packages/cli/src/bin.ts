#!/usr/bin/env node
import { main, unexpectedError } from './main.js';

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.exitCode = unexpectedError(err, process.stderr);
  },
);
