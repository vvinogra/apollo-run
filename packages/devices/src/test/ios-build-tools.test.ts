// The device build script's argument checks, the repo check for signing
// material, and how the host finds the runner's bundle id.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { serializeXmlPlist } from '../core/plist.js';
import { runnerBundleIdFromXctestrun } from '../ios/IosDeviceDriver.js';
import { testTempDir } from './helpers.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const buildScript = join(root, 'scripts', 'build-drivers-ios.sh');
const signingCheck = join(root, 'scripts', 'check-signing-material.mjs');

function build(args: string[], env: Record<string, string> = {}): { code: number | null; err: string } {
  // A PATH without the build tools: these checks must fail before any tool is looked up.
  const r = spawnSync('bash', [buildScript, ...args], { env: { PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8' });
  return { code: r.status, err: r.stderr };
}

test('device build refuses to start without a valid team id, before needing any tool', () => {
  const missing = build(['--device']);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /APPOLO_IOS_TEAM_ID is not set/);
  assert.match(missing.err, /docs\/ios-real-devices\.md/);
  const bad = build(['--device'], { APPOLO_IOS_TEAM_ID: 'abc; rm -rf /' });
  assert.equal(bad.code, 2);
  assert.match(bad.err, /10-character team id/);
});

test('build script option checks', () => {
  assert.match(build(['--unsigned']).err, /--unsigned only applies to --device/);
  assert.match(build(['--bogus']).err, /unknown option: --bogus/);
  const prefix = build(['--device', '--unsigned'], { APPOLO_IOS_BUNDLE_ID_PREFIX: 'bad prefix' });
  assert.equal(prefix.code, 2);
  assert.match(prefix.err, /APPOLO_IOS_BUNDLE_ID_PREFIX must look like/);
  // Valid options get past the checks and stop at the missing tools (no Xcode here).
  const unsigned = build(['--device', '--unsigned']);
  assert.notEqual(unsigned.code, 2);
  assert.match(unsigned.err, /missing tool/);
  const signed = build(['--device'], { APPOLO_IOS_TEAM_ID: 'ABCDE12345', APPOLO_IOS_BUNDLE_ID_PREFIX: 'com.example.qa' });
  assert.match(signed.err, /missing tool/);
});

function checkSigning(files: Record<string, string>): { code: number | null; out: string } {
  const dir = testTempDir('appolo-signing-');
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  const r = spawnSync(process.execPath, [signingCheck, dir], { encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}

test('signing-material check: clean tree passes, the real repo passes', () => {
  assert.equal(checkSigning({ 'README.md': 'hi', 'a.xcodeproj/project.pbxproj': 'CODE_SIGN_STYLE = Manual;\nDEVELOPMENT_TEAM = "$(APPOLO_TEAM)";\n' }).code, 0);
  const repo = spawnSync(process.execPath, [signingCheck, root], { encoding: 'utf8' });
  assert.equal(repo.status, 0, repo.stderr);
});

test('signing-material check: profiles, certificates, keys and team ids fail', () => {
  for (const [file, body, re] of [
    ['ios/dev.mobileprovision', 'x', /signing file/],
    ['certs/dist.p12', 'x', /signing file/],
    ['certs/apple.cer', 'x', /signing file/],
    ['keys/AuthKey_ABC.p8', 'x', /signing file/],
    ['keys/server.pem', '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n', /private key/],
    ['drivers/x.xcodeproj/project.pbxproj', 'DEVELOPMENT_TEAM = ABCDE12345;\n', /DEVELOPMENT_TEAM = ABCDE12345/],
  ] as const) {
    const r = checkSigning({ [file]: body });
    assert.equal(r.code, 1, file);
    assert.match(r.out, re, file);
  }
  // Ignored build output and dependencies.
  assert.equal(checkSigning({ 'node_modules/pkg/test.p12': 'x', 'drivers/ios/.derived-data-device/x.mobileprovision': 'x' }).code, 0);
});

test('runner bundle id comes from the .xctestrun (custom bundle prefix), else undefined', () => {
  const dir = testTempDir('appolo-xcrun-');
  const file = join(dir, 'a.xctestrun');
  writeFileSync(file, serializeXmlPlist({
    __xctestrun_metadata__: { FormatVersion: 2 },
    TestConfigurations: [{ TestTargets: [{ TestHostBundleIdentifier: 'com.example.qa.iosUITests.xctrunner' }] }],
  }));
  assert.equal(runnerBundleIdFromXctestrun(file), 'com.example.qa.iosUITests.xctrunner');
  writeFileSync(join(dir, 'b.xctestrun'), serializeXmlPlist({ T: { TestHostBundleIdentifier: '--evil' } }));
  assert.equal(runnerBundleIdFromXctestrun(join(dir, 'b.xctestrun')), undefined);
  assert.equal(runnerBundleIdFromXctestrun(join(dir, 'missing.xctestrun')), undefined);
});
