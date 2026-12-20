import { ALLOW_NAMES, parseAllow, type AllowName } from '@apollo-run/runner';

/**
 * `apollo-run run --allow <list>` (appolo-va1.10): the live agent's opt-ins for the run. The names, the
 * policy they set and the user-level config's `allow:` (with its trust rule) live in @apollo-run/runner
 * (allow.ts), shared with the MCP server; the CLI only parses the flag and passes the names as
 * `RunFromOptions.allow`.
 */

/** The valid names, for the help text. */
export const ALLOW_FLAG_NAMES = Object.keys(ALLOW_NAMES).join(', ');

/**
 * `--allow` values (comma-separated, repeatable) as names, merged and in ALLOW_NAMES order;
 * undefined when the flag is absent. Throws on an empty or unknown name, listing the valid ones.
 */
export function parseAllowFlag(values: readonly string[] | undefined): AllowName[] | undefined {
  return values ? parseAllow(values, '--allow') : undefined;
}
