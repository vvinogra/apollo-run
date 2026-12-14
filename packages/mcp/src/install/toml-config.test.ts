import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConfigFileError } from './json-config.js';
import { removeTomlServer, scanToml, tomlString, upsertTomlServer } from './toml-config.js';

const F = 'config.toml';
const VALUES = { command: '/usr/bin/node', args: ['/opt/appolo/bin.js', 'mcp', 'serve'] };
const BLOCK = '[mcp_servers.appolo]\ncommand = "/usr/bin/node"\nargs = ["/opt/appolo/bin.js", "mcp", "serve"]\n';

const upsert = (text: string) => upsertTomlServer(text, F, 'mcp_servers', 'appolo', VALUES);
const remove = (text: string) => removeTomlServer(text, F, 'mcp_servers', 'appolo');

/** A config that uses most of TOML's syntax, with header-like lines inside strings and arrays. */
const RICH = `# Codex config
model = "gpt-5"
approval_policy = 'on-request'
notify = [
  "notify-send",   # a comment inside an array
  "done",
]
when = 1979-05-27 07:32:00Z
ratio = -1.5e+3
mask = 0xdead_beef
flags = { a = true, b = [1, 2], c = { d = "x" } }

[mcp_servers.codegraph]
command = "codegraph"
args = ["serve", "--mcp"]
help = """
[mcp_servers.appolo]
not a header: this is inside a multi-line string \\
  continued"""
raw = '''
[[still a string]]'''

[profiles.fast]
model = "o4-mini"
nested.key = "dotted"
"quoted key" = 1
`;

test('scanToml reads keys, strings, multi-line values and headers', () => {
  const statements = scanToml(RICH, F);
  const headers = statements.filter((s) => s.kind === 'header').map((s) => s.path.join('.'));
  assert.deepEqual(headers, ['mcp_servers.codegraph', 'profiles.fast']);
  const pairs = statements.filter((s) => s.kind === 'pair').map((s) => s.path.join('.'));
  assert.deepEqual(pairs, ['model', 'approval_policy', 'notify', 'when', 'ratio', 'mask', 'flags', 'command', 'args', 'help', 'raw', 'model', 'nested.key', 'quoted key']);
  // Statements cover the whole file, in order.
  assert.equal(statements.map((s) => RICH.slice(s.start, s.end)).join(''), RICH);
  // Line numbers count the lines inside multi-line strings and arrays.
  assert.equal(statements.find((s) => s.path[0] === 'help')?.line, 16);
  assert.equal(statements.find((s) => s.kind === 'header' && s.path[0] === 'profiles')?.line, 23);
});

test('scanToml refuses what it cannot follow, naming the line', () => {
  const bad: [string, RegExp][] = [
    ['a = "unterminated\n', /:1: unterminated string/],
    ['a = """never closed\n', /unterminated multi-line string/],
    ['a\n', /:1: expected "="/],
    ['a = foo\n', /invalid value "foo"/],
    ['a = [1, 2\n', /expected "," or "\]"/],
    ['a = 1 2\n', /expected the end of the line/],
    ['[table\n', /expected "\]"/],
    ['ok = 1\n= 2\n', /:2: expected a key/],
    ['a = "\\q"\n', /invalid escape/],
    ['a = { b = 1 c = 2 }\n', /expected "," or "}"/],
  ];
  for (const [text, message] of bad) {
    assert.throws(() => scanToml(text, F), (err: unknown) => err instanceof ConfigFileError && message.test(err.message), text);
  }
});

test('upsert into an empty or missing file writes our table', () => {
  const edit = upsert('');
  assert.equal(edit.action, 'updated');
  assert.equal(edit.content, BLOCK);
  scanToml(edit.content, F);
});

test('upsert appends our table and keeps every other byte', () => {
  const edit = upsert(RICH);
  assert.equal(edit.action, 'updated');
  assert.ok(edit.content.startsWith(RICH), 'the original text is untouched');
  assert.equal(edit.content, `${RICH}\n${BLOCK}`);
  assert.deepEqual(edit.added, BLOCK.trimEnd().split('\n'));
  // A file without a final line break gets its line ended; the table gets none, as the file had none.
  assert.equal(upsert('model = "x"').content, `model = "x"\n\n${BLOCK.trimEnd()}`);
});

test('install then uninstall gives back the file byte for byte: final line break or not, blank lines at the end', () => {
  const layouts = [
    'model = "x"',
    'model = "x"\n',
    'model = "x"\n\n',
    'model = "x"\n\n\n',
    'model = "x"\n  \n',
    'model = "x"\n  ',
    '# only a comment',
    '\n',
    'model = "x"\r\n\r\n',
    'model = "x"\r\nk = 1',
    '[mcp_servers.other]\ncommand = "o" # c\n\n\n',
    RICH,
    '',
  ];
  for (const text of layouts) {
    const installed = upsert(text);
    assert.equal(installed.action, 'updated', text);
    scanToml(installed.content, F);
    assert.equal(upsert(installed.content).action, 'unchanged', text);
    assert.equal(remove(installed.content).content, text, JSON.stringify(text));
  }
});

test('upsert is idempotent', () => {
  const once = upsert(RICH).content;
  const twice = upsert(once);
  assert.equal(twice.action, 'unchanged');
  assert.equal(twice.content, once);
});

test('upsert replaces the transport keys of an existing table and keeps the rest', () => {
  const text = [
    'model = "gpt-5"',
    '',
    '# appolo, set up by hand',
    '[mcp_servers.appolo]',
    'args = ["old.js"]',
    'startup_timeout_sec = 30 # user setting',
    'url = "https://user:secret@example.com/mcp"',
    'command = "old-node"',
    '',
    '[mcp_servers.appolo.env]',
    'APPOLO_X = "1"',
    '',
    '# the next table',
    '[profiles.x]',
    'model = "o4-mini"',
    '',
  ].join('\n');
  const edit = upsert(text);
  assert.equal(edit.action, 'updated');
  assert.equal(
    edit.content,
    [
      'model = "gpt-5"',
      '',
      '# appolo, set up by hand',
      '[mcp_servers.appolo]',
      'command = "/usr/bin/node"',
      'args = ["/opt/appolo/bin.js", "mcp", "serve"]',
      'startup_timeout_sec = 30 # user setting',
      '',
      '[mcp_servers.appolo.env]',
      'APPOLO_X = "1"',
      '',
      '# the next table',
      '[profiles.x]',
      'model = "o4-mini"',
      '',
    ].join('\n'),
  );
  // The preview never shows the value of a key we do not own (the url's password).
  assert.ok(!edit.removed.join('\n').includes('secret'));
  assert.deepEqual(edit.removed, ['args = ["old.js"]', 'url = (removed)', 'command = "old-node"']);
  assert.equal(upsert(edit.content).action, 'unchanged');
});

test('upsert keeps the comment at the end of a replaced command or args line', () => {
  const text = '[mcp_servers.appolo]\ncommand = "old"   # pinned by hand\nargs = [\n  "a.js", # first\n] # the args\nurl = "x" # dropped\n';
  const edit = upsert(text);
  assert.equal(
    edit.content,
    '[mcp_servers.appolo]\ncommand = "/usr/bin/node"   # pinned by hand\nargs = ["/opt/appolo/bin.js", "mcp", "serve"] # the args\n',
  );
  assert.deepEqual(edit.added, ['command = "/usr/bin/node"   # pinned by hand', 'args = ["/opt/appolo/bin.js", "mcp", "serve"] # the args']);
  scanToml(edit.content, F);
  assert.equal(upsert(edit.content).action, 'unchanged');
  assert.deepEqual(scanToml('a = 1 # x\nb = 2\n', F).map((st) => st.comment), [' # x', undefined]);
});

test('upsert finds a quoted header and adds a line break after a last header', () => {
  const quoted = upsert('[mcp_servers."appolo"]\ncommand = "x"\n');
  assert.equal(quoted.content, '[mcp_servers."appolo"]\ncommand = "/usr/bin/node"\nargs = ["/opt/appolo/bin.js", "mcp", "serve"]\n');
  const bare = upsert('[mcp_servers.appolo]');
  assert.equal(bare.content, BLOCK.trimEnd());
  assert.equal(upsert(bare.content).action, 'unchanged');
  assert.equal(upsert('[mcp_servers.appolo]\n').content, BLOCK);
});

test('upsert keeps CRLF line breaks', () => {
  const edit = upsert('model = "x"\r\n');
  assert.equal(edit.content, `model = "x"\r\n\r\n${BLOCK.replace(/\n/g, '\r\n')}`);
});

test('upsert and remove refuse forms a table edit cannot handle safely', () => {
  const forms: [string, RegExp][] = [
    ['[mcp_servers]\nappolo = { command = "x" }\n', /:2 defines mcp_servers\.appolo as an inline table/],
    ['mcp_servers = { other = { command = "x" } }\n', /:1 defines mcp_servers as an inline table/],
    ['mcp_servers.appolo.command = "x"\n', /dotted keys/],
    ['[mcp_servers]\nappolo.command = "x"\n', /dotted keys/],
    ['[[mcp_servers]]\nname = "x"\n', /an array of tables/],
  ];
  for (const [text, message] of forms) {
    assert.throws(() => upsert(text), (err: unknown) => err instanceof ConfigFileError && message.test(err.message), text);
    assert.throws(() => remove(text), (err: unknown) => err instanceof ConfigFileError && message.test(err.message), text);
  }
  assert.throws(() => upsert(`${BLOCK}\n${BLOCK}`), /defined twice/);
  // Another server's dotted keys and tables are fine.
  assert.equal(upsert('[mcp_servers]\nother.command = "x"\n').action, 'updated');
});

test('remove takes out our table and its sub-tables only', () => {
  const text = [
    'model = "gpt-5"',
    '',
    '[mcp_servers.appolo]',
    'command = "node"',
    '',
    '[mcp_servers.appolo.env]',
    'X = "1"',
    '',
    '[mcp_servers.codegraph]',
    'command = "codegraph"',
    '',
  ].join('\n');
  const edit = remove(text);
  assert.equal(edit.action, 'removed');
  assert.equal(edit.content, 'model = "gpt-5"\n\n[mcp_servers.codegraph]\ncommand = "codegraph"\n');
  assert.deepEqual(edit.removed, ['[mcp_servers.appolo] (1 keys)', '[mcp_servers.appolo.env] (1 keys)']);
  assert.equal(remove(edit.content).action, 'absent');
  // Installed then removed: the file is what it was.
  assert.equal(remove(upsert(RICH).content).content, RICH);
  assert.equal(remove(BLOCK).content, '');
});

test('a header inside a multi-line string is not ours', () => {
  assert.equal(remove(RICH).action, 'absent');
});

test('tomlString escapes quotes, backslashes and control characters', () => {
  assert.equal(tomlString('C:\\Program Files\\node.exe'), '"C:\\\\Program Files\\\\node.exe"');
  assert.equal(tomlString('say "hi"\n\u0001'), '"say \\"hi\\"\\n\\u0001"');
  assert.equal(scanToml(`a = ${tomlString('x"\\\u0007y')}\n`, F).length, 1);
});
