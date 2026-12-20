/**
 * `apollo-run report [dir]`: serve a run's artifacts in the local report viewer (@apollo-run/report-web)
 * on loopback, print the URL to open, and keep serving until Ctrl-C.
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { ReportServer, ServeReportOptions } from '@apollo-run/report-web';

export const REPORT_USAGE = `Usage: apollo-run report [dir] [--port <n>]

Open a run's reports in the local report viewer: steps, screenshots, verdicts, cost, video.

  dir           The artifacts dir of a run (default ./artifacts, what "apollo-run run" writes)
  --port <n>    Serve on this port, 1 to 65535 (default: a free one)
  -h, --help    Show this help

The viewer listens on 127.0.0.1 only and needs the token in the printed URL. Ctrl-C stops it.
`;

const EXIT_USAGE = 2;

type StopSignal = 'SIGINT' | 'SIGTERM';

export interface ReportCommandDeps {
  cwd: string;
  stdout: { write(s: string): unknown };
  stderr: { write(s: string): unknown };
  signals: {
    on(signal: StopSignal, listener: (signal: NodeJS.Signals) => void): unknown;
    off(signal: StopSignal, listener: (signal: NodeJS.Signals) => void): unknown;
  };
  /** Default: serveReport from @apollo-run/report-web. */
  serveReport?(opts: ServeReportOptions): Promise<ReportServer>;
}

export async function reportCommand(args: string[], deps: ReportCommandDeps): Promise<number> {
  let values: { port?: string; help?: boolean };
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args,
      options: { port: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: true,
      strict: true,
    }));
  } catch (err) {
    deps.stderr.write(`apollo-run report: ${err instanceof Error ? err.message : String(err)}\n\n${REPORT_USAGE}`);
    return EXIT_USAGE;
  }
  if (values.help) {
    deps.stdout.write(REPORT_USAGE);
    return 0;
  }
  if (positionals.length > 1) {
    deps.stderr.write(`apollo-run report: give one artifacts dir, got ${positionals.length}\n\n${REPORT_USAGE}`);
    return EXIT_USAGE;
  }
  let port = 0;
  if (values.port !== undefined) {
    port = Number(values.port);
    if (!/^\d+$/.test(values.port) || port < 1 || port > 65535) {
      deps.stderr.write(`apollo-run report: --port must be a port number from 1 to 65535, got "${values.port}"\n`);
      return EXIT_USAGE;
    }
  }
  const dir = path.resolve(deps.cwd, positionals[0] ?? 'artifacts');
  const found = await stat(dir).catch(() => undefined);
  if (!found?.isDirectory()) {
    deps.stderr.write(
      `apollo-run report: no artifacts dir at ${dir}. Run "apollo-run run" first, or name the dir its --artifacts wrote to.\n`,
    );
    return EXIT_USAGE;
  }

  const serve = deps.serveReport ?? (await import('@apollo-run/report-web')).serveReport;
  let server: ReportServer;
  try {
    server = await serve({ dir, port });
  } catch (err) {
    deps.stderr.write(`apollo-run report: could not start the viewer: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_USAGE;
  }
  deps.stdout.write(`Report for ${dir}\nOpen ${server.url}\nPress Ctrl-C to stop.\n`);

  await new Promise<void>((resolve) => {
    const stop = (): void => {
      deps.signals.off('SIGINT', stop);
      deps.signals.off('SIGTERM', stop);
      resolve();
    };
    deps.signals.on('SIGINT', stop);
    deps.signals.on('SIGTERM', stop);
  });
  await server.close().catch((err: unknown) => {
    deps.stderr.write(`apollo-run report: stopping the viewer: ${err instanceof Error ? err.message : String(err)}\n`);
  });
  return 0;
}
