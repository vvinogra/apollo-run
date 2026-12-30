import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PLATFORM_SKIP_TYPE, junitXml, runSummaryJson, runSummaryMarkdown, writeReports, type ReportRun, type ReportTest } from './reports.js';
import { runBudgetReport, testBudgetReport } from './budget-report.js';
import type { TestResult } from './run-test.js';

// ---- A tiny XML 1.0 well-formedness checker (elements, attributes, text, entities; no DTD/CDATA/comments) ----

interface El { name: string; attrs: Record<string, string>; children: El[]; text: string }

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const NAME = '[A-Za-z_:][A-Za-z0-9_.:-]*';

function decode(raw: string, where: string): string {
  return raw.replace(/&([^;]*);?/g, (m, ref: string) => {
    if (!m.endsWith(';')) throw new Error(`bare & in ${where}`);
    if (ENTITIES[ref] !== undefined) return ENTITIES[ref];
    const num = /^#(\d+)$/.exec(ref) ?? /^#x([0-9A-Fa-f]+)$/.exec(ref);
    if (!num) throw new Error(`unknown entity &${ref}; in ${where}`);
    const cp = parseInt(num[1]!, ref.startsWith('#x') ? 16 : 10);
    const c = String.fromCodePoint(cp);
    if (/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(c)) throw new Error(`invalid char ref &${ref};`);
    return c;
  });
}

function parseXml(xml: string): El {
  const bad = /[^\t\n\r\x20-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.exec(xml);
  if (bad) throw new Error(`invalid XML character U+${bad[0].codePointAt(0)!.toString(16)} at ${bad.index}`);
  let i = 0;
  const decl = /^<\?xml [^?]*\?>/.exec(xml);
  if (decl) i = decl[0].length;
  const stack: El[] = [];
  let root: El | undefined;
  while (i < xml.length) {
    const lt = xml.indexOf('<', i);
    const text = xml.slice(i, lt === -1 ? xml.length : lt);
    if (text.includes(']]>')) throw new Error(']]> in text');
    if (stack.length) stack.at(-1)!.text += decode(text, 'text');
    else if (text.trim()) throw new Error(`text outside the root: ${JSON.stringify(text)}`);
    if (lt === -1) break;
    const gt = xml.indexOf('>', lt);
    if (gt === -1) throw new Error('unterminated tag');
    const tag = xml.slice(lt + 1, gt);
    i = gt + 1;
    if (tag.startsWith('/')) {
      const open = stack.pop();
      if (!open || open.name !== tag.slice(1)) throw new Error(`mismatched </${tag.slice(1)}>`);
      continue;
    }
    const m = new RegExp(`^(${NAME})((?:\\s+${NAME}="[^"<]*")*)\\s*(/?)$`).exec(tag);
    if (!m) throw new Error(`malformed tag <${tag}>`);
    const el: El = { name: m[1]!, attrs: {}, children: [], text: '' };
    for (const a of m[2]!.matchAll(new RegExp(`(${NAME})="([^"<]*)"`, 'g'))) {
      if (a[1]! in el.attrs) throw new Error(`duplicate attribute ${a[1]}`);
      el.attrs[a[1]!] = decode(a[2]!, `attribute ${a[1]}`);
    }
    if (stack.length) stack.at(-1)!.children.push(el);
    else if (root) throw new Error('two roots');
    else root = el;
    if (!m[3]) stack.push(el);
  }
  if (stack.length) throw new Error(`unclosed <${stack.at(-1)!.name}>`);
  if (!root) throw new Error('no root');
  return root;
}

const cases = (xml: string): El[] => parseXml(xml).children[0]!.children.filter((c) => c.name === 'testcase');
const child = (el: El, name: string): El | undefined => el.children.find((c) => c.name === name);

// ---- Fixtures ----

const zero = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const source = { file: 'tests/t.yaml', flows: [] };

function result(over: Partial<TestResult> & Partial<ReportTest> = {}): TestResult & ReportTest {
  return {
    testId: 'login', status: 'passed', message: 'all steps passed', steps: [], assertions: [], usage: zero,
    meteredCostUsd: 0.12, costByRole: {}, actionsUsed: 3, durationMs: 1234, deviceSettled: true, ...over,
  };
}

const run = (tests: ReportTest[], over: Partial<ReportRun> = {}): ReportRun => ({
  suiteName: 'apollo', tests, startedAt: Date.UTC(2026, 11, 13, 10, 0, 0, 500), durationMs: 5000, ...over,
});

function failedStep(cause?: 'stuck' | 'verifier' | 'max-actions'): TestResult['steps'][number] {
  return {
    index: 0, kind: 'action', text: 'step text must not appear', source, status: 'failed', message: 'step message must not appear',
    usage: zero, meteredCostUsd: 0, actionsUsed: 1, durationMs: 10,
    ...(cause ? { result: { status: 'failed', reason: 'r', cause, actions: [], usage: zero } } : {}),
  };
}

// ---- Tests ----

test('the XML parses and counts tests, failures, errors and skipped', () => {
  const xml = junitXml(run(
    [result(), result({ testId: 'b', status: 'failed', message: 'nope' }), result({ testId: 'c', status: 'error', reason: 'timeout', message: 'slow' })],
    { notStarted: [{ testId: 'd', notStarted: 'budget' }] },
  ));
  const root = parseXml(xml);
  assert.equal(root.name, 'testsuites');
  const suite = root.children[0]!;
  assert.equal(suite.name, 'testsuite');
  assert.deepEqual(
    { tests: suite.attrs.tests, failures: suite.attrs.failures, errors: suite.attrs.errors, skipped: suite.attrs.skipped, time: suite.attrs.time, timestamp: suite.attrs.timestamp },
    { tests: '4', failures: '1', errors: '1', skipped: '1', time: '5.000', timestamp: '2026-12-13T10:00:00' },
  );
  assert.equal(suite.children.length, 4);
});

test('nasty strings are escaped: control chars, ]]>, quotes, emoji, lone surrogates', () => {
  const nasty = 'a\u0000b\u0008c\u000Bd\u001Fe ]]> <tag attr="x"> & \'q\' \u{1F680} \uD800 \uFFFE tab\there\nline2\r\n';
  const xml = junitXml(run([result({ testId: `id ${nasty}`, status: 'failed', message: nasty, file: `f]]>"<.yaml`, artifacts: [`shots/${nasty}.png`] })]));
  assert.ok(!xml.includes(']]>'), 'no raw ]]>');
  // eslint-disable-next-line no-control-regex -- checking that these are gone
  assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(xml), 'no invalid control characters');
  const tc = cases(xml)[0]!;
  const failure = child(tc, 'failure')!;
  // eslint-disable-next-line no-control-regex -- the characters the writer replaces
  const cleaned = nasty.replace(/[\u0000\u0008\u000B\u001F\uD800\uFFFE]/g, '\uFFFD');
  assert.equal(failure.attrs.message, cleaned, 'attribute keeps tabs and newlines through character references');
  assert.ok(failure.text.startsWith(cleaned));
  assert.equal(tc.attrs.name, `id ${cleaned}`);
  assert.equal(tc.attrs.file, 'f]]>"<.yaml');
  assert.ok(xml.includes('\u{1F680}'), 'astral characters pass through');
  assert.ok(child(tc, 'system-out')!.text.startsWith('[[ATTACHMENT|shots/a\uFFFDb'), 'newlines in an attachment path do not split the line');
  assert.equal(child(tc, 'system-out')!.text.split('\n').length, 1);
});

test('each status maps to its JUnit element and type', () => {
  const xml = junitXml(run([
    result({ testId: 'pass' }),
    result({ testId: 'assert', status: 'failed', cause: 'assertion', message: 'text "Hi" not found', diff: { selector: 'text=Hi', expected: 'Hi', actual: 'Bye' } }),
    result({ testId: 'verifier', status: 'failed', message: 'v', steps: [failedStep('verifier')] }),
    result({ testId: 'stuck', status: 'failed', message: 's', steps: [failedStep('stuck')] }),
    result({ testId: 'step', status: 'failed', message: 'f', steps: [failedStep()] }),
    result({ testId: 'failed-and-budget', status: 'failed', message: 'f', reason: 'budget', budgetScope: 'test', steps: [failedStep('stuck')] }),
    result({ testId: 'timeout', status: 'error', reason: 'timeout', message: 'timed out' }),
    result({ testId: 'budget', status: 'error', reason: 'budget', budgetScope: 'run', message: 'run limit' }),
    result({ testId: 'setup', status: 'error', reason: 'setup', message: 'setup failed' }),
    result({ testId: 'cancelled', status: 'error', reason: 'cancelled', message: 'cancelled' }),
    result({ testId: 'assert-error', status: 'error', cause: 'assertion', message: 'bad selector' }),
    result({ testId: 'plain-error', status: 'error', message: 'boom' }),
  ], { notStarted: [{ testId: 'ns-budget', notStarted: 'budget' }, { testId: 'ns-cancel', notStarted: 'cancelled' }] }));
  const got = Object.fromEntries(cases(xml).map((tc) => {
    const el = tc.children.find((c) => ['failure', 'error', 'skipped'].includes(c.name));
    return [tc.attrs.name, el ? `${el.name}:${el.attrs.type ?? el.attrs.message}` : 'passed'];
  }));
  assert.deepEqual(got, {
    pass: 'passed',
    assert: 'failure:assertion',
    verifier: 'failure:verifier',
    stuck: 'failure:stuck',
    step: 'failure:step',
    'failed-and-budget': 'failure:stuck',
    timeout: 'error:timeout',
    budget: 'error:budget',
    setup: 'error:setup',
    cancelled: 'error:cancelled',
    'assert-error': 'error:assertion',
    'plain-error': 'error:error',
    'ns-budget': 'skipped:not started: the run reached its cost limit',
    'ns-cancel': 'skipped:not started: the run was cancelled',
  });
  const assertCase = cases(xml)[1]!;
  assert.equal(child(assertCase, 'failure')!.text, 'text "Hi" not found\nselector: text=Hi\nexpected: Hi\nactual: Bye');
  assert.match(child(cases(xml)[7]!, 'error')!.text, /reason: budget \(run\)/);
  assert.ok(!xml.includes('must not appear'), 'step text and step messages are not copied');
});

test('params rows become separate testcases named with their row', () => {
  const xml = junitXml(run([
    result({ testId: 'auth/login[0]', file: 'auth/login.yaml', params: { user: 'a', zip: '1' } }),
    result({ testId: 'auth/login[1]', file: 'auth/login.yaml', params: { user: 'b', zip: '2' }, status: 'failed', message: 'x' }),
    result({ testId: 'auth/logout[0]', params: { user: 'a' } }),
  ]));
  const tcs = cases(xml);
  assert.deepEqual(tcs.map((t) => [t.attrs.name, t.attrs.classname, t.attrs.file, t.attrs.time]), [
    ['auth/login[0] [user=a, zip=1]', 'auth.login', 'auth/login.yaml', '1.234'],
    ['auth/login[1] [user=b, zip=2]', 'auth.login', 'auth/login.yaml', '1.234'],
    ['auth/logout[0] [user=a]', 'auth.logout', undefined, '1.234'],
  ]);
});

test('artifacts are attachments in system-out and properties; flaky is a property', () => {
  const xml = junitXml(run([result({ artifacts: ['login/step-1.png', 'login/device.log'], flaky: true }), result({ testId: 'plain' })]));
  const [tc, plain] = cases(xml);
  assert.deepEqual(child(tc!, 'properties')!.children.map((p) => [p.attrs.name, p.attrs.value]), [
    ['flaky', 'true'], ['artifact', 'login/step-1.png'], ['artifact', 'login/device.log'],
  ]);
  assert.equal(child(tc!, 'system-out')!.text, '[[ATTACHMENT|login/step-1.png]]\n[[ATTACHMENT|login/device.log]]');
  assert.deepEqual(plain!.children, [], 'no empty properties or system-out');
});

test('snapshot: output is deterministic', () => {
  const input = run([
    result({ testId: 'auth/login[0]', file: 'auth/login.yaml', params: { user: 'a' }, artifacts: ['auth/login[0]/1.png'], flaky: true }),
    result({ testId: 'cart', file: 'cart.yaml', status: 'failed', cause: 'assertion', message: 'cart total is "$3" & <b>', durationMs: 20_500, diff: { expected: '$4', actual: '$3' } }),
    result({ testId: 'pay', file: 'pay.yaml', status: 'error', reason: 'budget', budgetScope: 'test', message: 'cost limit $1.00 reached' }),
  ], { notStarted: [{ testId: 'refund', notStarted: 'cancelled' }], filePathPrefix: 'e2e/tests' });
  const xml = junitXml(input);
  assert.equal(xml, junitXml(structuredClone(input)));
  assert.equal(xml, `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="apollo" tests="4" failures="1" errors="1" skipped="1" time="5.000">
  <testsuite name="apollo" tests="4" failures="1" errors="1" skipped="1" time="5.000" timestamp="2026-12-13T10:00:00">
    <testcase name="auth/login[0] [user=a]" classname="auth.login" file="e2e/tests/auth/login.yaml" time="1.234">
      <properties>
        <property name="flaky" value="true"/>
        <property name="artifact" value="auth/login[0]/1.png"/>
      </properties>
      <system-out>[[ATTACHMENT|auth/login[0]/1.png]]</system-out>
    </testcase>
    <testcase name="cart" classname="cart" file="e2e/tests/cart.yaml" time="20.500">
      <failure message="cart total is &quot;$3&quot; &amp; &lt;b&gt;" type="assertion">cart total is "$3" &amp; &lt;b&gt;
expected: $4
actual: $3</failure>
    </testcase>
    <testcase name="pay" classname="pay" file="e2e/tests/pay.yaml" time="1.234">
      <error message="cost limit $1.00 reached" type="budget">cost limit $1.00 reached
reason: budget (test)</error>
    </testcase>
    <testcase name="refund" classname="refund" time="0.000">
      <skipped message="not started: the run was cancelled"/>
    </testcase>
  </testsuite>
</testsuites>
`);
  parseXml(xml);
});

test('markdown summary: table with status, reason, duration, cost and budget lines', () => {
  const tests = [
    result({ testId: 'login', meteredCostUsd: 0.1, teardown: { status: 'passed', skipped: false, message: '', steps: [], costUsd: 0.02, usage: zero, durationMs: 0 } }),
    result({ testId: 'a|b', status: 'failed', message: 'line1\nline2 | pipe <script>x</script> *bold* `code`', steps: [failedStep('stuck')] }),
    result({ testId: 'pay', status: 'error', reason: 'budget', budgetScope: 'run', message: 'run limit' }),
    result({ testId: 'flaky', flaky: true }),
  ];
  const limits = { timeoutMs: 600_000, maxCostUsd: 1, maxActionsPerStep: 25, maxActionsPerTest: 200 };
  const budget = runBudgetReport(tests.map((t) => testBudgetReport(t, limits)), { maxCostUsd: 5 });
  const md = runSummaryMarkdown({ ...run(tests, { notStarted: [{ testId: 'later', notStarted: 'budget' }] }), budget });
  const rows = md.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| Test') && !l.startsWith('| ---'));
  assert.equal(rows.length, 5);
  for (const r of rows) assert.equal(r.split(/(?<!\\)\|/).length, 7, `five cells in ${r}`);
  // Failures and errors first, then not started, flaky, passed.
  assert.equal(rows[0], '| a\\|b | failed | stuck: line1 line2 \\| pipe &lt;script&gt;x&lt;/script&gt; \\*bold\\* \\`code\\` | 1s | $0.12 |');
  assert.equal(rows[1], '| pay | error | budget (run): run limit | 1s | $0.12 |');
  assert.equal(rows[2], '| later | skipped | not started: the run reached its cost limit | - | - |');
  assert.equal(rows[3], '| flaky | flaky |  | 1s | $0.12 |');
  assert.equal(rows[4], '| login | passed |  | 1s | $0.12 |');
  assert.match(md, /\*\*5 tests\*\*: 2 passed, 1 flaky, 1 failed, 1 errors, 1 skipped in 5s, \$0\.48/);
  assert.ok(md.includes('### Budget\n\n```text\n'));
  assert.ok(md.includes('run  $0.48 / $5.00 (9%)'));
  assert.ok(!md.includes('<script>'));
});

test('markdown summary: a backtick run in a test id cannot close the budget block', () => {
  const t = result({ testId: 'x````y' });
  const budget = runBudgetReport([testBudgetReport(t, { timeoutMs: 1000, maxCostUsd: 1, maxActionsPerStep: 1, maxActionsPerTest: 1 })], { maxCostUsd: 1 });
  const md = runSummaryMarkdown({ ...run([t]), budget });
  assert.ok(md.includes('`````text\n'));
  assert.ok(md.trimEnd().endsWith('`````'));
});

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), 'apollo-reports-'));
}

test('writeReports creates the dir and writes junit.xml and summary.md atomically', async () => {
  const root = await tempDir();
  try {
    const dir = path.join(root, 'artifacts', 'run-1');
    await writeReports(dir, run([result()]));
    await writeFile(path.join(dir, 'junit.xml'), 'old');
    const out = await writeReports(dir, run([result({ testId: 'second' })]));
    assert.equal(path.basename(out.junit), 'junit.xml');
    const xml = await readFile(out.junit, 'utf8');
    assert.equal(cases(xml)[0]!.attrs.name, 'second');
    assert.match(await readFile(out.summary, 'utf8'), /\| second \| passed/);
    assert.deepEqual((await readdir(dir)).sort(), ['junit.xml', 'summary.json', 'summary.md'], 'no temp files left behind');
    assert.equal(out.json, path.join(dir, 'summary.json'));
    assert.equal(JSON.parse(await readFile(out.json, 'utf8')).tests[0].id, 'second');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('writeReports: a failed rename leaves the old file and no temp file', async () => {
  const root = await tempDir();
  try {
    // A non-empty directory where junit.xml should go makes the rename fail.
    await mkdir(path.join(root, 'junit.xml', 'keep'), { recursive: true });
    await assert.rejects(writeReports(root, run([result()])));
    assert.deepEqual(await readdir(root), ['junit.xml']);
    assert.deepEqual(await readdir(path.join(root, 'junit.xml')), ['keep']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('writeReports replaces a junit.xml symlink that leaves the artifacts dir, without writing through it', async () => {
  const root = await tempDir();
  try {
    const dir = path.join(root, 'artifacts');
    await mkdir(dir);
    const outside = path.join(root, 'outside.txt');
    await writeFile(outside, 'untouched');
    await symlink(outside, path.join(dir, 'junit.xml'));
    const out = await writeReports(dir, run([result()]));
    assert.equal(await readFile(outside, 'utf8'), 'untouched');
    assert.ok(!(await lstat(path.join(dir, 'junit.xml'))).isSymbolicLink(), 'the link itself was replaced');
    assert.equal(cases(await readFile(out.junit, 'utf8'))[0]!.attrs.name, 'login');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('writeReports replaces a junit.xml symlink to another file in the dir, leaving that file alone', async () => {
  const root = await tempDir();
  try {
    await writeFile(path.join(root, 'other.txt'), 'precious');
    await symlink('other.txt', path.join(root, 'junit.xml'));
    await writeReports(root, run([result()]));
    assert.equal(await readFile(path.join(root, 'other.txt'), 'utf8'), 'precious');
    assert.ok(!(await lstat(path.join(root, 'junit.xml'))).isSymbolicLink());
    assert.deepEqual((await readdir(root)).sort(), ['junit.xml', 'other.txt', 'summary.json', 'summary.md']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('writeReports returns paths under the dir as given, not its realpath', async () => {
  const root = await tempDir();
  try {
    const real = path.join(root, 'real');
    await mkdir(real);
    const link = path.join(root, 'link');
    await symlink(real, link);
    const out = await writeReports(link, run([result()]));
    assert.deepEqual(out, { junit: path.join(link, 'junit.xml'), summary: path.join(link, 'summary.md'), json: path.join(link, 'summary.json') });
    assert.deepEqual((await readdir(real)).sort(), ['junit.xml', 'summary.json', 'summary.md']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// ---- Review fixes ----

/** Whether `name args` runs (the tool is on PATH). */
function tool(name: string, args: string[]): boolean {
  try {
    execFileSync(name, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('markdown cells neutralise mentions, issue refs, math and autolinks', () => {
  const nasty = 'cc @octocat fixes #1 owner/repo#3 $\\sqrt{x}$ $$y$$ https://evil.example/x WWW.evil.example';
  const md = runSummaryMarkdown(run([result({ testId: nasty, status: 'failed', message: nasty })]));
  const row = md.split('\n').find((l) => l.startsWith('| cc'))!.split(' | ').slice(0, 3).join(' | '); // the Cost cell has its own $
  for (const raw of ['@', '://', 'www.', 'WWW.']) assert.ok(!row.includes(raw), `no raw ${raw}`);
  assert.ok(!/#(?!\d+;)/.test(row.replace(/&#\d+;/g, '')), 'every # is part of a character reference');
  assert.ok(!/(?<!\\)\$/.test(row), 'every $ is escaped');
  assert.ok(row.includes('cc &#64;octocat fixes &#35;1 owner/repo&#35;3 \\$\\\\sqrt{x}\\$ \\$\\$y\\$\\$ https&#58;//evil.example/x WWW&#46;evil.example'));
  assert.ok(md.startsWith('## apollo\n'));
});

test('markdown cells render as plain text under pandoc (gfm with math)', { skip: !tool('pandoc', ['--version']) && 'pandoc not on PATH' }, () => {
  const nasty = 'cc @octocat #1 $x$ https://evil.example/x www.evil.example <b>hi</b> *em* [l](https://x)';
  const md = runSummaryMarkdown(run([result({ testId: nasty, status: 'failed', message: nasty })]));
  const page = execFileSync('pandoc', ['-f', 'gfm+tex_math_dollars', '-t', 'html', '--wrap=none'], { input: md, encoding: 'utf8' });
  const html = page.slice(page.indexOf('<tbody>')); // the totals line is bold on purpose
  assert.ok(!/<a\b/.test(html), `no links in ${html}`);
  assert.ok(!html.includes('class="math'), 'no math');
  assert.ok(!/<(b|em|strong)>/.test(html), 'no inline markup');
  assert.ok(html.includes('cc @octocat #1 $x$ https://evil.example/x www.evil.example &lt;b&gt;hi&lt;/b&gt; *em* [l](https://x)'), 'the text reads back as written');
});

test('params labels cap each value at 40 code points and the label at 120', () => {
  const long = '\u{1F680}'.repeat(100);
  const xml = junitXml(run([result({ testId: 'p[0]', params: { user: long, b: 'x'.repeat(50), c: 'y'.repeat(50), d: 'z' } })]));
  const name = cases(xml)[0]!.attrs.name!;
  const label = name.slice('p[0] ['.length, -1);
  assert.equal(Array.from(label).length, 120);
  assert.ok(label.startsWith(`user=${'\u{1F680}'.repeat(39)}…, b=${'x'.repeat(39)}…, c=`));
  assert.ok(label.endsWith('…'));
  const short = junitXml(run([result({ testId: 'q', params: { a: '1', b: 'x'.repeat(40) } })]));
  assert.equal(cases(short)[0]!.attrs.name, `q [a=1, b=${'x'.repeat(40)}]`, 'values at the cap are not cut');
});

test('markdown: the Test cell is shortened', () => {
  const md = runSummaryMarkdown(run([result({ testId: 'x'.repeat(1000) })]));
  const row = md.split('\n').find((l) => l.startsWith('| xx'))!;
  const cell = row.split(' | ')[0]!.slice(2);
  assert.equal(Array.from(cell).length, 160);
  assert.ok(cell.endsWith('…'));
});

test('markdown: rows are capped, failures first, and 5,000 tests stay under 1 MiB', () => {
  const heavy = `${'@#$|<&'.repeat(200)}\u{1F680}`;
  const tests = Array.from({ length: 5000 }, (_, i) => result({
    testId: `t${i} ${heavy}`, params: { p: heavy, q: heavy }, message: heavy,
    ...(i % 1000 === 7 ? { status: 'failed' as const } : i % 1000 === 8 ? { status: 'error' as const, reason: 'timeout' as const } : {}),
  }));
  const md = runSummaryMarkdown(run(tests));
  assert.ok(Buffer.byteLength(md) < 1024 * 1024, `${Buffer.byteLength(md)} bytes`);
  const rows = md.split('\n').filter((l) => l.startsWith('| t'));
  assert.equal(rows.length, 200);
  // In input order: t7 failed, t8 error, t1007 failed, ...
  assert.deepEqual(rows.slice(0, 10).map((r) => r.split(' | ')[1]), Array.from({ length: 10 }, (_, i) => (i % 2 ? 'error' : 'failed')));
  assert.ok(rows[10]!.includes(' | passed | '));
  assert.ok(md.includes('\n4800 passed tests not shown.\n'));
  assert.match(md, /\*\*5000 tests\*\*: 4990 passed, 5 failed, 5 errors/);

  const small = runSummaryMarkdown(run([result({ testId: 'a' }), result({ testId: 'b', status: 'failed', message: 'x' }), result({ testId: 'c' })], { notStarted: [{ testId: 'd', notStarted: 'budget' }] }), { maxRows: 1 });
  assert.deepEqual(small.split('\n').filter((l) => /^\| [a-d] /.test(l)).map((l) => l[2]), ['b']);
  assert.ok(small.includes('\n3 tests not shown: 1 skipped, 2 passed.\n'));
});

test('invalid startedAt and NaN or Infinity durations', () => {
  const tests = [result({ durationMs: Number.NaN }), result({ testId: 'inf', durationMs: Number.POSITIVE_INFINITY })];
  const xml = junitXml(run(tests, { startedAt: 'not a date', durationMs: Number.NaN }));
  const suite = parseXml(xml).children[0]!;
  assert.equal(suite.attrs.timestamp, undefined);
  assert.equal(suite.attrs.time, '0.000');
  assert.deepEqual(suite.children.map((c) => c.attrs.time), ['0.000', '0.000']);
  const md = runSummaryMarkdown(run(tests, { startedAt: 'not a date', durationMs: Number.POSITIVE_INFINITY }));
  assert.ok(!md.includes('no limit'));
  assert.match(md, /in —, /);
  assert.ok(md.includes('| login | passed |  | — | $0.12 |'));
  assert.ok(md.includes('| inf | passed |  | — | $0.12 |'));
  const json = runSummaryJson(run(tests, { startedAt: 'not a date', durationMs: Number.NaN }));
  assert.equal(json.startedAt, null);
  assert.equal(json.durationMs, null);
  assert.deepEqual(json.tests.map((t) => t.durationMs), [null, null]);
});

test('budgetScope actions is reported', () => {
  const t = result({ testId: 'acts', status: 'error', reason: 'budget', budgetScope: 'actions', message: 'action total reached' });
  const err = child(cases(junitXml(run([t])))[0]!, 'error')!;
  assert.equal(err.attrs.type, 'budget');
  assert.match(err.text, /\nreason: budget \(actions\)$/);
  assert.ok(runSummaryMarkdown(run([t])).includes('| acts | error | budget (actions): action total reached |'));
  assert.equal(runSummaryJson(run([t])).tests[0]!.budgetScope, 'actions');
});

test('not-started tests keep their file and params', () => {
  const input = run([], { notStarted: [{ testId: 'auth/login[1]', file: 'auth/login.yaml', params: { user: 'b' }, notStarted: 'budget' }], filePathPrefix: 'tests' });
  const tc = cases(junitXml(input))[0]!;
  assert.deepEqual(tc.attrs, { name: 'auth/login[1] [user=b]', classname: 'auth.login', file: 'tests/auth/login.yaml', time: '0.000' });
  assert.ok(child(tc, 'skipped'));
  assert.ok(runSummaryMarkdown(input).includes('| auth/login\\[1\\] \\[user=b\\] | skipped |'));
  const j = runSummaryJson(input).tests[0]!;
  assert.deepEqual([j.file, j.params, j.status, j.type], ['tests/auth/login.yaml', { user: 'b' }, 'skipped', 'budget']);
});

test('tests skipped for the platform: a JUnit skipped case with the reason, counted; listed apart in summary.json and summary.md', () => {
  const reason = 'test runs on ios only; the device is android';
  const input = run([result()], {
    notStarted: [{ testId: 'later', notStarted: 'cancelled' }],
    skipped: [{ testId: 'auth/face-id[0]', reason, file: 'auth/face-id.yaml', params: { user: 'a' } }],
    filePathPrefix: 'e2e/tests',
  });
  const xml = junitXml(input);
  const suite = parseXml(xml).children[0]!;
  assert.deepEqual([suite.attrs.tests, suite.attrs.failures, suite.attrs.errors, suite.attrs.skipped], ['3', '0', '0', '2']);
  const tc = cases(xml)[2]!;
  assert.deepEqual(tc.attrs, { name: 'auth/face-id[0] [user=a]', classname: 'auth.face-id', file: 'e2e/tests/auth/face-id.yaml', time: '0.000' });
  assert.deepEqual(tc.children.map((c) => [c.name, c.attrs.message]), [['skipped', reason]]);
  assert.equal(child(cases(xml)[1]!, 'skipped')!.attrs.message, 'not started: the run was cancelled', 'a test that did not start keeps its own message');

  const json = runSummaryJson(input);
  assert.deepEqual(json.totals, { tests: 3, passed: 1, flaky: 0, failed: 0, errors: 0, skipped: 2, platformSkipped: 1, notFinished: 0 });
  assert.deepEqual(json.tests.map((t) => [t.id, t.status, t.type, t.message]), [
    ['login', 'passed', null, 'all steps passed'],
    ['later', 'skipped', 'cancelled', 'not started: the run was cancelled'],
    ['auth/face-id[0]', 'skipped', PLATFORM_SKIP_TYPE, reason],
  ]);
  assert.deepEqual(json.tests[2], {
    id: 'auth/face-id[0]', name: 'auth/face-id[0] [user=a]', file: 'e2e/tests/auth/face-id.yaml', params: { user: 'a' }, status: 'skipped',
    type: 'platform', reason: null, budgetScope: null, message: reason, durationMs: null, costUsd: null,
    retriedCostUsd: null, attempts: null, cache: null, artifacts: [], flakyFailures: [],
  });
  assert.deepEqual(Object.keys(json.tests[2]!), Object.keys(json.tests[0]!), 'every test has the same fields');

  const md = runSummaryMarkdown(input);
  assert.match(md, /\*\*3 tests\*\*: 1 passed, 0 failed, 0 errors, 2 skipped \(1 for their platform\) in 5s/);
  const rows = md.split('\n').filter((l) => l.startsWith('| ') && !l.startsWith('| Test') && !l.startsWith('| ---'));
  // Not started first, then passed, then the tests skipped for the platform.
  assert.deepEqual(rows, [
    '| later | skipped | not started: the run was cancelled | - | - |',
    '| login | passed |  | 1s | $0.12 |',
    '| auth/face-id\\[0\\] \\[user=a\\] | skipped | platform: test runs on ios only; the device is android | - | - |',
  ]);

  // Only skipped tests: still one case each, counted.
  const only = parseXml(junitXml(run([], { skipped: [{ testId: 'face-id', reason }] }))).children[0]!;
  assert.deepEqual([only.attrs.tests, only.attrs.skipped], ['1', '1']);
  assert.match(runSummaryMarkdown(run([], { skipped: [{ testId: 'face-id', reason: '`a` | <b>@x' }] })), /\| face-id \| skipped \| platform: \\`a\\` \\\| &lt;b&gt;&#64;x \| - \| - \|/);
});

test('flaky tests get one Surefire flakyFailure per earlier attempt; failed reruns get rerunFailure', () => {
  const xml = junitXml(run([
    result({ testId: 'f', flaky: true, flakyFailures: ['attempt 1: "x" <not> found', 'attempt 2: timeout'] }),
    result({ testId: 'g', status: 'failed', message: 'still bad', flakyFailures: ['attempt 1: bad'] }),
  ]));
  const [f, g] = cases(xml);
  assert.deepEqual(f!.children.filter((c) => c.name === 'flakyFailure').map((c) => [c.attrs.message, c.attrs.type, c.text]), [
    ['attempt 1: "x" <not> found', 'flaky', 'attempt 1: "x" <not> found'],
    ['attempt 2: timeout', 'flaky', 'attempt 2: timeout'],
  ]);
  assert.ok(!child(f!, 'failure'), 'a flaky pass is still a pass');
  assert.deepEqual(g!.children.map((c) => c.name), ['failure', 'rerunFailure']);
  assert.equal(parseXml(xml).children[0]!.attrs.failures, '1');
  assert.deepEqual(runSummaryJson(run([result({ flaky: true, flakyFailures: ['a'] })])).tests[0]!.flakyFailures, ['a']);
});

test('summary.json: deterministic run data from the same input, no step text', () => {
  const tests = [
    result({ testId: 'auth/login[0]', file: 'auth/login.yaml', params: { user: 'a' }, artifacts: ['a.png'], flaky: true, steps: [failedStep('stuck')] }),
    result({ testId: 'cart', status: 'failed', cause: 'assertion', message: 'total', diff: { expected: '$4', actual: '$3' } }),
    result({ testId: 'pay', status: 'error', reason: 'budget', budgetScope: 'run', message: 'run limit' }),
  ];
  const limits = { timeoutMs: 1000, maxCostUsd: 1, maxActionsPerStep: 1, maxActionsPerTest: 1 };
  const budget = runBudgetReport(tests.map((t) => testBudgetReport(t, limits)), { maxCostUsd: Number.POSITIVE_INFINITY });
  const input = { ...run(tests, { notStarted: [{ testId: 'later', notStarted: 'cancelled' as const }], filePathPrefix: 'e2e' }), budget, exitCode: 4 as const };
  const json = runSummaryJson(input);
  assert.equal(JSON.stringify(json), JSON.stringify(runSummaryJson(structuredClone(input))));
  assert.ok(!JSON.stringify(json).includes('must not appear'));
  assert.deepEqual({ ...json, tests: undefined }, {
    schemaVersion: 2, state: 'done', outcome: 'stopped', exitCode: 4, suiteName: 'apollo', startedAt: '2026-12-13T10:00:00Z', durationMs: 5000,
    totals: { tests: 4, passed: 1, flaky: 1, failed: 1, errors: 1, skipped: 1, platformSkipped: 0, notFinished: 0 },
    costUsd: 0.36, cache: null, timings: null, tests: undefined, problems: [], budget: { costUsd: budget.cost.used, limitUsd: null, exceeded: false, actionsUsed: budget.actionsUsed },
  });
  assert.deepEqual(json.tests[0], {
    id: 'auth/login[0]', name: 'auth/login[0] [user=a]', file: 'e2e/auth/login.yaml', params: { user: 'a' }, status: 'flaky',
    type: null, reason: null, budgetScope: null, message: 'all steps passed', durationMs: 1234, costUsd: 0.12,
    retriedCostUsd: 0, attempts: 1, cache: null, artifacts: ['a.png'], flakyFailures: [],
  });
  assert.deepEqual(json.tests.map((t) => [t.retriedCostUsd, t.attempts, t.cache]).at(-1), [null, null, null], 'a test that did not start');
  assert.deepEqual(json.tests.map((t) => [t.id, t.status, t.type, t.reason, t.budgetScope]), [
    ['auth/login[0]', 'flaky', null, null, null],
    ['cart', 'failed', 'assertion', null, null],
    ['pay', 'error', 'budget', 'budget', 'run'],
    ['later', 'skipped', 'cancelled', null, null],
  ]);
  const keys = (o: object): string[] => Object.keys(o);
  assert.deepEqual(keys(json.tests[3]!), keys(json.tests[0]!), 'every test has the same fields');
});

test('summary.json: attempts, retried spend and replay-cache counts per test and for the run', () => {
  const tests = [
    result({
      testId: 'retried', meteredCostUsd: 0.1, teardown: { status: 'passed', skipped: false, message: '', steps: [], costUsd: 0.02, usage: zero, durationMs: 1 },
      retriedCostUsd: 0.25, attempts: 3, cache: { hits: 4, misses: 2, healQueued: 1, healed: 1 },
    }),
    // healed is unknown on a result the write never reached: counted as 0, like the budget report.
    result({ testId: 'cached', cache: { hits: 1, misses: 0, healQueued: 1 } }),
    result({ testId: 'live' }),
  ];
  const json = runSummaryJson(run(tests));
  assert.deepEqual(json.tests.map((t) => [t.id, t.costUsd, t.retriedCostUsd, t.attempts, t.cache]), [
    ['retried', 0.1 + 0.02 + 0.25, 0.25, 3, { hits: 4, misses: 2, healQueued: 1, healed: 1 }],
    ['cached', 0.12, 0, 1, { hits: 1, misses: 0, healQueued: 1, healed: 0 }],
    ['live', 0.12, 0, 1, null],
  ]);
  assert.deepEqual(json.cache, { hits: 5, misses: 2, healQueued: 2, healed: 1 });
  assert.equal(runSummaryJson(run([result()])).cache, null);
  assert.equal(runSummaryJson(run([result({ retriedCostUsd: Number.NaN })])).tests[0]!.retriedCostUsd, null);
  // The run's cache totals match the budget report's for the same tests.
  const limits = { timeoutMs: 1000, maxCostUsd: 1, maxActionsPerStep: 1, maxActionsPerTest: 1 };
  const budget = runBudgetReport(tests.map((t) => testBudgetReport(t, limits)), { maxCostUsd: 1 });
  assert.deepEqual(budget.cache, { hits: json.cache!.hits, misses: json.cache!.misses, healed: json.cache!.healed });
});

test('run problems reach summary.json and JUnit: a test\'s in its case\'s <system-err>, the run\'s in the suite\'s; warnings marked', () => {
  const r = run([result({ testId: 'a', status: 'error', message: 'timed out' }), result({ testId: 'b' })], {
    notStarted: [{ testId: 'c', notStarted: 'aborted' }],
    problems: [
      { kind: 'config', message: 'bad <flag>' },
      { kind: 'device', testId: 'a', message: 'device emu-1 is quarantined after test a, later tests do not use it: reset of emu-1 failed: adb & co', warning: true },
      { kind: 'sink', testId: 'c', message: 'artifact sink failed' },
      { kind: 'device', testId: 'gone', message: 'a test with no case' },
    ],
  });
  assert.deepEqual(runSummaryJson(r).problems, [
    { kind: 'config', testId: null, message: 'bad <flag>', warning: false },
    { kind: 'device', testId: 'a', message: 'device emu-1 is quarantined after test a, later tests do not use it: reset of emu-1 failed: adb & co', warning: true },
    { kind: 'sink', testId: 'c', message: 'artifact sink failed', warning: false },
    { kind: 'device', testId: 'gone', message: 'a test with no case', warning: false },
  ]);
  const xml = junitXml(r);
  const byName = new Map(cases(xml).map((tc) => [tc.attrs.name, tc.children.map((c) => c.name)]));
  assert.deepEqual(byName.get('a'), ['error', 'system-err']);
  assert.deepEqual(byName.get('b'), [], 'a test with no problem has no system-err');
  assert.deepEqual(byName.get('c'), ['skipped', 'system-err']);
  assert.match(xml, /<testcase name="a"[^]*?<system-err>warning \(device\): device emu-1 is quarantined after test a, later tests do not use it: reset of emu-1 failed: adb &amp; co<\/system-err>\n {4}<\/testcase>/);
  assert.match(xml, /<system-err>problem \(sink\): artifact sink failed<\/system-err>/);
  assert.match(xml, /\n {4}<system-err>problem \(config\): bad &lt;flag&gt;\nproblem \(device\): a test with no case<\/system-err>\n {2}<\/testsuite>/, 'the run\'s own, after the cases');
  assert.doesNotMatch(junitXml(run([result({ testId: 'a' })])), /system-err/);
});

test('the XML also parses with a real XML parser (xmllint or python3)', (t) => {
  const nasty = 'a\u0000b\u0008c ]]> <tag attr="x"> & \'q\' \u{1F680} \uD800 ￾ tab\there\nline2\r\n';
  const xml = junitXml(run([
    result({ testId: `id ${nasty}`, status: 'failed', message: nasty, file: `f]]>"<.yaml`, params: { p: nasty }, artifacts: [`shots/${nasty}.png`], flakyFailures: [nasty] }),
    result({ testId: 'e', status: 'error', reason: 'budget', budgetScope: 'actions', message: nasty }),
  ], { notStarted: [{ testId: 'n', notStarted: 'budget', params: { p: nasty } }], skipped: [{ testId: 's', reason: nasty, params: { p: nasty } }], problems: [{ kind: 'device', testId: 'e', message: nasty, warning: true }, { kind: 'config', message: nasty }] }));
  let checked = 0;
  if (tool('xmllint', ['--version'])) {
    execFileSync('xmllint', ['--noout', '-'], { input: xml });
    checked++;
  }
  if (tool('python3', ['-I', '-c', 'pass'])) {
    const out = execFileSync('python3', ['-I', '-c', [
      'import sys, json, xml.etree.ElementTree as E',
      'r = E.fromstring(sys.stdin.buffer.read())',
      'print(json.dumps([[tc.get("name"), [c.tag for c in tc]] for tc in r.iter("testcase")]))',
    ].join('\n')], { input: xml, encoding: 'utf8' });
    const ours = cases(xml).map((tc) => [tc.attrs.name, tc.children.map((c) => c.name)]);
    assert.deepEqual(JSON.parse(out), ours, 'python reads the same names and children as the test checker');
    checked++;
  }
  if (!checked) t.skip('neither xmllint nor python3 on PATH');
});

test('concurrent writeReports leave complete files and no temp files', async () => {
  const root = await tempDir();
  try {
    await Promise.all(Array.from({ length: 30 }, (_, i) => writeReports(root, run([result({ testId: `t${i}` })]))));
    assert.deepEqual((await readdir(root)).sort(), ['junit.xml', 'summary.json', 'summary.md']);
    const name = cases(await readFile(path.join(root, 'junit.xml'), 'utf8'))[0]!.attrs.name!;
    assert.match(name, /^t\d+$/);
    assert.match(await readFile(path.join(root, 'summary.md'), 'utf8'), /\| t\d+ \| passed/);
    assert.match(JSON.parse(await readFile(path.join(root, 'summary.json'), 'utf8')).tests[0].id, /^t\d+$/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the suite and the flows are named in every report, without touching what was there', () => {
  const suite = { name: 'Nightly <checks>', description: 'Everything\nat night | @team' };
  const flows = [{ flow: 'auth/login', name: 'Sign in', description: 'Signs the shopper in' }, { flow: 'quiet' }];
  const input = run([result()], { suite, flows });

  const json = runSummaryJson(input);
  assert.equal(json.suiteName, 'apollo');
  assert.deepEqual(json.suite, suite);
  assert.deepEqual(json.flows, [flows[0], { flow: 'quiet', name: null, description: null }]);

  const xml = junitXml(input);
  const testsuite = parseXml(xml).children[0]!;
  assert.equal(testsuite.attrs.name, 'apollo');
  assert.equal(testsuite.children[0]!.name, 'properties', 'before the testcases');
  assert.deepEqual(testsuite.children[0]!.children.map((p) => [p.attrs.name, p.attrs.value]), [
    ['suite.name', 'Nightly <checks>'],
    ['suite.description', 'Everything\nat night | @team'],
    ['flow.auth/login.name', 'Sign in'],
    ['flow.auth/login.description', 'Signs the shopper in'],
  ]);

  const md = runSummaryMarkdown(input);
  assert.match(md, /^## apollo\n\nSuite Nightly &lt;checks&gt;: Everything at night \\\| &#64;team\n/);
  assert.match(md, /\n### Flows\n\n- auth\/login: Sign in: Signs the shopper in\n/);
  assert.doesNotMatch(md, /quiet/, 'a flow that says nothing about itself has no line');

  const plain = run([result()]);
  assert.equal('suite' in runSummaryJson(plain) || 'flows' in runSummaryJson(plain), false);
  assert.doesNotMatch(junitXml(plain), /<properties>\n {6}<property name="suite/);
  assert.doesNotMatch(runSummaryMarkdown(plain), /Suite|### Flows/);
});

test('markdown summary: the run\'s warnings are listed, and only the warnings', () => {
  const md = runSummaryMarkdown(run([result({ testId: 'a' })], {
    problems: [
      { kind: 'spec', code: 'load_warning', testId: 'a', warning: true, message: 'tests/a.yaml: line 3: push | <b>\nsecond line' },
      { kind: 'device', code: 'device_quarantined', warning: true, message: 'emulator-5554 was set aside' },
      { kind: 'sink', code: 'reports_write_failed', message: 'not a warning' },
    ],
  }));
  assert.ok(md.includes('\n### Warnings\n\n- a: tests/a.yaml: line 3: push \\| &lt;b&gt; second line\n- emulator-5554 was set aside\n'), md);
  assert.ok(!md.includes('not a warning'));
  assert.ok(!runSummaryMarkdown(run([result({ testId: 'a' })])).includes('### Warnings'));
  const many = Array.from({ length: 53 }, (_, i) => ({ kind: 'spec' as const, code: 'load_warning' as const, warning: true, message: `w${i}` }));
  assert.ok(runSummaryMarkdown(run([], { problems: many })).includes('- w49\n- 3 more not shown\n'));
  // Over the limit, a warning that many tests share crowds no other one out.
  const shared = Array.from({ length: 60 }, (_, i) => ({ kind: 'spec' as const, code: 'load_warning' as const, warning: true, testId: `t${i}`, message: 'flows/f.yaml: refused' }));
  const crowded = runSummaryMarkdown(run([], { problems: [...shared, { kind: 'device', code: 'device_quarantined', warning: true, message: 'emulator-5554 was set aside' }] }));
  assert.ok(crowded.includes('\n### Warnings\n\n- t0: flows/f.yaml: refused\n- emulator-5554 was set aside\n- t1: flows/f.yaml: refused\n'), crowded);
  assert.ok(crowded.includes('- t48: flows/f.yaml: refused\n- 11 more not shown\n'), crowded);
});
