import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { compileTestFile } from './compile.js';
import { resolveEnv } from './env.js';
import { SpecError } from './errors.js';
import { GlobError, globToRegExp, matchesGlob } from './glob.js';
import { substitute } from './placeholders.js';
import { SecretVault } from './secrets.js';
import { selectTestFiles } from './selection.js';
import { planRun } from './suite.js';
import { makeTree, yaml } from './test-helpers.js';
import { findWorkspace, listTestFiles, testIdFromFileName, testIdToFileName, workspaceAt } from './workspace.js';

const text = (s: { kind: string; text?: string }): string | undefined => s.text;

// Finding 1: typing is scoped to the secrets a test references.
test('forTest: a scoped vault types only the test secrets and still scrubs every secret', () => {
  const vault = new SecretVault({ password: 'hunter2', other: 'topsecret' });
  const scoped = vault.forTest(['password']);
  assert.equal(scoped.resolve('pw ${secrets.password}'), 'pw hunter2');
  assert.throws(() => scoped.resolve('${secrets.other}'), /secret "other" is not referenced by this test/);
  assert.equal(scoped.scrub('topsecret and hunter2'), '${secrets.other} and ${secrets.password}');
  assert.deepEqual(scoped.scope, ['password']);
  assert.throws(() => vault.forTest(['nope']), /unknown secret "nope"/);
  assert.throws(() => scoped.forTest(['other']), /outside this vault's scope/);
  assert.doesNotMatch(JSON.stringify(scoped), /hunter2|topsecret/);
});

// Finding 2: one substitution pass; inserted values are not substituted again.
test('substitute: inserted values are not re-substituted and leftover references are errors', () => {
  const r = substitute('${params.a} ${variables.v}', {
    params: { a: '${variables.v}' },
    variables: { v: '${params.a}' },
    secrets: new Set(['s']),
  });
  assert.equal(r.text, '${variables.v} ${params.a}');
  assert.equal(r.problems.length, 2);
  assert.match(r.problems[0]!, /value of \$\{params\.a\} contains \$\{variables\.v\}, which is not substituted again/);

  const s = substitute('Type ${params.pw}', { params: { pw: '${secrets.s}' }, secrets: new Set(['s']) });
  assert.deepEqual([s.text, s.problems, s.secrets], ['Type ${secrets.s}', [], ['s']]);
  const bad = substitute('Type ${params.pw}', { params: { pw: '${secrets.other}' }, secrets: new Set(['s']) });
  assert.match(bad.problems[0]!, /unknown secret \$\{secrets\.other\} \(inside the value of \$\{params\.pw\}\)/);
});

test('a params row cannot reference params; flow with: values are substituted once at the call site', async () => {
  const root = await makeTree({
    '.appolo/env/dev.yaml': yaml('variables:', '  host: dev.example.com', 'secrets:', '  pw: ${PW}'),
    '.appolo/flows/echo.yaml': yaml('params: { msg: null, d: "${variables.host}" }', 'steps: ["Say ${params.msg} at ${params.d}"]'),
    '.appolo/tests/row.yaml': yaml('name: r', 'params:', '  - { zip: "1", ref: "${params.zip}" }', 'steps: ["x ${params.ref}"]'),
    '.appolo/tests/flow.yaml': yaml(
      'name: f',
      'params: [{ m: "${variables.host}" }]',
      'steps:',
      '  - flow: echo',
      '    with: { msg: "${params.m} ${secrets.pw}" }',
    ),
  });
  const workspace = workspaceAt(root);
  const env = await resolveEnv(workspace, 'dev', { processEnv: { PW: 'hunter2' } });
  const err = await compileTestFile(path.join(root, '.appolo/tests/row.yaml'), { workspace, env }).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues[0]!.field, 'params[0].ref');
  assert.match(err.message, /a params row cannot use params/);

  const [c] = await compileTestFile(path.join(root, '.appolo/tests/flow.yaml'), { workspace, env });
  assert.deepEqual(c!.steps.map(text), ['Say dev.example.com ${secrets.pw} at dev.example.com']);
  assert.deepEqual(c!.secrets, ['pw']);
});

// Finding 3: unquoted numbers keep their source text.
test('params rows and flow with: values keep the source text of numbers', async () => {
  const root = await makeTree({
    '.appolo/flows/card.yaml': yaml('params: { c: null, n: 007 }', 'steps: ["Card ${params.c} pin ${params.n}"]'),
    '.appolo/tests/t.yaml': yaml(
      'name: t ${params.zip}',
      'params:',
      '  - { zip: 01234, card: 1234567890123456789, rate: 1.50, ok: true }',
      'steps:',
      '  - Zip ${params.zip} ${params.rate} ${params.ok}',
      '  - flow: card',
      '    with: { c: 1234567890123456789 }',
    ),
  });
  const workspace = workspaceAt(root);
  const [c] = await compileTestFile(path.join(root, '.appolo/tests/t.yaml'), { workspace });
  assert.equal(c!.name, 't 01234');
  assert.deepEqual(c!.params, { zip: '01234', card: '1234567890123456789', rate: '1.50', ok: 'true' });
  assert.deepEqual(c!.steps.map(text), ['Zip 01234 1.50 true', 'Card 1234567890123456789 pin 007']);
});

// Finding 4: ids keep the relative path, and duplicates fail the plan.
test('test ids are unique per path; x.yaml next to x.yml fails planRun', async () => {
  const root = await makeTree({
    '.appolo/tests/a b.yaml': yaml('name: n1', 'steps: [x]'),
    '.appolo/tests/a-b.yaml': yaml('name: n2', 'steps: [x]'),
    '.appolo/tests/a/b.yaml': yaml('name: n3', 'steps: [x]'),
    '.appolo/tests/a__b.yaml': yaml('name: n4', 'steps: [x]'),
    '.appolo/tests/x.test.yaml': yaml('name: n5', 'steps: [x]'),
    '.appolo/tests/x-test.yaml': yaml('name: n6', 'steps: [x]'),
  });
  const plan = await planRun({ workspace: workspaceAt(root) });
  const ids = plan.selected.map((t) => t.id).sort();
  assert.deepEqual(ids, ['a b', 'a-b', 'a/b', 'a__b', 'x-test', 'x.test']);

  const dup = await makeTree({
    '.appolo/tests/a.yaml': yaml('name: a', 'steps: [x]'),
    '.appolo/tests/a.yml': yaml('name: dup', 'steps: [x]'),
  });
  await assert.rejects(planRun({ workspace: workspaceAt(dup) }), /test id "a" is also used by/);
});

// Finding 6: more encoded forms and more data types are scrubbed.
test('scrub catches base64 and base64url forms', () => {
  const v = new SecretVault({ pw: 'hunter2??>' });
  const b64 = Buffer.from('hunter2??>').toString('base64');
  assert.equal(v.scrub(`Authorization: Basic ${b64}`), 'Authorization: Basic ${secrets.pw}');
  assert.equal(v.scrub(`t=${Buffer.from('hunter2??>').toString('base64url')}`), 't=${secrets.pw}');
  assert.equal(v.scrub(`x=${b64.replace(/=+$/, '')}.`), 'x=${secrets.pw}.');
  assert.equal(v.scrub(JSON.stringify('é hunter2??>').replace(/é/, '\\u00e9')), '"\\u00e9 ${secrets.pw}"');
});

test('scrubDeep handles buffers, typed arrays, errors, maps and sets', () => {
  const v = new SecretVault({ pw: 'hunter2', mail: 'qa@example.com' });
  const out = v.scrubDeep({
    buf: Buffer.from('pw=hunter2'),
    u8: new Uint8Array(Buffer.from('mail qa@example.com')),
    bin: Buffer.from([0xff, 0x00, ...Buffer.from('hunter2'), 0xfe]),
    err: new Error('login failed for hunter2', { cause: new Error('qa@example.com') }),
    map: new Map([['hunter2', 'qa@example.com']]),
    set: new Set(['hunter2']),
    same: Buffer.from('nothing'),
  });
  assert.ok(Buffer.isBuffer(out.buf));
  assert.equal(out.buf.toString(), 'pw=${secrets.pw}');
  assert.ok(out.u8 instanceof Uint8Array);
  assert.equal(Buffer.from(out.u8).toString(), 'mail ${secrets.mail}');
  assert.deepEqual([...out.bin], [0xff, 0x00, ...Buffer.from('${secrets.pw}'), 0xfe]);
  assert.ok(out.err instanceof Error);
  assert.equal(out.err.message, 'login failed for ${secrets.pw}');
  assert.doesNotMatch(out.err.stack ?? '', /hunter2/);
  assert.equal((out.err.cause as Error).message, '${secrets.mail}');
  assert.deepEqual([...out.map], [['${secrets.pw}', '${secrets.mail}']]);
  assert.deepEqual([...out.set], ['${secrets.pw}']);
  assert.equal(out.same.toString(), 'nothing');
});

// Finding 7: only secrets used by selected tests must be set.
test('planRun fails only for unset secrets that selected tests use', async () => {
  const root = await makeTree({
    '.appolo/env/dev.yaml': yaml('secrets:', '  pw: ${PW}', '  token: ${TOKEN}'),
    '.appolo/tests/a.yaml': yaml('name: a', 'tags: [smoke]', 'steps: ["Type ${secrets.pw}"]'),
    '.appolo/tests/b.yaml': yaml('name: b', 'tags: [api]', 'steps: ["Use ${secrets.token}"]'),
  });
  const workspace = workspaceAt(root);
  const plan = await planRun({ workspace, tags: ['smoke'], processEnv: { PW: 'hunter2' } });
  assert.deepEqual(plan.selected.map((t) => t.id), ['a']);
  const err = await planRun({ workspace, processEnv: { PW: 'hunter2' } }).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues.length, 1);
  assert.equal(err.issues[0]!.line, 3);
  assert.match(err.message, /TOKEN is not set.*needed by b/);
});

// Finding 8: filter before compiling; CLI filters narrow a suite.
test('planRun: errors in tests left out by tags or platform do not fail the run', async () => {
  const root = await makeTree({
    '.appolo/tests/good.yaml': yaml('name: good', 'tags: [smoke]', 'steps: [x]'),
    '.appolo/tests/broken.yaml': yaml('name: broken', 'tags: [wip]', 'steps: ["${variables.nope}"]'),
    '.appolo/tests/ios.yaml': yaml('name: ios only', 'platforms: [ios]', 'tags: [smoke]', 'steps: ["${params.nope}"]'),
  });
  const workspace = workspaceAt(root);
  const plan = await planRun({ workspace, excludeTags: ['wip'], platform: 'android' });
  assert.deepEqual(plan.selected.map((t) => t.id), ['good']);
  assert.deepEqual(plan.skipped.map((s) => [s.test.id, s.test.name]), [['ios', 'ios only']]);
  await assert.rejects(planRun({ workspace, platform: 'android' }), /unknown variable|needs an environment/);
});

test('planRun: --tag and selectors narrow a suite instead of extending it', async () => {
  const root = await makeTree({
    '.appolo/suites/smoke.yaml': yaml('name: smoke', 'tests: ["auth/**"]', 'tags: [smoke]'),
    '.appolo/tests/auth/a.yaml': yaml('name: a', 'tags: [smoke, fast]', 'steps: [x]'),
    '.appolo/tests/auth/b.yaml': yaml('name: b', 'tags: [smoke]', 'steps: [x]'),
    '.appolo/tests/auth/c.yaml': yaml('name: c', 'tags: [fast]', 'steps: [x]'),
    '.appolo/tests/shop/d.yaml': yaml('name: d', 'tags: [smoke, fast]', 'steps: [x]'),
  });
  const workspace = workspaceAt(root);
  const ids = async (o: object): Promise<string[]> => (await planRun({ workspace, suite: 'smoke', ...o })).selected.map((t) => t.id);
  assert.deepEqual(await ids({}), ['auth/a', 'auth/b']);
  assert.deepEqual(await ids({ tags: ['fast'] }), ['auth/a']);
  assert.deepEqual(await ids({ selectors: ['auth/b.yaml', 'shop/d.yaml'] }), ['auth/b']);
  await assert.rejects(planRun({ workspace, suite: 'smoke', selectors: ['shop/d.yaml'] }), /selectors narrow the suite/);
});

// Finding 9: bad globs give a selector error; nested braces work.
test('glob: invalid ranges are selector errors; nested braces parse with depth', async () => {
  assert.throws(() => globToRegExp('[z-a].yaml'), (e: unknown) => e instanceof GlobError && /invalid test selector "\[z-a\]\.yaml"/.test(e.message));
  assert.equal(matchesGlob('{a,b{c,d}}.yaml', 'bd.yaml'), true);
  assert.equal(matchesGlob('{a,b{c,d}}.yaml', 'a.yaml'), true);
  assert.equal(matchesGlob('{a,b{c,d}}.yaml', 'b.yaml'), false);
  assert.equal(matchesGlob('{x,[,}]}.yaml', ',.yaml'), true);
  const root = await makeTree({ '.appolo/tests/a.yaml': yaml('name: a', 'steps: [x]') });
  await assert.rejects(selectTestFiles(workspaceAt(root), ['[z-a]*']), GlobError);
});

// Finding 10: containment and cycles use real paths.
test('symlinks out of the workspace are refused by listing, selectors and flows alike', async () => {
  const outside = await makeTree({ 'evil.yaml': yaml('name: evil', 'steps: [x]'), 'f.yaml': yaml('steps: [x]') });
  const root = await makeTree({
    '.appolo/tests/ok.yaml': yaml('name: ok', 'steps: [x]'),
    '.appolo/tests/shared/real.yaml': yaml('name: real', 'steps: [x]'),
    '.appolo/tests/f.yaml': yaml('name: f', 'steps: [{ flow: evil }]'),
    'common/c.yaml': yaml('name: c', 'steps: [x]'),
  });
  const ws = workspaceAt(root);
  await symlink(path.join(outside, 'evil.yaml'), path.join(ws.testsDir, 'evil.yaml'));
  await symlink(path.join(ws.testsDir, 'shared'), path.join(ws.testsDir, 'linked'));
  await symlink(path.join(root, 'common'), path.join(ws.testsDir, 'common'));
  await mkdir(ws.flowsDir, { recursive: true });
  await symlink(path.join(outside, 'f.yaml'), path.join(ws.flowsDir, 'evil.yaml'));
  const listed = (await listTestFiles(ws)).map((f) => path.relative(ws.testsDir, f));
  // the linked dir is followed (target inside the workspace) but its file is listed once, under its direct path
  assert.deepEqual(listed, ['common/c.yaml', 'f.yaml', 'ok.yaml', 'shared/real.yaml']);
  await assert.rejects(selectTestFiles(ws, ['evil.yaml']), /must stay inside .* symlink/);
  await assert.rejects(compileTestFile(path.join(ws.testsDir, 'f.yaml'), { workspace: ws }), /flow "evil" must stay inside/);
});

test('a flow reached under two names (symlink) is still a cycle', async () => {
  const root = await makeTree({
    '.appolo/flows/loop.yaml': yaml('steps:', '  - flow: alias'),
    '.appolo/tests/t.yaml': yaml('name: t', 'steps:', '  - flow: loop'),
  });
  const ws = workspaceAt(root);
  await symlink(path.join(ws.flowsDir, 'loop.yaml'), path.join(ws.flowsDir, 'alias.yaml'));
  const err = await compileTestFile(path.join(ws.testsDir, 't.yaml'), { workspace: ws }).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues.length, 1, err.message);
  assert.match(err.message, /flow cycle: loop -> alias/);
});

// Finding 11: overlapping dirs and `paths: null`.
test('tests: . does not pick up flows, env, suites or the config; paths: null is accepted', async () => {
  const root = await makeTree({
    'appolo.config.yaml': yaml('paths:', '  tests: .', '  flows: flows', '  env: env', '  suites: suites'),
    'flows/f.yaml': yaml('steps: [x]'),
    'env/dev.yaml': yaml('variables: {}'),
    'suites/s.yaml': yaml('name: s', 'tests: ["*.yaml"]'),
    'login.yaml': yaml('name: login', 'steps: [{ flow: f }]'),
  });
  const ws = await findWorkspace(root);
  assert.deepEqual((await listTestFiles(ws)).map((f) => path.relative(root, f)), ['login.yaml']);
  await assert.rejects(selectTestFiles(ws, ['flows/f.yaml']), /is not a test: it is under/);
  const plan = await planRun({ workspace: ws });
  assert.deepEqual(plan.selected.map((t) => t.id), ['login']);

  const nullPaths = await makeTree({ 'appolo.config.yaml': yaml('paths:', 'other: 1'), 'x/.keep': '' });
  assert.equal((await findWorkspace(nullPaths)).testsDir, path.join(nullPaths, '.appolo/tests'));
  const nullField = await makeTree({ 'appolo.config.yaml': yaml('paths:', '  tests:') });
  assert.equal((await findWorkspace(nullField)).testsDir, path.join(nullField, '.appolo/tests'));
});

// Finding 13: line numbers for empty files and call sites for flow errors.
test('an empty test file is reported at line 1; flow-body errors name the call site', async () => {
  const root = await makeTree({
    '.appolo/tests/empty.yaml': '',
    '.appolo/flows/inner.yaml': yaml('steps:', '  - Open ${variables.missing}'),
    '.appolo/flows/outer.yaml': yaml('steps:', '  - Go', '  - flow: inner'),
    '.appolo/tests/t.yaml': yaml('name: t', 'steps:', '  - x', '  - flow: outer'),
  });
  const ws = workspaceAt(root);
  const empty = await compileTestFile(path.join(ws.testsDir, 'empty.yaml'), { workspace: ws }).catch((e: unknown) => e);
  assert.ok(empty instanceof SpecError);
  assert.equal(empty.issues[0]!.line, 1);

  const err = await compileTestFile(path.join(ws.testsDir, 't.yaml'), { workspace: ws }).catch((e: unknown) => e);
  assert.ok(err instanceof SpecError);
  assert.equal(err.issues[0]!.file, path.join(ws.flowsDir, 'inner.yaml'));
  assert.equal(err.issues[0]!.line, 2);
  const outerAt = `${path.join(ws.flowsDir, 'outer.yaml')}:3`;
  const testAt = `${path.join(ws.testsDir, 't.yaml')}:4`;
  assert.ok(err.message.includes(`(in flow "inner" called at ${outerAt}, flow "outer" called at ${testAt})`), err.message);
});

// Round 2: a value cannot splice a new reference together with the text next to it.
test('substitute: ${params.p}{secrets.x} with p = "$" does not form ${secrets.x}', () => {
  const r = substitute('Type ${params.p}{secrets.x}', { params: { p: '$' }, secrets: new Set(['x']) });
  assert.equal(r.text, 'Type ${secrets.x}');
  assert.deepEqual(r.secrets, [], 'not recorded as a secret reference');
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0]!, /formed by joining a substituted value/);
  // Empty value between "$" and "{...}".
  const e = substitute('$${variables.e}{params.q}', { variables: { e: '' }, params: { q: 'v' } });
  assert.match(e.problems.join('\n'), /formed by joining/);
  // Real references next to values are fine.
  const ok = substitute('${params.p}${secrets.x}', { params: { p: '$' }, secrets: new Set(['x']) });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.secrets, ['x']);
});

test('testIdToFileName: reversible, path-safe file names for test ids', () => {
  const ids = ['auth/login flow', 'auth/login flow[0]', '..', '.hidden', 'a/../b', 'Ünïcode/ß', 'x%2Fy', 'con', 'COM1.x', 'trailing.', 'a\\b', 'tab\tname'];
  const names = ids.map(testIdToFileName);
  assert.equal(new Set(names).size, ids.length, 'distinct ids give distinct names');
  for (const [i, n] of names.entries()) {
    assert.match(n, /^[A-Za-z0-9._%-]+$/);
    assert.ok(n !== '.' && n !== '..' && !n.startsWith('.') && !n.endsWith('.'), n);
    assert.doesNotMatch(n, /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i);
    assert.equal(testIdFromFileName(n), ids[i]);
  }
  assert.equal(testIdToFileName('auth/login flow'), 'auth%2Flogin%20flow');
  assert.throws(() => testIdToFileName(''));
});
