// Tool names, and every text that writes one. A tool is named for what it does and what it acts on
// (`get_app_logs`, not `logs`), and a text may only name a tool the server has:
//   1. the names themselves;
//   2. what a host loads (the server instructions, each tool's title, description and argument
//      descriptions), for every selection of tool groups: a name there is a tool that selection
//      exposes, so no text points at a tool the host cannot call;
//   3. the sources of this package (error texts, hints, `next` texts, comments) and the CLI's MCP
//      help;
//   4. skills, docs, READMEs and the OpenSpec specs, and the benchmark's tool allowlist;
//   5. the names tools had before: unknown tools over the wire.
// A text names a tool when it writes `mcp__apollo__<name>`, an identifier that starts with a verb
// tools start with (`get_`, `set_`, ...), or a retired name where a tool is meant (a code span, or
// next to "call" or "tool"). What looks like a tool name and is none is listed in NOT_TOOLS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST_ACTION_DESCRIPTIONS } from './host-action.js';
import { toolGroupOf, validToolGroupSelections } from './tools/groups.js';
import { BUILTIN_TOOLS } from './tools/index.js';
import { setWorkspaceTool } from './tools/set-workspace.js';
import { world } from './test-support/host-world.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
/** Every tool a server can have: the built-in ones, and the one `--choose-workspace` adds. */
const TOOLS: readonly string[] = [...BUILTIN_TOOLS, setWorkspaceTool].map((tool) => tool.name);
const TOOL_SET: ReadonlySet<string> = new Set(TOOLS);

/**
 * What a tool name starts with: the thing the tool does. A tool with a new verb adds it here on
 * purpose; a verb no tool uses any more stays, so a text that still writes the old name fails.
 */
const TOOL_VERBS = ['get', 'list', 'run', 'answer', 'stop', 'inspect', 'diagnose', 'acquire', 'observe', 'act', 'wait', 'install', 'save', 'release', 'set', 'record', 'export'];

/** The names tools had before apiVersion 4 (and `run_test`, `run_suite` before `run_tests`), with what replaced each. */
const RETIRED: Readonly<Record<string, string>> = {
  version: 'get_server_info',
  diagnose: 'diagnose_setup',
  observe: 'observe_device',
  act: 'act_on_device',
  wait_for: 'wait_for_condition',
  ui_tree: 'get_ui_tree',
  logs: 'get_app_logs',
  network: 'get_network_requests',
  network_fault: 'set_network_faults',
  app_state: 'get_app_state',
  perf: 'get_app_performance',
  record: 'record_screen',
  run_test: 'run_tests',
  run_suite: 'run_tests',
};
/** The retired names that are also plain words: a text means the tool only where it writes one as a tool. */
const RETIRED_WORDS = Object.keys(RETIRED).filter((name) => !name.includes('_'));

/**
 * Identifiers that start like a tool name and are not one. Everything else that starts with a tool
 * verb, in a text this file reads, must be a registered tool.
 */
const NOT_TOOLS: ReadonlySet<string> = new Set([
  // The action types of act_on_device (set_location, set_permissions, ...), as the server has them.
  ...Object.keys(HOST_ACTION_DESCRIPTIONS),
  // `xcrun simctl get_app_container`.
  'get_app_container',
  // A test's YAML key (`save_as: <name>` remembers a value), and the driver's install error.
  'save_as',
  'install_failed',
  // A driver capability (openspec/specs/device-drivers).
  'observe_when_stable',
]);

/** A lower snake case identifier of two or more words that is not part of a longer name, a path, a flag or a property access. */
const SNAKE = /(?<![A-Za-z0-9_$.\-/])[a-z][a-z0-9]*(?:_[a-z0-9]+)+(?![A-Za-z0-9_\-/]|\.[a-z])/g;
/** A tool as a host names it. */
const QUALIFIED = /\bmcp__apollo__([A-Za-z0-9_]+)/g;
const WORDS = RETIRED_WORDS.join('|');
/** A retired word written as a tool: `` `observe` ``, `` `act { ... }` ``. */
const RETIRED_SPAN = new RegExp(`\`(${WORDS})(?:\`| ?[{(])`, 'g');
/** A retired word next to "call" or "tool": "call observe", "the logs call", "observe or act call". */
const RETIRED_CALL = new RegExp(`\\b(?:calls?|calling|called) (?:the )?(${WORDS})\\b(?! (?:it|of|to|the|a|an|is)\\b)|\\b(${WORDS})(?: (?:or|and) (?:${WORDS}))? (?:calls?|tool)\\b`, 'g');

const looksLikeTool = (id: string): boolean => TOOL_VERBS.includes(id.slice(0, id.indexOf('_'))) || Object.hasOwn(RETIRED, id);

interface Rules {
  /** The tools the reader of the text can call (every registered tool, or a selection's). */
  exposed: ReadonlySet<string>;
  /** Every snake case identifier must be a tool or in `words` (not only those that look like a tool name). */
  strict?: ReadonlySet<string>;
  /** Retired plain words that this text may write as code (a command, a field), not meaning the tool. */
  spans?: readonly string[];
  /** Check the retired plain words (off where they are the CLI's own commands). */
  retiredWords?: boolean;
}

/**
 * `text` without the places that state a rename: `` `observe` (now `observe_device`) ``,
 * `` `observe` is `observe_device` `` and `` `get_app_logs`, not `logs` `` write the old name on
 * purpose, next to the tool it became (the spec's list of retired names does).
 */
function withoutRenames(text: string): string {
  let rest = text;
  for (const [old, now] of Object.entries(RETIRED)) {
    for (const stated of [`\`${old}\` (now \`${now}\`)`, `\`${old}\` (\`${now}\`)`, `\`${old}\` is \`${now}\``, `\`${now}\`, not \`${old}\``]) rest = rest.replaceAll(stated, '');
  }
  return rest;
}

/** What `source` names that is no tool its reader can call, each with what to write instead. */
function staleNames(source: string, rules: Rules): string[] {
  const text = withoutRenames(source);
  const problems = new Set<string>();
  const replaced = (name: string): string => (Object.hasOwn(RETIRED, name) ? ` (now ${RETIRED[name]})` : '');
  const notExposed = (name: string): string => `${name} is a tool of the ${toolGroupOf(name) ?? 'server'} that is not exposed here`;
  for (const [, name] of text.matchAll(QUALIFIED)) {
    if (!TOOL_SET.has(name!)) problems.add(`mcp__apollo__${name} is no tool${replaced(name!)}`);
  }
  for (const [id] of text.matchAll(SNAKE)) {
    if (rules.exposed.has(id)) continue;
    if (TOOL_SET.has(id)) problems.add(notExposed(id));
    else if (rules.strict ? !rules.strict.has(id) : looksLikeTool(id) && !NOT_TOOLS.has(id)) problems.add(`${id} is no tool${replaced(id)}`);
  }
  if (rules.retiredWords !== false) {
    for (const m of text.matchAll(RETIRED_SPAN)) {
      if (!rules.spans?.includes(m[1]!)) problems.add(`\`${m[1]}\` is no tool${replaced(m[1]!)}`);
    }
    for (const m of text.matchAll(RETIRED_CALL)) {
      const name = (m[1] ?? m[2])!;
      problems.add(`"${m[0]}" names ${name}, which is no tool${replaced(name)}`);
    }
  }
  return [...problems];
}

const HOW = 'write the tool\'s name as tools/list gives it, or, if it is not a tool, add it to NOT_TOOLS (or the file\'s row) in tool-names.test.ts';

// ---- 1. the names ----

test('tool names: lower snake case, a verb first and what it acts on after it, short enough for a host\'s prefix', () => {
  assert.equal(new Set(TOOLS).size, TOOLS.length, 'no name twice');
  for (const name of TOOLS) {
    assert.match(name, /^[a-z]+(?:_[a-z]+)+$/, `${name}: lower snake case, two words or more`);
    assert.ok(TOOL_VERBS.includes(name.split('_')[0]!), `${name}: starts with what the tool does (${TOOL_VERBS.join(', ')}); a new verb is added to TOOL_VERBS on purpose`);
    assert.ok(!Object.hasOwn(RETIRED, name), `${name} is a retired name`);
    assert.ok(!NOT_TOOLS.has(name), `${name} is listed as not a tool`);
    // Hosts cut tool names at 64 characters, prefix included.
    assert.ok(`mcp__apollo__${name}`.length <= 64, name);
  }
  for (const [old, now] of Object.entries(RETIRED)) assert.ok(TOOL_SET.has(now), `${old} was replaced by ${now}, a tool`);
  // The check itself: it finds the names it is for, and leaves prose and other identifiers alone.
  const all = { exposed: TOOL_SET };
  assert.deepEqual(staleNames('Call `observe_device`, then get_run; set_location and `last_read` are no tools. The network is down; a version of it.', all), []);
  assert.deepEqual(staleNames('then `mcp__apollo__observe` and get_logs', all), ['mcp__apollo__observe is no tool (now observe_device)', 'get_logs is no tool']);
  assert.deepEqual(staleNames('use wait_for, then `act { session }`; a logs call; call observe again', all), [
    'wait_for is no tool (now wait_for_condition)',
    '`act` is no tool (now act_on_device)',
    '"logs call" names logs, which is no tool (now get_app_logs)',
    '"call observe" names observe, which is no tool (now observe_device)',
  ]);
  assert.deepEqual(staleNames('then `acquire_device`', { exposed: new Set(['get_run']) }), ['acquire_device is a tool of the device that is not exposed here']);
  // A text that states a rename writes the old name next to the new one, and that is no stale name.
  assert.deepEqual(staleNames('`observe` (now `observe_device`), `act` (`act_on_device`), `logs` is `get_app_logs`; `get_ui_tree`, not `ui_tree`', all), []);
  assert.deepEqual(staleNames('`observe` (now `get_ui_tree`)', all), ['`observe` is no tool (now observe_device)']);
});

// ---- 2. what a host loads, for every selection of groups ----

/** Every text in a JSON schema a model reads: descriptions and titles, at any depth. */
function schemaTexts(schema: unknown, found: string[] = []): string[] {
  if (Array.isArray(schema)) for (const item of schema) schemaTexts(item, found);
  else if (schema && typeof schema === 'object') {
    for (const [key, value] of Object.entries(schema)) {
      if ((key === 'description' || key === 'title') && typeof value === 'string') found.push(value);
      else schemaTexts(value, found);
    }
  }
  return found;
}

/**
 * The snake case identifiers a tool text may hold besides tool names: action types, the names of
 * anchors and conditions, config keys and error codes. In what a host loads every identifier is
 * checked, not only those that look like a tool name.
 */
const TEXT_WORDS: ReadonlySet<string> = new Set([
  ...Object.keys(HOST_ACTION_DESCRIPTIONS),
  'app_switch',
  'no_match',
  'last_read',
  'last_act',
  'app_file',
  'text_equals',
  'not_visible',
  'app_in_foreground',
  'app_start',
  'table_info',
  'not_found',
  'not_allowed',
  'no_device',
]);

for (const selection of validToolGroupSelections()) {
  test(`tool names ${selection.join(',')}: every name in what a host loads (instructions, titles, descriptions, argument descriptions) is a tool this server exposes`, async (t) => {
    const w = await world(t, {}, { toolGroups: selection });
    const { tools } = await w.client.listTools();
    const exposed = new Set(tools.map((tool) => tool.name));
    const texts: [where: string, text: string][] = [['the server instructions', w.client.getInstructions() ?? '']];
    for (const tool of tools) {
      texts.push([`${tool.name}: title`, tool.title ?? ''], [`${tool.name}: description`, tool.description ?? '']);
      for (const text of schemaTexts(tool.inputSchema)) texts.push([`${tool.name}: an argument description`, text]);
      // An output schema carries no text (tool-text.test.ts); its field names are not tool names.
    }
    assert.ok(texts.length > tools.length * 2);
    const problems: string[] = [];
    for (const [where, text] of texts) {
      for (const problem of staleNames(text, { exposed, strict: TEXT_WORDS })) problems.push(`${where}: ${problem}`);
      // The retired names that are no everyday words are not written at all.
      for (const [word] of text.matchAll(/\b(?:observe|act|perf|diagnose)\b/g)) problems.push(`${where}: "${word}" is a retired tool name (now ${RETIRED[word]})`);
    }
    assert.deepEqual(problems, [], `--tools ${selection.join(',')}: ${HOW}`);
  });
}

// ---- 3. the sources ----

/** Files under `dir` (from the repo root) that `keep` accepts, as paths from the repo root. */
function filesUnder(dir: string, keep: (file: string) => boolean): string[] {
  const root = path.join(repo, dir);
  if (!existsSync(root)) return [];
  return (readdirSync(root, { recursive: true }) as string[])
    .map((rel) => path.join(dir, rel).split(path.sep).join('/'))
    .filter((file) => keep(file) && statSync(path.join(repo, file)).isFile())
    .sort();
}

const read = (file: string): string => readFileSync(path.join(repo, file), 'utf8');

test('tool names: the sources (error texts, hints, next texts, comments) name only tools the server has', () => {
  const sources = filesUnder('packages/mcp/src', (file) => file.endsWith('.ts') && !file.endsWith('.test.ts') && !/\/(?:fixtures|test-support)\//.test(file));
  assert.ok(sources.length > 40, `${sources.length} sources`);
  const problems: string[] = [];
  for (const file of sources) problems.push(...staleNames(read(file), { exposed: TOOL_SET }).map((problem) => `${file}: ${problem}`));
  // The CLI's MCP commands and help name tools too; `version` and the like are its own commands.
  for (const file of ['packages/cli/src/help.ts', 'packages/cli/src/mcp-command.ts']) {
    problems.push(...staleNames(read(file), { exposed: TOOL_SET, retiredWords: false }).map((problem) => `${file}: ${problem}`));
  }
  assert.deepEqual(problems, [], HOW);
});

// ---- 4. skills, docs, specs ----

/**
 * Retired plain words a page writes as code for something else: the CLI's `version` command, and
 * the `network` section and problem of summary.json.
 */
const SPANS: Readonly<Record<string, readonly string[]>> = {
  'docs/releasing.md': ['version'],
  'docs/summary-json.md': ['network'],
  'openspec/specs/network-capture/spec.md': ['network'],
  'packages/cli/README.md': ['version'],
};

test('tool names: skills, docs, READMEs and specs name only tools the server has', () => {
  const markdown = (file: string): boolean => file.endsWith('.md');
  const pages = [
    ...['README.md', 'SECURITY.md', 'AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md', 'packages/cli/NPM_README.md'].filter((file) => existsSync(path.join(repo, file))),
    ...filesUnder('docs', markdown),
    ...filesUnder('skills', markdown),
    ...filesUnder('examples', markdown),
    ...filesUnder('openspec/specs', markdown),
    ...filesUnder('packages', (file) => /^packages\/[^/]+\/README\.md$/.test(file)),
  ];
  for (const must of ['README.md', 'docs/mcp.md', 'packages/mcp/README.md', 'skills/apollo-reproduce-bug/SKILL.md', 'openspec/specs/mcp-server/spec.md']) {
    assert.ok(pages.includes(must), `${must} is read`);
  }
  const problems = pages.flatMap((file) => staleNames(read(file), { exposed: TOOL_SET, spans: SPANS[file] }).map((problem) => `${file}: ${problem}`));
  assert.deepEqual(problems, [], HOW);
  // A page excused a word it no longer writes: drop the row.
  for (const [file, words] of Object.entries(SPANS)) {
    for (const word of words) assert.match(read(file), new RegExp(`\`${word}(?:\`| ?[{(])`), `${file} no longer writes \`${word}\`: drop it from SPANS`);
  }
});

test('tool names: the AndroidWorld benchmark allows only tools the server has', () => {
  const file = 'benchmarks/androidworld/run_apollo.py';
  if (!existsSync(path.join(repo, file))) return;
  const text = read(file);
  const list = /_MCP_TOOLS = \(([^)]*)\)/.exec(text);
  assert.ok(list, `${file} has _MCP_TOOLS`);
  const allowed = [...list[1]!.matchAll(/'([^']+)'/g)].map((m) => m[1]!);
  assert.ok(allowed.length > 0);
  for (const name of allowed) assert.ok(TOOL_SET.has(name), `${file}: ${name} is no tool`);
  for (const [, name] of text.matchAll(QUALIFIED)) assert.ok(TOOL_SET.has(name!), `${file}: mcp__apollo__${name} is no tool`);
});

// ---- 5. the old names ----

test('tool names: a retired name is an unknown tool, not an alias', async (t) => {
  const w = await world(t);
  for (const name of Object.keys(RETIRED)) {
    await assert.rejects(
      w.client.callTool({ name, arguments: {} }),
      (err: unknown) => err instanceof Error && (err as { code?: number }).code === -32602 && err.message.includes(`Tool ${name} not found`),
      `${name} is not served`,
    );
  }
});
