/**
 * `apollo-run doctor`: what keeps this machine from running tests, each problem with its fix. The
 * checks are `runDoctor` from @apollo-run/runner, the same ones the MCP server's `diagnose` tool runs.
 * Read-only: host commands are version and list calls; key variables are named, never shown.
 */
import { parseArgs } from 'node:util';
import type { Platform } from '@apollo-run/devices';
import type { Env } from '@apollo-run/providers';
import { runDoctor, type DoctorCheck, type DoctorOptions, type DoctorReport, type DoctorStatus } from '@apollo-run/runner';

/** At least one check failed: tests cannot run as things are. */
export const EXIT_DOCTOR_FAILED = 1;
const EXIT_USAGE = 2;

export const DOCTOR_USAGE = `Usage: apollo-run doctor [--platform android|ios] [--json]

Check what running tests on this machine needs, and say how to fix each problem: Node.js, the
workspace and its env files, the models config and provider keys (variable names only), driver
install consent, adb, the Android SDK and devices, the driver builds, scrcpy, Xcode, iOS
simulators and devices, and mitmdump. Nothing is changed: every check is a version or list call.

  --platform android|ios  Only the checks for this platform, plus the common ones
  --json                  Print the report as JSON
  -h, --help              Show this help

Exit codes: 0 no check failed (warnings allowed), 1 a check failed, 2 usage error or the checks could not run.
`;

export interface DoctorCommandDeps {
  cwd: string;
  home: string;
  env: Env;
  userConfigPath?: string;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  signal?: AbortSignal;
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
  let values: { platform?: string; json?: boolean; help?: boolean };
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: { platform: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
      allowPositionals: false,
      strict: true,
    }));
  } catch (err) {
    deps.stderr.write(`apollo-run doctor: ${err instanceof Error ? err.message : String(err)}\n\n${DOCTOR_USAGE}`);
    return EXIT_USAGE;
  }
  if (values.help) {
    deps.stdout.write(DOCTOR_USAGE);
    return 0;
  }
  if (values.platform !== undefined && values.platform !== 'android' && values.platform !== 'ios') {
    deps.stderr.write(`apollo-run doctor: --platform must be android or ios, got "${values.platform}"\n`);
    return EXIT_USAGE;
  }
  const platform = values.platform as Platform | undefined;
  const doctor = deps.runDoctor ?? runDoctor;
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
    });
  } catch (err) {
    deps.stderr.write(`apollo-run doctor: the checks could not run: ${err instanceof Error ? err.message : String(err)}\n`);
    return EXIT_USAGE;
  }
  deps.stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
  return report.ok ? 0 : EXIT_DOCTOR_FAILED;
}
