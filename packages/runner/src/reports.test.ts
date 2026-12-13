import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PathEscapeError } from '@appolo/security';
import { junitXml, runSummaryMarkdown, writeReports, type ReportRun, type ReportTest } from './reports.js';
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

const cases = (xml: string): El[] => parseXml(xml).children[0]!.children;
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
  suiteName: 'appolo', tests, startedAt: Date.UTC(2026, 11, 13, 10, 0, 0, 500), durationMs: 5000, ...over,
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
  assert.equal(tc.attrs.classname, 'f]]>"<.yaml');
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
  assert.deepEqual(tcs.map((t) => [t.attrs.name, t.attrs.classname, t.attrs.time]), [
    ['auth/login[0] [user=a, zip=1]', 'auth/login.yaml', '1.234'],
    ['auth/login[1] [user=b, zip=2]', 'auth/login.yaml', '1.234'],
    ['auth/logout[0] [user=a]', 'auth/logout', '1.234'],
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
  ], { notStarted: [{ testId: 'refund', notStarted: 'cancelled' }] });
  const xml = junitXml(input);
  assert.equal(xml, junitXml(structuredClone(input)));
  assert.equal(xml, `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="appolo" tests="4" failures="1" errors="1" skipped="1" time="5.000">
  <testsuite name="appolo" tests="4" failures="1" errors="1" skipped="1" time="5.000" timestamp="2026-12-13T10:00:00">
    <testcase name="auth/login[0] [user=a]" classname="auth/login.yaml" time="1.234">
      <properties>
        <property name="flaky" value="true"/>
        <property name="artifact" value="auth/login[0]/1.png"/>
      </properties>
      <system-out>[[ATTACHMENT|auth/login[0]/1.png]]</system-out>
    </testcase>
    <testcase name="cart" classname="cart.yaml" time="20.500">
      <failure message="cart total is &quot;$3&quot; &amp; &lt;b&gt;" type="assertion">cart total is "$3" &amp; &lt;b&gt;
expected: $4
actual: $3</failure>
    </testcase>
    <testcase name="pay" classname="pay.yaml" time="1.234">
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
  assert.equal(rows[0], '| login | passed |  | 1s | $0.12 |');
  assert.equal(rows[1], '| a\\|b | failed | stuck: line1 line2 \\| pipe &lt;script&gt;x&lt;/script&gt; \\*bold\\* \\`code\\` | 1s | $0.12 |');
  assert.equal(rows[2], '| pay | error | budget (run): run limit | 1s | $0.12 |');
  assert.equal(rows[3], '| flaky | flaky |  | 1s | $0.12 |');
  assert.equal(rows[4], '| later | skipped | not started: the run reached its cost limit | - | - |');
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
  return mkdtemp(path.join(tmpdir(), 'appolo-reports-'));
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
    assert.deepEqual((await readdir(dir)).sort(), ['junit.xml', 'summary.md'], 'no temp files left behind');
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

test('writeReports refuses a junit.xml symlink that leaves the artifacts dir', async () => {
  const root = await tempDir();
  try {
    const dir = path.join(root, 'artifacts');
    await mkdir(dir);
    const outside = path.join(root, 'outside.txt');
    await writeFile(outside, 'untouched');
    await symlink(outside, path.join(dir, 'junit.xml'));
    await assert.rejects(writeReports(dir, run([result()])), PathEscapeError);
    assert.equal(await readFile(outside, 'utf8'), 'untouched');
    assert.deepEqual(await readdir(dir), ['junit.xml']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
