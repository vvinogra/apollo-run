// The device build script's argument checks, the repo check for signing
// material, and how the host finds the runner's bundle id.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Artifact } from '../core/integrity.js';
import { serializeXmlPlist } from '../core/plist.js';
import { runnerBundleIdFromXctestrun } from '../ios/IosDeviceDriver.js';
import { IOS_SIMULATOR_RUNNER_BUNDLE_ID } from '../ios/IosSimulatorDriver.js';
import { testTempDir } from './helpers.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const buildScript = join(root, 'scripts', 'build-drivers-ios.sh');
const signingCheck = join(root, 'scripts', 'check-signing-material.mjs');
// Built at run time so this file holds no key header the repo check would flag.
const PEM = (kind: string): string => `${'-'.repeat(5)}BEGIN ${kind}${'-'.repeat(5)}\nabc\n${'-'.repeat(5)}END ${kind}${'-'.repeat(5)}\n`;

function build(args: string[], env: Record<string, string> = {}): { code: number | null; err: string } {
  // A PATH without the build tools: these checks must fail before any tool is looked up.
  const r = spawnSync(buildScript, args, { env: { PATH: '/usr/bin:/bin', ...env }, encoding: 'utf8' });
  return { code: r.status, err: r.stderr };
}

test('device build refuses to start without a valid team id, before needing any tool', () => {
  const missing = build(['--device']);
  assert.equal(missing.code, 2);
  assert.match(missing.err, /APOLLO_IOS_TEAM_ID is not set/);
  assert.match(missing.err, /docs\/ios-real-devices\.md/);
  const bad = build(['--device'], { APOLLO_IOS_TEAM_ID: 'abc; rm -rf /' });
  assert.equal(bad.code, 2);
  assert.match(bad.err, /10-character team id/);
});

test('build script option checks', () => {
  assert.match(build(['--unsigned']).err, /--unsigned only applies to --device/);
  assert.match(build(['--bogus']).err, /unknown option: --bogus/);
  const prefix = build(['--device', '--unsigned'], { APOLLO_IOS_BUNDLE_ID_PREFIX: 'bad prefix' });
  assert.equal(prefix.code, 2);
  assert.match(prefix.err, /APOLLO_IOS_BUNDLE_ID_PREFIX must look like/);
  // Valid options get past the checks and stop at the missing tools (no Xcode here).
  const unsigned = build(['--device', '--unsigned']);
  assert.notEqual(unsigned.code, 2);
  assert.match(unsigned.err, /missing tool/);
  const signed = build(['--device'], { APOLLO_IOS_TEAM_ID: 'ABCDE12345', APOLLO_IOS_BUNDLE_ID_PREFIX: 'com.example.qa' });
  assert.match(signed.err, /missing tool/);
  // The bundle prefix only changes device builds; the simulator runner keeps app.apollo.*.
  const simPrefix = build([], { APOLLO_IOS_BUNDLE_ID_PREFIX: 'com.example.qa' });
  assert.equal(simPrefix.code, 2);
  assert.match(simPrefix.err, /only applies to --device/);
});

test('build script: a Swift code generator that does not match the pins stops the build and says what to install', () => {
  // A copy of the script and the pins, so nothing in this repo is generated or removed.
  const dir = testTempDir('apollo-codegen-');
  const pins = join('drivers', 'ios', 'apollo-ios.xcodeproj', 'project.xcworkspace', 'xcshareddata', 'swiftpm', 'Package.resolved');
  for (const [rel, from] of [[join('scripts', 'build-drivers-ios.sh'), buildScript], [pins, join(root, pins)]] as const) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    copyFileSync(from, join(dir, rel));
  }
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const tool = (name: string, body: string): void => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const generators = (swift: string, grpc: string): void => {
    tool('protoc-gen-swift', `echo "protoc-gen-swift ${swift}"`);
    tool('protoc-gen-grpc-swift-2', `echo "protoc-gen-grpc-swift-2 ${grpc}"`);
  };
  // protoc is the step right after the check: its exit code shows the check let the build through.
  tool('protoc', 'exit 7');
  tool('xcodebuild', 'exit 1');
  tool('node', `exec '${process.execPath}' "$@"`);
  const run = (env: Record<string, string> = {}, input = ''): { code: number | null; err: string } => {
    const r = spawnSync(join(dir, 'scripts', 'build-drivers-ios.sh'), [], { env: { PATH: `${bin}:/usr/bin:/bin`, ...env }, encoding: 'utf8', input });
    return { code: r.status, err: r.stderr };
  };

  generators('1.33.9', '2.1.0');
  assert.equal(run().code, 7, 'a patch release apart is the same code');
  generators('1.38.1', '2.1.2');
  const newer = run();
  assert.equal(newer.code, 1);
  assert.match(newer.err, /protoc-gen-swift is 1\.38\.1, and the driver needs 1\.33\.x/);
  assert.match(newer.err, /--branch 1\.33\.3 https:\/\/github\.com\/apple\/swift-protobuf\.git/);
  // The plugin's own dependencies come from the driver's pins: without them it writes code that does not compile.
  assert.match(newer.err, /cp ".*Package\.resolved" grpc-swift-protobuf\/Package\.resolved\n\s+swift build/);
  assert.equal(run({ APOLLO_IOS_ANY_CODEGEN: '1' }).code, 7, 'the override builds with what is installed');
  generators('1.33.3', '2.4.4');
  assert.match(run().err, /protoc-gen-grpc-swift-2 is 2\.4\.4, and the driver needs 2\.1\.x/);
  // A plugin too old to know --version reads a request from stdin: it gets none, and nothing to wait for.
  tool('protoc-gen-swift', 'cat');
  assert.match(run({}, 'from-stdin 1.33.3\n').err, /protoc-gen-swift is of an unknown version/);
  // A plugin of the pinned version built against a newer grpc-swift-2: told apart by what it writes.
  generators('1.33.3', '2.1.2');
  const writes = (line: string): void => tool('protoc',
    `for a in "$@"; do case "$a" in --swift_out=*) d="\${a#*=}/apollo"; mkdir -p "$d"; : > "$d/driver.pb.swift"; echo '${line}' > "$d/driver.grpc.swift";; esac; done`);
  writes('    type: .unary');
  assert.match(run().err, /built against a newer grpc-swift-2/);
  assert.match(run().err, /rm -rf grpc-swift-protobuf\/\.build\n\s+cp ".*Package\.resolved"/);
  writes('    method: "Tap"');
  assert.doesNotMatch(run().err, /newer grpc-swift-2/);
});

test('build script: App Store Connect API key options are all-or-nothing and validated', () => {
  const team = { APOLLO_IOS_TEAM_ID: 'ABCDE12345' };
  const dir = testTempDir('apollo-asc-');
  const key = join(dir, 'AuthKey.p8');
  writeFileSync(key, 'x');
  const good = { ...team, APOLLO_IOS_ASC_KEY_PATH: key, APOLLO_IOS_ASC_KEY_ID: 'KEY1234567', APOLLO_IOS_ASC_KEY_ISSUER_ID: '69a6de70-03db-47e3-e053-5b8c7c11a4d1' };
  assert.match(build(['--device'], good).err, /missing tool/);
  const partial = build(['--device'], { ...team, APOLLO_IOS_ASC_KEY_ID: 'KEY1234567' });
  assert.equal(partial.code, 2);
  assert.match(partial.err, /or none/);
  assert.match(build(['--device'], { ...good, APOLLO_IOS_ASC_KEY_ID: '-x' }).err, /10-character key id/);
  assert.match(build(['--device'], { ...good, APOLLO_IOS_ASC_KEY_ISSUER_ID: 'nope' }).err, /must be a UUID/);
  assert.match(build(['--device'], { ...good, APOLLO_IOS_ASC_KEY_PATH: join(dir, 'missing.p8') }).err, /is not a file/);
  const unsigned = build(['--device', '--unsigned'], { APOLLO_IOS_ASC_KEY_ID: 'KEY1234567' });
  assert.equal(unsigned.code, 2);
  assert.match(unsigned.err, /only apply to a signed --device build/);
});

function checkSigning(files: Record<string, string>, git = false): { code: number | null; out: string } {
  const dir = testTempDir('apollo-signing-');
  if (git) assert.equal(spawnSync('git', ['init', '-q', dir]).status, 0);
  // Without git the temp dir might still sit inside some work tree: force the walk.
  const env = git ? process.env : { ...process.env, APOLLO_SIGNING_CHECK_WALK: '1' };
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  const r = spawnSync(process.execPath, [signingCheck, dir], { encoding: 'utf8', env });
  return { code: r.status, out: r.stdout + r.stderr };
}

const inGitCheckout = existsSync(join(root, '.git'));

test('signing-material check: a clean tree and team references pass', () => {
  assert.equal(checkSigning({
    'README.md': 'hi',
    'a.xcodeproj/project.pbxproj': 'CODE_SIGN_STYLE = Manual;\nDEVELOPMENT_TEAM = "$(APOLLO_TEAM)";\nDevelopmentTeam = "$(APOLLO_TEAM)";\n',
    'Signing.xcconfig': 'DEVELOPMENT_TEAM = ${MY_TEAM}\n',
  }).code, 0);
});

// The committed tree only; `npm run check:signing` in CI checks the same thing.
test('signing-material check: tracked files of this repo are clean', { skip: !inGitCheckout && 'not a git checkout' }, () => {
  const files = spawnSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'utf8' }).stdout.split('\0').filter(Boolean);
  const dir = testTempDir('apollo-signing-repo-');
  for (const rel of files) {
    if (!existsSync(join(root, rel)) || !lstatSync(join(root, rel)).isFile()) continue;
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    copyFileSync(join(root, rel), join(dir, rel));
  }
  const r = spawnSync(process.execPath, [signingCheck, dir], { encoding: 'utf8', env: { ...process.env, APOLLO_SIGNING_CHECK_WALK: '1' } });
  assert.equal(r.status, 0, r.stderr);
});

test('signing-material check: profiles, certificates, keys and team ids fail', () => {
  for (const [file, body, re] of [
    ['ios/dev.mobileprovision', 'x', /signing file/],
    ['certs/dist.p12', 'x', /signing file/],
    ['certs/apple.cer', 'x', /signing file/],
    ['keys/AuthKey_ABC.p8', 'x', /signing file/],
    ['certs/apple.crt', 'x', /signing file/],
    ['login.keychain-db', 'x', /signing file/],
    ['keys/server.pem', PEM('PRIVATE KEY'), /private key/],
    ['notes/id_ed25519', PEM('OPENSSH PRIVATE KEY'), /private key/],
    ['config/secret.txt', PEM('EC PRIVATE KEY'), /private key/],
    ['config/release.asc', PEM('PGP PRIVATE KEY BLOCK'), /private key/],
    ['drivers/x.xcodeproj/project.pbxproj', 'TargetAttributes = {\n  ABC = {\n    DevelopmentTeam = ABCDE12345;\n  };\n};\n', /DevelopmentTeam = ABCDE12345/],
    ['drivers/x.xcodeproj/project.pbxproj', 'DEVELOPMENT_TEAM = ABCDE12345;\n', /DEVELOPMENT_TEAM = ABCDE12345/],
    ['drivers/x.xcodeproj/project.pbxproj', '"DEVELOPMENT_TEAM[sdk=iphoneos*]" = ABCDE12345;\n', /DEVELOPMENT_TEAM\[sdk=iphoneos\*\] = ABCDE12345/],
    ['drivers/Signing.xcconfig', 'DEVELOPMENT_TEAM = ABCDE12345\n', /DEVELOPMENT_TEAM = ABCDE12345/],
    ['ios/build/dist/dist.p12', 'x', /signing file/],
  ] as const) {
    const r = checkSigning({ [file]: body });
    assert.equal(r.code, 1, file);
    assert.match(r.out, re, file);
  }
  // Without git: only .git and node_modules are skipped.
  assert.equal(checkSigning({ 'node_modules/pkg/test.p12': 'x' }).code, 0);
  assert.equal(checkSigning({ 'drivers/ios/.derived-data-device/x.mobileprovision': 'x' }).code, 1);
});

test('signing-material check: in a git work tree, ignored files are skipped and untracked ones are checked', () => {
  const ignore = { '.gitignore': 'ios/.derived-data-device/\n' };
  assert.equal(checkSigning({ ...ignore, 'ios/.derived-data-device/embedded.mobileprovision': 'x' }, true).code, 0);
  const r = checkSigning({ ...ignore, 'ios/build/dist.p12': 'x' }, true);
  assert.equal(r.code, 1);
  assert.match(r.out, /ios\/build\/dist\.p12/);
});

test('signing-material check: fails instead of walking when git cannot list a work tree', () => {
  const dir = testTempDir('apollo-signing-badgit-');
  mkdirSync(join(dir, '.git'));
  writeFileSync(join(dir, '.git', 'HEAD'), 'not a ref\n');
  const r = spawnSync(process.execPath, [signingCheck, dir], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /cannot list files with git/);
});

test('signed device output is gitignored', { skip: !inGitCheckout && 'not a git checkout' }, () => {
  for (const dir of ['.derived-data-device', '.derived-data-device-unsigned']) {
    const r = spawnSync('git', ['-C', root, 'check-ignore', '-q', `drivers/ios/${dir}/x.mobileprovision`]);
    assert.equal(r.status, 0, dir);
  }
});

test('runner bundle id comes from the .xctestrun (custom bundle prefix), else undefined', () => {
  const dir = testTempDir('apollo-xcrun-');
  const file = join(dir, 'a.xctestrun');
  writeFileSync(file, serializeXmlPlist({
    __xctestrun_metadata__: { FormatVersion: 2 },
    TestConfigurations: [{ TestTargets: [{ TestHostBundleIdentifier: 'com.example.qa.iosUITests.xctrunner' }] }],
  }));
  assert.equal(runnerBundleIdFromXctestrun(file), 'com.example.qa.iosUITests.xctrunner');
  writeFileSync(join(dir, 'b.xctestrun'), serializeXmlPlist({ T: { TestHostBundleIdentifier: '--evil' } }));
  assert.equal(runnerBundleIdFromXctestrun(join(dir, 'b.xctestrun')), undefined);
  // Only an XCUITest runner id: another app's id must not be whitelisted or terminated as a leftover.
  writeFileSync(join(dir, 'c.xctestrun'), serializeXmlPlist({ T: { TestHostBundleIdentifier: 'com.apple.Preferences' } }));
  assert.equal(runnerBundleIdFromXctestrun(join(dir, 'c.xctestrun')), undefined);
  assert.equal(runnerBundleIdFromXctestrun(join(dir, 'missing.xctestrun')), undefined);
});

test('build script: the staged simulator runner has a launch screen, and its checksum is of that bundle', async () => {
  // A copy of the script and stand-ins for the tools, so nothing in this repo is built or removed.
  const dir = testTempDir('apollo-runner-');
  mkdirSync(join(dir, 'scripts'));
  copyFileSync(buildScript, join(dir, 'scripts', 'build-drivers-ios.sh'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const tool = (name: string, body: string): void => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  tool('protoc', 'for a in "$@"; do case "$a" in --swift_out=*) out="${a#--swift_out=}";; esac; done\nmkdir -p "$out/apollo"; : > "$out/apollo/driver.pb.swift"; : > "$out/apollo/driver.grpc.swift"');
  tool('protoc-gen-swift', 'exit 0');
  tool('protoc-gen-grpc-swift-2', 'exit 0');
  // The runner as Xcode leaves it: from its template, with no launch screen.
  tool('xcodebuild', `[ "$1" = -version ] && { echo 'Xcode 16.4'; exit 0; }
while [ $# -gt 0 ]; do [ "$1" = -derivedDataPath ] && dd="$2"; shift; done
p="$dd/Build/Products/Debug-iphonesimulator"
mkdir -p "$p/apollo-ios.app" "$p/apollo-ios-test-Runner.app/Frameworks/XCTest.framework"
printf '%s' '<plist version="1.0"><dict><key>CFBundleName</key><string>runner</string></dict></plist>' > "$p/apollo-ios-test-Runner.app/Info.plist"`);
  tool('node', `exec '${process.execPath}' "$@"`);
  // plutil is macOS only: the stand-in makes the one edit the script may ask for.
  tool('plutil', `case "$1 $2 $3" in
  '-replace UILaunchScreen -xml') sed 's#<dict>#<dict><key>UILaunchScreen</key><dict/>#' "$5" > "$5.new" && mv "$5.new" "$5" ;;
  '-replace CFBundleIdentifier -string') sed "s#<dict>#<dict><key>CFBundleIdentifier</key><string>$4</string>#" "$5" > "$5.new" && mv "$5.new" "$5" ;;
  *) exit 9 ;;
esac`);
  const r = spawnSync(join(dir, 'scripts', 'build-drivers-ios.sh'), [], { env: { PATH: `${bin}:/usr/bin:/bin`, APOLLO_IOS_ANY_CODEGEN: '1' }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const staged = join(dir, 'resources', 'ios', 'apollo-ios-test-Runner.app');
  assert.match(readFileSync(join(staged, 'Info.plist'), 'utf8'), /<key>UILaunchScreen<\/key>/);
  // The id the driver starts it by.
  assert.ok(readFileSync(join(staged, 'Info.plist'), 'utf8').includes(`<key>CFBundleIdentifier</key><string>${IOS_SIMULATOR_RUNNER_BUNDLE_ID}</string>`));
  const pinned = JSON.parse(readFileSync(join(dir, 'resources', 'ios', 'apollo-checksums.json'), 'utf8')) as Record<string, string>;
  assert.equal(pinned['apollo-ios-test-Runner.app'], await sha256Artifact(staged));
});
