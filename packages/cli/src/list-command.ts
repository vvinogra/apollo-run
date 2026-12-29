/**
 * `apollo-run list` and `apollo-run devices`: the read-only listings the MCP server's `list_tests`
 * and `list_devices` tools give, for a shell or a CI script. With `--json` stdout is one JSON
 * document, the listing or, when there is none to print, the error document.
 */
import type { DeviceInfo } from '@apollo-run/devices';
import type { TestListing } from '@apollo-run/spec';
import { EXIT_USAGE, UsageError, commandError, nonEmpty, parseFlags, tagList, usageError, wantsJson } from './args.js';
import { DEVICES_USAGE, LIST_USAGE } from './help.js';

export { DEVICES_USAGE, LIST_USAGE };

/** A file did not compile or the env could not be loaded (the listing is still printed). */
export const EXIT_LIST_PROBLEMS = 2;

/** `schemaVersion` of `apollo-run list --json`: the listing's shape (TestListing of @apollo-run/spec). */
export const LIST_SCHEMA_VERSION = 1;
/** `schemaVersion` of `apollo-run devices --json`. */
export const DEVICES_SCHEMA_VERSION = 1;
/** The devices could not be listed. */
export const EXIT_DEVICES_FAILED = 3;

export interface ListCommandDeps {
  cwd: string;
  home: string;
  /** `--debug` / APOLLO_DEBUG: gets each debug line (main writes it to stderr). */
  debug?: (message: string) => void;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
}

export interface DevicesCommandDeps extends Omit<ListCommandDeps, 'cwd' | 'home'> {
  /** Lists the devices (a device pool's `list`). */
  listDevices(platform: 'android' | 'ios' | undefined): Promise<readonly DeviceInfo[]>;
}

function platformOf(raw: string | undefined): 'android' | 'ios' | undefined {
  if (raw === undefined) return undefined;
  if (raw !== 'android' && raw !== 'ios') throw new UsageError(`--platform must be android or ios, got "${raw}"`);
  return raw;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A `name:` or `description:` as one cell of a table. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim();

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
  if (listing.suiteDetails.length) {
    text += `${text ? '\n' : ''}${table([
      ['SUITE', 'NAME', 'DESCRIPTION'],
      ...listing.suiteDetails.map((s) => [s.id, oneLine(s.name), oneLine(s.description ?? '') || '-']),
    ])}`;
  }
  text += `\n${listing.tests.length} test${listing.tests.length === 1 ? '' : 's'} in ${listing.testsDir} (env ${listing.env ?? 'not loaded'})`;
  text += listing.suites.length ? `; suites: ${listing.suites.join(', ')}\n` : '\n';
  for (const p of listing.problems) text += `problem: ${p.file ? `${p.file}: ` : ''}${p.message}\n`;
  return text;
}

export async function listCommand(args: readonly string[], deps: ListCommandDeps): Promise<number> {
  // With --json stdout is one JSON document, also for an error (a mistyped flag among them).
  const json = wantsJson(args) ? deps.stdout : undefined;
  let values: { suite?: string; tag?: string[]; 'exclude-tag'?: string[]; platform?: string; env?: string; json?: boolean; debug?: boolean; help?: boolean };
  let positionals: string[];
  let platform: 'android' | 'ios' | undefined;
  let tags: string[] | undefined;
  let excludeTags: string[] | undefined;
  try {
    ({ values, positionals } = parseFlags({
      args: [...args],
      allowPositionals: true,
      strict: true,
      options: {
        suite: { type: 'string' },
        tag: { type: 'string', multiple: true },
        'exclude-tag': { type: 'string', multiple: true },
        platform: { type: 'string' },
        env: { type: 'string' },
        json: { type: 'boolean' },
        debug: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    }));
    platform = platformOf(values.platform);
    nonEmpty('suite', values.suite);
    tags = tagList('tag', values.tag);
    excludeTags = tagList('exclude-tag', values['exclude-tag']);
    nonEmpty('env', values.env);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    return usageError(deps.stderr, 'list', err.message, 'list', json);
  }
  if (values.help) {
    deps.stdout.write(LIST_USAGE);
    return 0;
  }
  let listing: TestListing;
  // Loaded here, after the flags are checked: a usage error does not wait for the test compiler.
  const { findWorkspace, listWorkspaceTests, loadSuite } = await import('@apollo-run/spec');
  let stage: 'workspace' | 'suite' | 'plan' = 'workspace';
  try {
    const ws = await findWorkspace(deps.cwd, { home: deps.home });
    deps.debug?.(`list: workspace ${ws.root} (tests ${ws.testsDir}, suites ${ws.suitesDir}, env ${ws.envDir}, config ${ws.configPath ?? 'none'}), found from ${deps.cwd}`);
    for (const warning of ws.configWarnings) deps.stderr.write(`warning: ${warning}\n`);
    stage = 'suite';
    const suite = values.suite !== undefined ? await loadSuite(ws, values.suite, deps.cwd) : undefined;
    stage = 'plan';
    listing = await listWorkspaceTests(ws, {
      cwd: deps.cwd,
      ...(positionals.length ? { tests: positionals } : {}),
      ...(suite ? { suite } : {}),
      ...(tags ? { tags } : {}),
      ...(excludeTags ? { excludeTags } : {}),
      ...(platform ? { platform } : {}),
      ...(values.env !== undefined ? { env: values.env } : {}),
    });
  } catch (err) {
    // The code a run gives the same error (no workspace, a path that names no test): the catalogue
    // is one small module, loaded only now.
    const { loaderError } = await import('@apollo-run/runner/error-codes');
    const { sanitizeForTerminal } = await import('@apollo-run/security');
    const error = loaderError(stage, err);
    // The message can quote a workspace file (a suite's name).
    return commandError({ stderr: deps.stderr, json, debug: deps.debug }, 'list', { ...error, message: sanitizeForTerminal(error.message) }, EXIT_USAGE);
  }
  if (deps.debug) {
    const files = new Set(listing.tests.map((t) => t.file));
    deps.debug(`list: read ${files.size} test file${files.size === 1 ? '' : 's'} under ${listing.testsDir} with env ${listing.env ?? 'not loaded'}: ${listing.tests.length} tests, ${listing.suites.length} suites, ${listing.problems.length} problems`);
  }
  if (listing.warnings.length) {
    const { sanitizeForTerminal } = await import('@apollo-run/security');
    for (const w of listing.warnings) deps.stderr.write(sanitizeForTerminal(`warning: ${w.file}: ${w.message}\n`));
  }
  if (values.json) {
    deps.stdout.write(`${JSON.stringify({ schemaVersion: LIST_SCHEMA_VERSION, ...listing }, null, 2)}\n`);
  } else {
    // Names, descriptions, tags and messages come from the repository's files.
    const { sanitizeForTerminal } = await import('@apollo-run/security');
    deps.stdout.write(sanitizeForTerminal(formatListing(listing)));
  }
  return listing.problems.length ? EXIT_LIST_PROBLEMS : 0;
}

export async function devicesCommand(args: readonly string[], deps: DevicesCommandDeps): Promise<number> {
  const json = wantsJson(args) ? deps.stdout : undefined;
  let values: { platform?: string; json?: boolean; debug?: boolean; help?: boolean };
  let platform: 'android' | 'ios' | undefined;
  try {
    ({ values } = parseFlags({
      args: [...args],
      allowPositionals: false,
      strict: true,
      options: { platform: { type: 'string' }, json: { type: 'boolean' }, debug: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
    }));
    platform = platformOf(values.platform);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    return usageError(deps.stderr, 'devices', err.message, 'devices', json);
  }
  if (values.help) {
    deps.stdout.write(DEVICES_USAGE);
    return 0;
  }
  let devices;
  deps.debug?.(`devices: listing ${platform ?? 'android and ios'} devices`);
  try {
    const listed = await deps.listDevices(platform);
    const { shownDevice } = await import('@apollo-run/devices');
    devices = listed.filter((d) => !platform || d.platform === platform).map(shownDevice);
  } catch (err) {
    deps.debug?.(`devices: the listing failed: ${messageOf(err)}`);
    const { codedError } = await import('@apollo-run/runner/error-codes');
    return commandError({ stderr: deps.stderr, json, debug: deps.debug }, 'devices', codedError('device_listing_failed', messageOf(err)), EXIT_DEVICES_FAILED);
  }
  deps.debug?.(`devices: ${devices.length} found${devices.length ? `: ${devices.map((d) => `${d.id} (${d.platform} ${d.kind}, ${d.state ?? 'ready'})`).join(', ')}` : ''}`);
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
    deps.stdout.write(`${JSON.stringify({ schemaVersion: DEVICES_SCHEMA_VERSION, devices: rows }, null, 2)}\n`);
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
