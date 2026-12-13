import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PathEscapeError, assertEnvName, assertRunId, assertSafeRelativePath, openInside, runDir, safeJoin } from './paths.js';

test('run id ../../etc is rejected (spec: Traversal)', () => {
  assert.throws(() => assertRunId('../../etc'), PathEscapeError);
});

test('run ids: accept safe segments, reject everything else', () => {
  for (const ok of ['run-1', '2026-12-13T10.00.00Z_abc', 'A', 'a'.repeat(128)]) assert.equal(assertRunId(ok), ok);
  for (const bad of ['', '.', '..', '.hidden', '-x', 'a/b', 'a\\b', 'a..b', 'a b', 'a\0b', 'a'.repeat(129), '%2e%2e']) {
    assert.throws(() => assertRunId(bad), PathEscapeError, bad);
  }
  assert.throws(() => assertRunId(undefined as unknown as string), PathEscapeError);
  assert.throws(() => assertEnvName('../prod'), PathEscapeError);
  assert.equal(assertEnvName('staging'), 'staging');
});

test('relative paths: no absolute, drive letters or ..', () => {
  assert.equal(assertSafeRelativePath('tests/./login.yaml'), 'tests/login.yaml');
  assert.equal(assertSafeRelativePath('a\\b.yaml'), 'a/b.yaml');
  for (const bad of ['/etc/passwd', 'C:\\x', 'c:/x', '../x', 'a/../../x', 'a\\..\\x', '', 'a\0']) {
    assert.throws(() => assertSafeRelativePath(bad), PathEscapeError, bad);
  }
});

test('safeJoin keeps paths inside the root', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'appolo-paths-'));
  try {
    const real = realpathSync(root);
    assert.equal(safeJoin(root, 'run-1', 'shot.png'), path.join(real, 'run-1', 'shot.png'));
    assert.equal(safeJoin(root), real);
    assert.equal(safeJoin(root, 'a/../b'), path.join(real, 'b'));
    assert.throws(() => safeJoin(root, '..', 'etc'), PathEscapeError);
    assert.throws(() => safeJoin(root, 'a/../../x'), PathEscapeError);
    assert.throws(() => safeJoin(root, '/etc/passwd'), PathEscapeError);
    assert.throws(() => safeJoin(root, 'x\0y'), PathEscapeError);
    assert.throws(() => runDir(root, '../../etc'), PathEscapeError);
    assert.equal(runDir(root, 'run-1', 'log.txt'), path.join(real, 'run-1', 'log.txt'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('safeJoin resolves symlinks that point outside the root', { skip: process.platform === 'win32' }, () => {
  const base = mkdtempSync(path.join(tmpdir(), 'appolo-paths-'));
  try {
    const root = path.join(base, 'root');
    const outside = path.join(base, 'outside');
    mkdirSync(root); mkdirSync(outside);
    symlinkSync(outside, path.join(root, 'evil'));
    mkdirSync(path.join(root, 'ok'));
    symlinkSync(path.join(root, 'ok'), path.join(root, 'alias'));
    assert.throws(() => safeJoin(root, 'evil', 'x.txt'), /symlink/);
    assert.throws(() => safeJoin(root, 'evil'), PathEscapeError);
    assert.equal(safeJoin(root, 'alias', 'new', 'file'), path.join(realpathSync(root), 'ok', 'new', 'file'));
    // A root that is itself a symlink is fine.
    const linkRoot = path.join(base, 'link-root');
    symlinkSync(root, linkRoot);
    assert.equal(safeJoin(linkRoot, 'ok'), path.join(realpathSync(root), 'ok'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('run ids: Windows device names and a trailing dot are rejected', () => {
  for (const bad of ['CON', 'con', 'NUL', 'NUL.txt', 'nul.tar.gz', 'PRN', 'AUX', 'COM1', 'lpt9.log', 'CONIN$', 'run.', 'a.b.']) {
    assert.throws(() => assertRunId(bad), PathEscapeError, bad);
  }
  for (const ok of ['CONFIG', 'console', 'nullable', 'com10', 'aux-run', 'run.1']) assert.equal(assertRunId(ok), ok);
});

test('safeJoin accepts a child whose name starts with ".."', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'appolo-paths-'));
  try {
    const real = realpathSync(root);
    assert.equal(safeJoin(root, '..foo'), path.join(real, '..foo'));
    assert.equal(safeJoin(root, 'a', '...', 'b'), path.join(real, 'a', '...', 'b'));
    assert.throws(() => safeJoin(root, '..'), PathEscapeError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('safeJoin follows dangling symlinks that point outside the root', { skip: process.platform === 'win32' }, () => {
  const base = mkdtempSync(path.join(tmpdir(), 'appolo-paths-'));
  try {
    const root = path.join(base, 'root');
    const outside = path.join(base, 'outside');
    mkdirSync(root); mkdirSync(outside);
    // root/link -> outside/pwned (does not exist yet): writing it would create outside/pwned.
    symlinkSync(path.join(outside, 'pwned'), path.join(root, 'link'));
    assert.throws(() => safeJoin(root, 'link'), PathEscapeError);
    // root/dlink -> outside/nodir (missing directory) then a file below it.
    symlinkSync(path.join(outside, 'nodir'), path.join(root, 'dlink'));
    assert.throws(() => safeJoin(root, 'dlink', 'f.txt'), PathEscapeError);
    // Relative dangling link climbing out, and a chain of dangling links.
    symlinkSync('../outside/rel', path.join(root, 'rlink'));
    assert.throws(() => safeJoin(root, 'rlink'), PathEscapeError);
    symlinkSync(path.join(root, 'link'), path.join(root, 'chain'));
    assert.throws(() => safeJoin(root, 'chain', 'x'), PathEscapeError);
    // A dangling link that stays inside resolves to its target.
    symlinkSync('inner-target', path.join(root, 'ilink'));
    assert.equal(safeJoin(root, 'ilink'), path.join(realpathSync(root), 'inner-target'));
    // A symlink loop is rejected, not followed forever.
    symlinkSync(path.join(root, 'loop2'), path.join(root, 'loop1'));
    symlinkSync(path.join(root, 'loop1'), path.join(root, 'loop2'));
    assert.throws(() => safeJoin(root, 'loop1', 'x'), PathEscapeError);
    assert.equal(existsSync(path.join(outside, 'pwned')), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('openInside refuses a symlink at the last component (O_NOFOLLOW)', { skip: process.platform === 'win32' }, async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'appolo-paths-'));
  try {
    const fh = await openInside(root, ['ok.txt']);
    await fh.writeFile('x');
    await fh.close();
    writeFileSync(path.join(root, 'target.txt'), 'y');
    symlinkSync(path.join(root, 'target.txt'), path.join(root, 'alias.txt'));
    await assert.rejects(openInside(root, ['alias.txt']), (e: NodeJS.ErrnoException) => e.code === 'ELOOP');
    assert.ok(lstatSync(path.join(root, 'alias.txt')).isSymbolicLink());
    await assert.rejects(openInside(root, ['..', 'x']), PathEscapeError);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
