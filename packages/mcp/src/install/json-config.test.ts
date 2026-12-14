// The JSON editor works on the text: everything outside our entry (and outside the keys of it the
// installer owns) stays byte for byte, JSONC included.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigFileError, parseJsonConfig, removeJsonServer, upsertJsonServer } from './json-config.js';

const F = 'mcp.json';
const ENTRY = { type: 'stdio', command: '/usr/bin/node', args: ['/opt/appolo/bin.js', 'mcp', 'serve'] };
const upsert = (text: string, container = 'mcpServers') => upsertJsonServer(text, F, container, 'appolo', ENTRY);
const remove = (text: string, container = 'mcpServers') => removeJsonServer(text, F, container, 'appolo');

/** Installs, checks the entry and that install is idempotent, then removes: the original comes back. */
function roundTrip(original: string, container = 'mcpServers'): string {
  const installed = upsert(original, container);
  assert.equal(installed.action, 'updated');
  const servers = parseJsonConfig(installed.content, F)[container] as Record<string, unknown>;
  assert.deepEqual(servers.appolo, ENTRY);
  assert.equal(upsert(installed.content, container).action, 'unchanged');
  const removed = remove(installed.content, container);
  assert.equal(removed.action, 'removed');
  assert.equal(removed.content, original, 'uninstall gives back the file as it was');
  return installed.content;
}

test('numbers JSON.parse would round stay as written: big integers, 1e400, -0.0', () => {
  const original = '{\n  "id": 12345678901234567890123,\n  "huge": 1e400,\n  "z": -0.0,\n  "mcpServers": {\n    "other": { "timeout": 9007199254740993 }\n  }\n}\n';
  const content = roundTrip(original);
  assert.ok(content.startsWith('{\n  "id": 12345678901234567890123,\n  "huge": 1e400,\n  "z": -0.0,\n  "mcpServers": {\n    "other": { "timeout": 9007199254740993 },\n    "appolo": {\n      "type": "stdio",'));
});

test('duplicate keys elsewhere are kept; duplicates of ours are refused', () => {
  const original = '{\n  "a": 1,\n  "a": 2,\n  "mcpServers": {\n    "x": {"env": {"K": "1", "K": "2"}}\n  }\n}\n';
  const content = roundTrip(original);
  assert.match(content, /"a": 1,\n {2}"a": 2,/);
  assert.match(content, /"env": \{"K": "1", "K": "2"\}/);
  assert.throws(() => upsert('{"mcpServers": {}, "mcpServers": {}}'), /:1: "mcpServers" is defined twice/);
  assert.throws(() => upsert('{"mcpServers": {"appolo": {}, "appolo": {}}}'), /"mcpServers.appolo" is defined twice/);
  assert.throws(() => remove('{"mcpServers": {"appolo": {}, "appolo": {}}}'), ConfigFileError);
});

test('JSONC: comments and trailing commas are accepted and kept', () => {
  const original = [
    '// VS Code MCP servers',
    '{',
    '  /* shared */',
    '  "servers": {',
    '    "other": {',
    '      "command": "x", // why x',
    '    }, // the other one',
    '  },',
    '  "inputs": [1, 2, 3,],',
    '}',
    '',
  ].join('\n');
  const content = roundTrip(original, 'servers');
  assert.ok(content.includes('    }, // the other one\n    "appolo": {\n'), content);
  assert.ok(content.includes('"inputs": [1, 2, 3,],'));
});

test('CRLF line breaks, tabs and a file without a final newline are kept', () => {
  roundTrip('{\r\n\t"mcpServers": {\r\n\t\t"other": {}\r\n\t}\r\n}');
  // No servers key yet: it is added; uninstall leaves it, empty.
  const { content } = upsert('{\r\n\t"theme": "dark"\r\n}\r\n');
  assert.ok(!/[^\r]\n/.test(content));
  assert.match(content, /^\{\r\n\t"theme": "dark",\r\n\t"mcpServers": \{\r\n\t\t"appolo": \{\r\n\t\t\t"type"/);
  assert.ok(content.endsWith('\r\n\t\t}\r\n\t}\r\n}\r\n'));
  assert.equal(remove(content).content, '{\r\n\t"theme": "dark",\r\n\t"mcpServers": {}\r\n}\r\n');
});

test('arrays and objects outside our entry keep their layout', () => {
  const original = '{\n  "list": [1,\n           2],\n  "mcpServers": {\n    "other": {"command": "x", "args": ["a",\n      "b"]}\n  }\n}\n';
  roundTrip(original);
});

test('a one-line file stays on one line', () => {
  const content = roundTrip('{"theme": "dark", "mcpServers": {"other": {"command": "x"}}}');
  assert.equal(content, '{"theme": "dark", "mcpServers": {"other": {"command": "x"}, "appolo": {"type": "stdio", "command": "/usr/bin/node", "args": ["/opt/appolo/bin.js", "mcp", "serve"]}}}');
  assert.equal(upsert('{"theme": "dark"}').content, '{"theme": "dark", "mcpServers": {"appolo": {"type": "stdio", "command": "/usr/bin/node", "args": ["/opt/appolo/bin.js", "mcp", "serve"]}}}');
  roundTrip('{"mcpServers": {"x": 1,}}');
  roundTrip('{"mcpServers": {}}');
});

test('install then uninstall is exact: empty containers with spaces or line breaks, spaces after a last member', () => {
  const layouts = [
    '{"mcpServers": { }}',
    '{\n  "mcpServers": { }\n}\n',
    '{\n  "mcpServers": {\n  }\n}\n',
    '{\r\n\t"mcpServers": {\r\n\t}\r\n}\r\n',
    '{\n  "mcpServers": { // none yet\n  }\n}\n',
    '{\n  "mcpServers": {/* none */}\n}\n',
    '{\n  "mcpServers": {\n    // none yet\n  }\n}\n',
    // Spaces after a last member, with and without a trailing comma.
    '{\n  "mcpServers": {\n    "a": 1,\n    "b": 2,  \n  }\n}\n',
    '{\n  "mcpServers": {\n    "b": 2  \n  }\n}\n',
    '{\n  "mcpServers": {\n    "b": 2 /* c */  \n  }\n}\n',
    // `}` on the line of a comment that ends a last member.
    '{\n  "mcpServers": {\n    "a": 1,\n    "b": 2 /* c\n*/}\n}\n',
    '{\n  "mcpServers": {\n    "b": 2 /* c */ }\n}\n',
  ];
  for (const text of layouts) roundTrip(text);
  // The inside of an empty container stays before our entry while it is installed.
  assert.ok(upsert('{\n  "mcpServers": {\n  }\n}\n').content.startsWith('{\n  "mcpServers": {\n  \n    "appolo": {\n'));
  // A comment that ends the line before `}` is not joined to it on uninstall.
  assert.equal(remove('{\n  "mcpServers": { // mine\n    "appolo": {}\n  }\n}\n').content, '{\n  "mcpServers": { // mine\n  }\n}\n');
  assert.equal(remove('{\n  "mcpServers": {\n    "a": 1, // mine\n    "appolo": {}}\n}\n').content, '{\n  "mcpServers": {\n    "a": 1 // mine\n    }\n}\n');
});

test('empty and missing containers', () => {
  assert.equal(upsert('').content, `${JSON.stringify({ mcpServers: { appolo: ENTRY } }, null, 2)}\n`);
  assert.equal(upsert('{}\n').content, `${JSON.stringify({ mcpServers: { appolo: ENTRY } }, null, 2)}\n`);
  roundTrip('{\n  "mcpServers": {}\n}\n');
  // Our entry was the only one: the container stays, empty.
  assert.equal(remove('{\n  "mcpServers": {\n    "appolo": {"command": "x"}\n  }\n}\n').content, '{\n  "mcpServers": {}\n}\n');
  // A file of comments only gets the object below them.
  assert.ok(upsert('// nothing yet\n').content.startsWith('// nothing yet\n{\n  "mcpServers": {'));
});

test('an existing entry: transport keys set or dropped in place, every other key kept as written', () => {
  const text = [
    '{',
    '  "mcpServers": {',
    '    "appolo": {',
    '      "command": "old", // was here',
    '      "url": "https://user:secret@example.com/mcp",',
    '      "env": {"BIG": 12345678901234567890},',
    '      "args": [',
    '        "old.js"',
    '      ]',
    '    }',
    '  }',
    '}',
    '',
  ].join('\n');
  const edit = upsert(text);
  assert.equal(edit.action, 'updated');
  assert.equal(
    edit.content,
    [
      '{',
      '  "mcpServers": {',
      '    "appolo": {',
      '      "command": "/usr/bin/node", // was here',
      '      "env": {"BIG": 12345678901234567890},',
      '      "args": [',
      '        "/opt/appolo/bin.js",',
      '        "mcp",',
      '        "serve"',
      '      ],',
      '      "type": "stdio"',
      '    }',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  assert.equal(upsert(edit.content).action, 'unchanged');
  const removed = remove(edit.content);
  assert.equal(removed.content, '{\n  "mcpServers": {}\n}\n');
});

test('what the editor refuses names the line and column', () => {
  const bad: [string, RegExp][] = [
    ['{"a": 1 "b": 2}', /mcp\.json:1:9: not valid JSON: expected "," or "}"/],
    ['{\n  "a": tru\n}', /:2:8: not valid JSON/],
    ["{'a': 1}", /expected a property name in double quotes/],
    ['{"a": "x\ny"}', /control character/],
    ['{"a": 1} {}', /unexpected text after the JSON value/],
    ['{"a": /* open', /unterminated comment/],
    ['{"a": [1, 2}', /expected "," or "]"/],
    ['{"a": 01}', /expected "," or "}"/],
    ['{"a": "\\q"}', /invalid escape/],
    ['{"mcpServers": ', /unexpected end of the file/],
  ];
  for (const [text, message] of bad) {
    assert.throws(() => upsert(text), (err: unknown) => err instanceof ConfigFileError && message.test(err.message), text);
  }
  assert.throws(() => upsert('[]'), /is not a JSON object/);
  assert.throws(() => upsert(`{"a": ${'['.repeat(100_000)}`), /nested too deeply|not valid JSON/);
});

test('parseJsonConfig reads JSONC, keeps "__proto__" as data and reads escapes', () => {
  const value = parseJsonConfig('{"__proto__": {"x": 1}, "s": "\\u00e9\\n\\/", /* c */ "t": [true, false, null,],}', F);
  assert.deepEqual(Object.keys(value), ['__proto__', 's', 't']);
  assert.equal(Object.getPrototypeOf(value), Object.prototype);
  assert.equal(value.s, 'é\n/');
  assert.deepEqual(value.t, [true, false, null]);
});
