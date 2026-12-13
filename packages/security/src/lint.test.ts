// Proves eslint.config.mjs rejects the shell and raw-HTML patterns behind
// artemis #55/#99/#139 and finalrun #129. Fixtures are strings, never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const eslint = new ESLint({ cwd: repoRoot });

async function lint(code: string, ext = 'ts'): Promise<string[]> {
  const [res] = await eslint.lintText(code, { filePath: `packages/security/src/__lint_fixture__.${ext}` });
  assert.ok(res, 'eslint returned no result');
  const fatal = res.messages.filter((m) => m.fatal);
  assert.deepEqual(fatal, [], `fixture did not parse: ${code}`);
  return res.messages.map((m) => m.ruleId ?? '');
}

const SECURITY_RULES = new Set(['no-restricted-imports', 'no-restricted-syntax', 'no-restricted-properties', 'no-eval', 'no-implied-eval', 'no-new-func']);

async function assertRejected(code: string, ext?: string): Promise<void> {
  const rules = await lint(code, ext);
  assert.ok(rules.some((r) => SECURITY_RULES.has(r)), `expected a security lint error for:\n${code}\ngot: ${rules.join(', ') || 'none'}`);
}

async function assertAccepted(code: string, ext?: string): Promise<void> {
  const rules = (await lint(code, ext)).filter((r) => SECURITY_RULES.has(r));
  assert.deepEqual(rules, [], `expected no security lint error for:\n${code}`);
}

test('rejects exec( and execSync( in every common spelling', async () => {
  await assertRejected("import { exec } from 'node:child_process';\nexport const x = exec;");
  await assertRejected("import { execSync } from 'child_process';\nexport const x = execSync;");
  await assertRejected("import * as cp from 'node:child_process';\ncp.exec(`adb shell monkey -p ${'x'}`);");
  await assertRejected("import cp from 'node:child_process';\ncp.execSync('ls');");
  await assertRejected("import childProcess from 'node:child_process';\nchildProcess.exec('ls');");
  await assertRejected("const { exec } = require('child_process');\nexec('ls');", 'cjs');
  await assertRejected("require('node:child_process').execSync('ls');", 'cjs');
});

test('rejects shell: true and other truthy shell options', async () => {
  await assertRejected("import { spawn } from 'node:child_process';\nspawn('adb', ['shell'], { shell: true });");
  await assertRejected("import { spawn } from 'node:child_process';\nspawn('adb', [], { 'shell': true });");
  await assertRejected("import { spawn } from 'node:child_process';\nspawn('adb', [], { shell: '/bin/sh' });");
  await assertRejected("export const opts = { shell: process.platform === 'win32' };");
});

test('rejects spawning a shell interpreter directly', async () => {
  await assertRejected("import { spawn } from 'node:child_process';\nspawn('sh', ['-c', 'adb devices']);");
  await assertRejected("import { execFile } from 'node:child_process';\nexecFile('cmd.exe', ['/c', 'dir']);");
  await assertRejected("declare const sec: { run(f: string, a: string[]): void };\nsec.run('bash', ['-c', 'id']);");
});

test('rejects dangerouslySetInnerHTML and raw HTML sinks', async () => {
  await assertRejected('export const el = <div dangerouslySetInnerHTML={{ __html: "x" }} />;', 'tsx');
  await assertRejected('export const props = { dangerouslySetInnerHTML: { __html: "x" } };');
  await assertRejected('declare const p: { dangerouslySetInnerHTML: unknown };\nexport const h = p.dangerouslySetInnerHTML;');
  await assertRejected("declare const el: { innerHTML: string };\nel.innerHTML = '<b>x</b>';");
  await assertRejected("declare const el: { insertAdjacentHTML(a: string, b: string): void };\nel.insertAdjacentHTML('beforeend', 'x');");
  await assertRejected("declare const document: { write(s: string): void };\ndocument.write('x');");
});

test('rejects eval and new Function', async () => {
  await assertRejected("eval('1');");
  await assertRejected("export const f = new Function('return 1');");
  await assertRejected("setTimeout('alert(1)', 1);");
});

test('accepts the sanctioned patterns', async () => {
  await assertAccepted("import { spawn, execFile } from 'node:child_process';\nspawn('adb', ['-s', 'x', 'shell', 'getprop'], { shell: false });\nexecFile('adb', ['devices']);");
  await assertAccepted("export const m = /a(b)/.exec('ab');");
  await assertAccepted("declare const re: RegExp;\nexport const m = re.exec('ab');");
  await assertAccepted("declare const el: { textContent: string };\nel.textContent = '<b>x</b>';");
  await assertAccepted('export const el = <div title="x">{"<b>text</b>"}</div>;', 'tsx');
});
