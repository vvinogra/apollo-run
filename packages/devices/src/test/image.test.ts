import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertImageFile, MAX_INJECTED_IMAGE_BYTES } from '../core/image.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0]);

test('images: real PNG/JPEG bytes, absolute paths, symlinks resolved, size capped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'appolo-image-'));
  try {
    const png = join(dir, 'a.png');
    writeFileSync(png, PNG);
    const jpg = join(dir, 'b.jpg');
    writeFileSync(jpg, JPEG);
    assert.deepEqual(assertImageFile('x', png), { path: realpathSync(png), type: 'png' });
    assert.deepEqual(assertImageFile('x', jpg), { path: realpathSync(jpg), type: 'jpeg' });
    const link = join(dir, 'link.png');
    symlinkSync(png, link);
    assert.equal(assertImageFile('x', link).path, realpathSync(png), 'the real path is what gets pushed');
    const secret = join(dir, 'secret.txt');
    writeFileSync(secret, 'token=abc');
    const disguised = join(dir, 'disguised.png');
    symlinkSync(secret, disguised);
    assert.throws(() => assertImageFile('x', disguised), /not a PNG or JPEG/);
    const big = join(dir, 'big.png');
    writeFileSync(big, PNG);
    truncateSync(big, MAX_INJECTED_IMAGE_BYTES + 1);
    assert.throws(() => assertImageFile('x', big), /larger than 10 MB/);
    assert.throws(() => assertImageFile('x', 'a.png'), /must be absolute/);
    assert.throws(() => assertImageFile('x', join(dir, 'none.png')), /not found/);
    assert.throws(() => assertImageFile('x', dir), /not a regular file/);
    const empty = join(dir, 'empty.png');
    writeFileSync(empty, '');
    assert.throws(() => assertImageFile('x', empty), /not a PNG or JPEG/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ImageStage: a checked private copy under a content-hash name, removed on dispose', async () => {
  const { ImageStage } = await import('../core/image.js');
  const { existsSync, mkdtempSync: mk, readFileSync, writeFileSync: wr, symlinkSync, statSync, rmSync: rm } = await import('node:fs');
  const { tmpdir: td } = await import('node:os');
  const { join: j } = await import('node:path');
  const dir = mk(j(td(), 'appolo-stage-'));
  try {
    const png = j(dir, 'a b.png');
    wr(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]));
    const link = j(dir, 'link.png');
    symlinkSync(png, link);
    const stage = new ImageStage();
    const a = stage.stage('x', png);
    const b = stage.stage('x', link);
    assert.match(a.name, /^appolo-[0-9a-f]{16}\.png$/);
    assert.equal(a.path, b.path, 'same bytes, same copy');
    assert.ok(!a.path.includes(' '));
    assert.deepEqual(readFileSync(a.path), readFileSync(png));
    assert.equal(statSync(a.path).mode & 0o077, 0, 'private to this user');
    assert.throws(() => stage.stage('x', dir), /not a regular file/);
    stage.dispose();
    assert.ok(!existsSync(a.path));
  } finally {
    rm(dir, { recursive: true, force: true });
  }
});

test('a FIFO named like an image is refused without blocking', async () => {
  const { execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'appolo-fifo-'));
  try {
    const fifo = join(dir, 'x.png');
    execFileSync('mkfifo', [fifo]);
    assert.throws(() => assertImageFile('x', fifo), /not a regular file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
