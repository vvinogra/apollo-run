/**
 * `apollo-run list` and `apollo-run devices`: the read-only listings the MCP server's `list_tests`
 * and `list_devices` tools give, for a shell or a CI script.
 */
import { parseArgs } from 'node:util';
import type { DeviceInfo } from '@apollo-run/devices';
import { findWorkspace, listWorkspaceTests, type TestListing } from '@apollo-run/spec';

const EXIT_USAGE = 2;
/** A file did not compile or the env could not be loaded (the listing is still printed). */
export const EXIT_LIST_PROBLEMS = 2;

export const LIST_USAGE = `Usage: apollo-run list [paths...] [--tag <list>] [--platform android|ios] [--env <name>] [--json]

List the workspace's tests as "apollo-run run" would compile them: id, file, tags, platforms and
device roles, plus the suites. Runs nothing and reads no secret. A file that does not compile is
listed with its error.

  --tag <list>            Only tests with one of these tags, comma-separated (repeat to add)
  --platform android|ios  Only tests that can run on this platform
  --env <name>            Env name or file the tests are compiled with (default: dev, or the only env)
  --json                  Print the listing as JSON
  -h, --help              Show this help

Exit codes: 0 listed, 2 usage error, no workspace, or a file that does not compile.
`;

export const DEVICES_USAGE = `Usage: apollo-run devices [--platform android|ios] [--json]

List the Android devices and emulators (adb) and the iOS simulators and devices this machine can
test on, with their state. Pass a ready device's id to "apollo-run run --device".

  --platform android|ios  Only devices of this platform (the other platform's tools are not called)
  --json                  Print the devices as JSON
  -h, --help              Show this help

Exit codes: 0 listed, 2 usage error, 3 the devices could not be listed.
`;

export interface ListCommandDeps {
  cwd: string;
  home: string;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

export interface DevicesCommandDeps extends Omit<ListCommandDeps, 'cwd' | 'home'> {
  /** Lists the devices (a device pool's `list`). */
  listDevices(platform: 'android' | 'ios' | undefined): Promise<readonly DeviceInfo[]>;
}

function platformOf(raw: string | undefined): 'android' | 'ios' | undefined {
  if (raw === undefined) return undefined;
  if (raw !== 'android' && raw !== 'ios') throw new Error(`--platform must be android or ios, got "${raw}"`);
  return raw;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** Fixed-width columns, the last one unpadded. */
function table(rows: readonly (readonly string[])[]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(widths[i]!))).join('  ').trimEnd()).join('\n') + '\n';
}

export function formatListing(listing: TestListing): string {
  let text = '';
  if (listing.tests.length) {
    text += table([
      ['ID', 'FILE', 'TAGS', 'PLATFORMS'],
      ...listing.tests.map((t) => [
        t.params ? `${t.id} (${Object.entries(t.params).map(([k, v]) => `${k}=${v}`).join(', ')})` : t.id,
        t.file,
        t.tags.join(',') || '-',
        t.devices ? t.devices.map((d) => `${d.role}:${d.platform ?? 'any'}`).join(' ') : (t.platforms?.join(',') ?? 'any'),
      ]),
    ]);
  }
  text += `\n${listing.tests.length} test${listing.tests.length === 1 ? '' : 's'} in ${listing.testsDir} (env ${listing.env ?? 'not loaded'})`;
  text += listing.suites.length ? `; suites: ${listing.suites.join(', ')}\n` : '\n';
  for (const p of listing.problems) text += `problem: ${p.file ? `${p.file}: ` : ''}${p.message}\n`;
  return text;
}

export async function listCommand(args: readonly string[], deps: ListCommandDeps): Promise<number> {
  let values: { tag?: string[]; platform?: string; env?: string; json?: boolean; help?: boolean };
  let positionals: string[];
  let platform: 'android' | 'ios' | undefined;
  try {
    ({ values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        tag: { type: 'string', multiple: true },
        platform: { type: 'string' },
        env: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
    platform = platformOf(values.platform);
  } catch (err) {
    deps.stderr.write(`apollo-run list: ${messageOf(err)}\n\n${LIST_USAGE}`);
    return EXIT_USAGE;
  }
  if (values.help) {
    deps.stdout.write(LIST_USAGE);
    return 0;
  }
  const tags = values.tag?.flatMap((t) => t.split(',')).map((t) => t.trim()).filter(Boolean);
  let listing: TestListing;
  try {
    const ws = await findWorkspace(deps.cwd, { home: deps.home });
    listing = await listWorkspaceTests(ws, {
      ...(positionals.length ? { tests: positionals } : {}),
      ...(tags?.length ? { tags } : {}),
      ...(platform ? { platform } : {}),
      ...(values.env !== undefined ? { env: values.env } : {}),
    });
  } catch (err) {
    deps.stderr.write(`apollo-run list: ${messageOf(err)}\n`);
    return EXIT_USAGE;
  }
  deps.stdout.write(values.json ? `${JSON.stringify(listing, null, 2)}\n` : formatListing(listing));
  return listing.problems.length ? EXIT_LIST_PROBLEMS : 0;
}

export async function devicesCommand(args: readonly string[], deps: DevicesCommandDeps): Promise<number> {
  let values: { platform?: string; json?: boolean; help?: boolean };
  let platform: 'android' | 'ios' | undefined;
  try {
    ({ values } = parseArgs({
      args: [...args],
      allowPositionals: false,
      strict: true,
      options: { platform: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    }));
    platform = platformOf(values.platform);
  } catch (err) {
    deps.stderr.write(`apollo-run devices: ${messageOf(err)}\n\n${DEVICES_USAGE}`);
    return EXIT_USAGE;
  }
  if (values.help) {
    deps.stdout.write(DEVICES_USAGE);
    return 0;
  }
  let devices;
  try {
    devices = (await deps.listDevices(platform)).filter((d) => !platform || d.platform === platform);
  } catch (err) {
    deps.stderr.write(`apollo-run devices: ${messageOf(err)}\n`);
    return 3;
  }
  const rows = devices.map((d) => ({
    id: d.id,
    platform: d.platform,
    kind: d.kind,
    name: d.name,
    osVersion: d.osVersion,
    state: d.state ?? 'ready',
    stateReason: d.stateReason ?? null,
  }));
  if (values.json) {
    deps.stdout.write(`${JSON.stringify({ devices: rows }, null, 2)}\n`);
  } else if (!rows.length) {
    deps.stdout.write(`No ${platform ? `${platform} ` : ''}devices found. Run "apollo-run doctor" to see why.\n`);
  } else {
    deps.stdout.write(
      table([
        ['ID', 'PLATFORM', 'KIND', 'NAME', 'OS', 'STATE'],
        ...rows.map((d) => [d.id, d.platform, d.kind, d.name, d.osVersion, d.stateReason ? `${d.state}: ${d.stateReason}` : d.state]),
      ]),
    );
  }
  return 0;
}
