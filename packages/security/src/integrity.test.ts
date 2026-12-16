import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConsentRequired, InstallPolicy, IntegrityError, hasInstallConsent, sha256File, verifySha256 } from './integrity.js';

function fixture(): { dir: string; file: string; sum: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-int-'));
  const file = path.join(dir, 'helper.apk');
  writeFileSync(file, 'helper bytes');
  return { dir, file, sum: createHash('sha256').update('helper bytes').digest('hex') };
}

test('verifySha256 accepts the pinned digest and rejects others', async () => {
  const { dir, file, sum } = fixture();
  try {
    assert.equal(await sha256File(file), sum);
    assert.equal(await verifySha256(file, sum.toUpperCase()), sum);
    await assert.rejects(verifySha256(file, '0'.repeat(64)), IntegrityError);
    await assert.rejects(verifySha256(file, 'abc'), IntegrityError);
    await assert.rejects(verifySha256(path.join(dir, 'missing'), sum), /ENOENT/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('install consent is explicit', () => {
  assert.equal(hasInstallConsent({}), false);
  assert.equal(hasInstallConsent({ config: { allowHelperInstall: 'yes' as unknown as boolean } }), false);
  assert.equal(hasInstallConsent({ config: { allowHelperInstall: true } }), true);
  assert.equal(hasInstallConsent({ cliFlag: true }), true);
});

test('installVerified needs consent, a matching checksum, and our own package', async () => {
  const { dir, file, sum } = fixture();
  try {
    const installed: string[] = [];
    const install = async (f: string): Promise<void> => { installed.push(f); };
    const artifact = { packageId: 'dev.apollo.driver', file, sha256: sum };

    const noConsent = new InstallPolicy({ ownPackages: ['dev.apollo.driver'] });
    await assert.rejects(noConsent.installVerified(artifact, install), ConsentRequired);

    const p = new InstallPolicy({ ownPackages: ['dev.apollo.driver'], cliFlag: true });
    await assert.rejects(p.installVerified({ ...artifact, sha256: 'f'.repeat(64) }, install), IntegrityError);
    await assert.rejects(p.installVerified({ ...artifact, packageId: 'com.other' }, install), ConsentRequired);
    assert.deepEqual(installed, []);
    await p.installVerified(artifact, install);
    assert.deepEqual(installed, [file]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('never uninstalls other tools (artemis removed Maestro)', () => {
  const p = new InstallPolicy({ ownPackages: ['dev.apollo.driver'], config: { allowHelperInstall: true } });
  assert.doesNotThrow(() => p.assertMayUninstall('dev.apollo.driver'));
  assert.throws(() => p.assertMayUninstall('dev.mobile.maestro'), ConsentRequired);
  assert.throws(() => p.assertMayUninstall('dev.mobile.maestro.test'), ConsentRequired);
});
