/**
 * `apollo-run doctor`: what keeps this machine from running tests, each problem with its fix. The
 * checks are `runDoctor` from @apollo-run/runner, the same ones the MCP server's `diagnose_setup` tool
 * runs.
 * Read-only: host commands are version and list calls; key variables are named, never shown.
 */
import type { Platform } from '@apollo-run/devices';
import type { Env } from '@apollo-run/providers';
import type { DoctorCheck, DoctorOptions, DoctorReport, DoctorStatus } from '@apollo-run/runner';
import { EXIT_USAGE, UsageError, commandError, parseFlags, usageError, wantsJson } from './args.js';
import { DOCTOR_USAGE } from './help.js';

export { DOCTOR_USAGE };

/** At least one check failed: tests cannot run as things are. */
export const EXIT_DOCTOR_FAILED = 1;

export interface DoctorCommandDeps {
  cwd: string;
  home: string;
  env: Env;
  userConfigPath?: string;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  signal?: AbortSignal;
  /** `--debug` / APOLLO_DEBUG: gets each debug line (main writes it to stderr). */
  debug?: (message: string) => void;
  /** Default: runDoctor from @apollo-run/runner. */
  runDoctor?: (opts: DoctorOptions) => Promise<DoctorReport>;
}

const MARK: Record<DoctorStatus, string> = { ok: 'ok  ', warn: 'warn', fail: 'FAIL', skip: 'skip' };

/** One check as text: status, title and summary, then its fix indented below. */
export function formatCheck(check: DoctorCheck): string {
  const where = check.platform ? ` (${check.platform})` : '';
  let text = `[${MARK[check.status]}] ${check.title}${where}: ${check.summary}\n`;
  if (check.fix && check.status !== 'ok' && check.status !== 'skip') text += `       fix: ${check.fix}\n`;
  return text;
}

export function formatReport(report: DoctorReport): string {
  const lines = report.checks.map(formatCheck).join('');
  const { ok, warn, fail, skip } = report.counts;
  const tail = report.ok
    ? warn > 0
      ? 'Ready to run tests; the warnings above are optional or partial.'
      : 'Ready to run tests.'
    : 'Fix the FAIL lines above, then run "apollo-run doctor" again.';
  return `${lines}\n${ok} ok, ${warn} warn, ${fail} fail, ${skip} skipped. ${tail}\n`;
}

export async function doctorCommand(args: readonly string[], deps: DoctorCommandDeps): Promise<number> {
  // With --json stdout is one JSON document, also for an error: the report, or the error document.
  const json = wantsJson(args) ? deps.stdout : undefined;
  let values: { platform?: string; json?: boolean; debug?: boolean; help?: boolean };
  try {
    ({ values } = parseFlags({
      args: [...args],
      options: { platform: { type: 'string' }, json: { type: 'boolean' }, debug: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: false,
      strict: true,
    }));
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    return usageError(deps.stderr, 'doctor', err.message, 'doctor', json);
  }
  if (values.help) {
    deps.stdout.write(DOCTOR_USAGE);
    return 0;
  }
  if (values.platform !== undefined && values.platform !== 'android' && values.platform !== 'ios') {
    return usageError(deps.stderr, 'doctor', `--platform must be android or ios, got "${values.platform}"`, 'doctor', json);
  }
  const platform = values.platform as Platform | undefined;
  // Loaded here, after the flags are checked: a usage error does not wait for the runner.
  const doctor = deps.runDoctor ?? (await import('@apollo-run/runner')).runDoctor;
  if (!values.json) deps.stderr.write('apollo-run doctor: checking this machine (up to a minute)...\n');
  let report: DoctorReport;
  try {
    report = await doctor({
      cwd: deps.cwd,
      ...(deps.home ? { home: deps.home } : {}),
      env: deps.env,
      ...(deps.userConfigPath !== undefined ? { userConfigPath: deps.userConfigPath } : {}),
      ...(platform ? { platform } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...(deps.debug ? { debug: deps.debug } : {}),
    });
  } catch (err) {
    const { codedError } = await import('@apollo-run/runner/error-codes');
    const error = codedError('doctor_failed', `the checks could not run: ${err instanceof Error ? err.message : String(err)}`);
    return commandError({ stderr: deps.stderr, json, debug: deps.debug }, 'doctor', error, EXIT_USAGE);
  }
  deps.debug?.(`doctor: ${report.checks.length} checks: ${report.counts.ok} ok, ${report.counts.warn} warn, ${report.counts.fail} fail, ${report.counts.skip} skipped`);
  deps.stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
  return report.ok ? 0 : EXIT_DOCTOR_FAILED;
}
