/**
 * Tool groups: which tools the server exposes. `get_server_info` and `diagnose_setup` are always
 * there; every other tool belongs to one group, and the user picks the groups when the server
 * starts (`apollo-run mcp serve --tools tests,device`; all of them by default). A tool outside the
 * enabled groups is not registered, so a host that only runs YAML tests does not load the device
 * tools. The list is fixed for the life of the process: nothing is added or removed after start.
 *
 * This module imports nothing, so `apollo-run mcp install` checks `--tools` with it
 * (`@apollo-run/mcp/tool-groups`) without loading the server.
 */

/** The groups, in the order `tools/list` gives their tools. */
export const TOOL_GROUPS = ['tests', 'device', 'debug'] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number];

/** `--tools all`: every group (the default). */
export const ALL_TOOL_GROUPS = 'all';

/** Exposed whatever the groups: they say what the server is and why something does not work. */
export const ALWAYS_ON_TOOLS = ['get_server_info', 'diagnose_setup'] as const;

/** Each group's tools, in the order `tools/list` gives them. */
export const TOOL_GROUP_TOOLS: Readonly<Record<ToolGroup, readonly string[]>> = {
  tests: ['list_tests', 'run_tests', 'get_run', 'answer_run', 'stop_run', 'inspect_trace'],
  device: ['list_devices', 'acquire_device', 'observe_device', 'act_on_device', 'wait_for_condition', 'get_ui_tree', 'install_app', 'save_as_test', 'release_device'],
  debug: ['get_app_logs', 'get_network_requests', 'set_network_faults', 'get_app_state', 'get_app_performance', 'record_screen', 'export_bug_report'],
};

/**
 * What each group is for, in a few words. The CLI's help pages are static text (they load no
 * server code) and say the same; packages/cli/src/mcp-command.test.ts keeps the two alike.
 */
export const TOOL_GROUP_SUMMARIES: Readonly<Record<ToolGroup, string>> = {
  tests: 'list and run YAML tests, follow a run, read its trace',
  device: 'drive a device yourself: observe, act, wait, install a build, save the session as a test',
  debug: 'look inside the app of a device session: logs, requests, network faults, stored data, performance, recordings, bug reports',
};

/**
 * Groups a group cannot work without: every debug tool takes a session that only `acquire_device`
 * gives, so `debug` without `device` would expose tools that cannot be called.
 */
export const TOOL_GROUP_NEEDS: Readonly<Partial<Record<ToolGroup, readonly ToolGroup[]>>> = { debug: ['device'] };

/** A `--tools` value that names no valid selection; the message is one line a usage error can show. */
export class ToolGroupsError extends Error {
  override readonly name = 'ToolGroupsError';
}

const VALID = `the groups are ${TOOL_GROUPS.join(', ')} (or ${ALL_TOOL_GROUPS})`;
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** `groups` without repeats, in TOOL_GROUPS order: `--tools device,tests` and `--tools tests,device` are one selection. */
export function normalizeToolGroups(groups: Iterable<ToolGroup>): ToolGroup[] {
  const wanted = new Set(groups);
  return TOOL_GROUPS.filter((group) => wanted.has(group));
}

/**
 * The selection a group list names, refused when it cannot work: a group that needs another
 * (TOOL_GROUP_NEEDS) without it, or no group at all.
 */
export function checkToolGroups(groups: Iterable<ToolGroup>): ToolGroup[] {
  const selected = normalizeToolGroups(groups);
  if (selected.length === 0) throw new ToolGroupsError(`--tools names no group: ${VALID}`);
  for (const group of selected) {
    const missing = (TOOL_GROUP_NEEDS[group] ?? []).filter((needed) => !selected.includes(needed));
    if (missing.length > 0) {
      throw new ToolGroupsError(
        `--tools ${selected.join(',')} needs the ${missing.join(' and ')} group too (every ${group} tool takes a session that only ` +
          `acquire_device gives): write --tools ${normalizeToolGroups([...selected, ...missing]).join(',')}`,
      );
    }
  }
  return selected;
}

/**
 * The groups the values of `--tools` name: each value a comma-separated list of groups or `all`,
 * the values of a repeated flag taken together. No value at all is every group. Throws
 * ToolGroupsError for an unknown group (`suggest` may name the one that was meant), an empty list,
 * or a selection `checkToolGroups` refuses.
 */
export function parseToolGroups(values: readonly string[], suggest?: (unknown: string, groups: readonly string[]) => string | undefined): ToolGroup[] {
  if (values.length === 0) return [...TOOL_GROUPS];
  const selected: ToolGroup[] = [];
  for (const raw of values.flatMap((value) => value.split(','))) {
    const name = raw.trim();
    if (name === '') throw new ToolGroupsError(`--tools "${values.join(',')}" holds an empty group name: ${VALID}`);
    if (name === ALL_TOOL_GROUPS) selected.push(...TOOL_GROUPS);
    else if ((TOOL_GROUPS as readonly string[]).includes(name)) selected.push(name as ToolGroup);
    else {
      const meant = suggest?.(name, [...TOOL_GROUPS, ALL_TOOL_GROUPS]);
      throw new ToolGroupsError(`--tools: unknown group "${name}"${meant === undefined ? `: ${VALID}` : `. Did you mean "${meant}"? ${capital(VALID)}`}`);
    }
  }
  return checkToolGroups(selected);
}

/** Whether `groups` is every group: then `--tools` is left out of an installed entry. */
export function isEveryToolGroup(groups: readonly ToolGroup[]): boolean {
  return TOOL_GROUPS.every((group) => groups.includes(group));
}

/** Every selection `checkToolGroups` accepts, smallest first: what the tests check one by one. */
export function validToolGroupSelections(): ToolGroup[][] {
  const selections: ToolGroup[][] = [];
  for (let bits = 1; bits < 1 << TOOL_GROUPS.length; bits++) {
    const selection = TOOL_GROUPS.filter((_, i) => (bits & (1 << i)) !== 0);
    try {
      selections.push(checkToolGroups(selection));
    } catch {
      // Not a selection the server starts with.
    }
  }
  return selections.sort((a, b) => a.length - b.length);
}

/** The group `tool` belongs to; undefined for an always-on tool and for a tool that is in no group (a test's own). */
export function toolGroupOf(tool: string): ToolGroup | undefined {
  return TOOL_GROUPS.find((group) => TOOL_GROUP_TOOLS[group].includes(tool));
}

/** Whether a server with `groups` enabled exposes `tool`. */
export function isToolEnabled(tool: string, groups: readonly ToolGroup[]): boolean {
  const group = toolGroupOf(tool);
  return group === undefined || groups.includes(group);
}
