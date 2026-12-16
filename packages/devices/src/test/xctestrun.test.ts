import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serializeXmlPlist, parseXmlPlist, type PlistValue } from '../core/plist.js';
import { rewriteXctestrun, testTargets, writeSessionXctestrun, XctestrunError } from '../ios/xctestrun.js';
import { testTempDir } from './helpers.js';

const XCTESTRUN_V2 = {
  __xctestrun_metadata__: { FormatVersion: 2 },
  TestConfigurations: [{
    Name: 'Test Scheme Action',
    TestTargets: [{
      BlueprintName: 'apollo-ios-test',
      TestHostPath: '__TESTROOT__/Debug-iphoneos/apollo-ios-test-Runner.app',
      TestBundlePath: '__TESTHOST__/PlugIns/apollo-ios-test.xctest',
      UITargetAppPath: '__TESTROOT__/Debug-iphoneos/apollo-ios.app',
      DependentProductPaths: ['__TESTROOT__/Debug-iphoneos/apollo-ios.app', 'Debug-iphoneos/relative.app'],
      EnvironmentVariables: { OS_ACTIVITY_DT_MODE: 'YES' },
      TestingEnvironmentVariables: { DYLD_FRAMEWORK_PATH: '__TESTROOT__/Debug-iphoneos' },
    }],
  }],
};

function deviceArtifacts(): { xctestrun: string; products: string } {
  const products = testTempDir('apollo-devprod-');
  const file = join(products, 'apollo-ios_iphoneos18.2-arm64.xctestrun');
  writeFileSync(file, serializeXmlPlist(XCTESTRUN_V2 as PlistValue));
  return { xctestrun: file, products };
}

test('xctestrun rewrite: absolute paths, __TESTHOST__ kept, FormatVersion 1 and 2', () => {
  const products = '/abs/Build/Products';
  const v2 = structuredClone(XCTESTRUN_V2) as unknown as Record<string, PlistValue>;
  assert.equal(rewriteXctestrun(v2, products, { port: '1' }), 1);
  const t = testTargets(v2)[0]!;
  assert.equal(t['TestHostPath'], `${products}/Debug-iphoneos/apollo-ios-test-Runner.app`);
  assert.equal(t['TestBundlePath'], '__TESTHOST__/PlugIns/apollo-ios-test.xctest');
  assert.deepEqual(t['DependentProductPaths'], [`${products}/Debug-iphoneos/apollo-ios.app`, `${products}/Debug-iphoneos/relative.app`]);
  assert.equal((t['TestingEnvironmentVariables'] as Record<string, string>)['DYLD_FRAMEWORK_PATH'], `${products}/Debug-iphoneos`);
  assert.ok(!serializeXmlPlist(v2).includes('__TESTROOT__'));

  const v1: Record<string, PlistValue> = {
    'apollo-ios-test': { TestHostPath: '__TESTROOT__/Debug-iphoneos/R.app', TestBundlePath: '__TESTHOST__/PlugIns/T.xctest' },
    __xctestrun_metadata__: { FormatVersion: 1 },
  };
  assert.equal(rewriteXctestrun(v1, products, { apolloToken: 'secret' }), 1);
  const t1 = v1['apollo-ios-test'] as Record<string, PlistValue>;
  assert.equal(t1['TestHostPath'], `${products}/Debug-iphoneos/R.app`);
  assert.deepEqual(t1['EnvironmentVariables'], { apolloToken: 'secret' });

  assert.throws(() => rewriteXctestrun({ __xctestrun_metadata__: { FormatVersion: 3 } }, products, {}), XctestrunError);
  assert.throws(() => rewriteXctestrun({ __xctestrun_metadata__: { FormatVersion: 2 } }, products, {}), /no TestConfigurations/);
  assert.throws(() => rewriteXctestrun({ __xctestrun_metadata__: { FormatVersion: 1 } }, products, {}), /no test targets/);
});

test('session xctestrun: written 0600, never over an existing file, readable round trip', () => {
  const art = deviceArtifacts();
  const dest = join(testTempDir('apollo-sess-'), 's.xctestrun');
  writeSessionXctestrun(art.xctestrun, dest, { port: '9', apolloToken: 't<&>' });
  assert.equal(statSync(dest).mode & 0o777, 0o600);
  const t = testTargets(parseXmlPlist(readFileSync(dest, 'utf8')) as Record<string, PlistValue>)[0]!;
  assert.equal((t['EnvironmentVariables'] as Record<string, string>)['apolloToken'], 't<&>');
  assert.throws(() => writeSessionXctestrun(art.xctestrun, dest, {}), /EEXIST/);
  assert.throws(() => writeSessionXctestrun(join(art.products, 'nope.xctestrun'), `${dest}2`, {}), XctestrunError);
  assert.ok(!existsSync(`${dest}2`));
});

test('XML plist writer: escapes, types and refusals', () => {
  const v = { s: 'a<b>&c', n: 3, r: 1.5, t: true, f: false, d: new Date('2026-01-02T03:04:05Z'), b: Buffer.from([1, 2]), a: ['x', { k: 'v' }], e: {} };
  assert.deepEqual(parseXmlPlist(serializeXmlPlist(v)), v);
  assert.throws(() => serializeXmlPlist({ bad: 'a\u0001b' }), /XML cannot hold/);
  assert.throws(() => serializeXmlPlist({ n: Number.NaN }), /non-finite/);
  assert.throws(() => serializeXmlPlist(null), /null/);
});

test('xctestrun: other placeholders kept, relative products dir, many targets, env precedence, whole-document __TESTROOT__', () => {
  const doc: Record<string, PlistValue> = {
    __xctestrun_metadata__: { FormatVersion: 2, Note: '__TESTROOT__/meta' },
    TestConfigurations: [
      { Name: 'A', TestTargets: [
        { TestHostPath: '__PLATFORMS__/iPhoneOS.platform/Developer/Library/Xcode/Agents/xctest', TestBundlePath: '__TESTROOT__/Debug-iphoneos/Unit.xctest',
          EnvironmentVariables: { port: 'old', KEEP: '1' }, UITargetAppEnvironmentVariables: { DYLD_FRAMEWORK_PATH: '__TESTROOT__/Debug-iphoneos', LIST: ['__TESTROOT__/x'] } },
        { TestHostPath: '__TESTROOT__/Debug-iphoneos/R.app' },
      ] },
      { Name: 'B', TestTargets: [{ TestHostPath: 'Debug-iphoneos/R2.app' }] },
    ],
  };
  assert.equal(rewriteXctestrun(doc, 'rel/Products', { port: 'new' }), 3);
  const abs = join(process.cwd(), 'rel/Products');
  const [a, b, c] = testTargets(doc);
  assert.equal(a!['TestHostPath'], '__PLATFORMS__/iPhoneOS.platform/Developer/Library/Xcode/Agents/xctest');
  assert.equal(a!['TestBundlePath'], `${abs}/Debug-iphoneos/Unit.xctest`);
  assert.deepEqual(a!['EnvironmentVariables'], { port: 'new', KEEP: '1' }, 'session values win, others kept');
  assert.deepEqual(a!['UITargetAppEnvironmentVariables'], { DYLD_FRAMEWORK_PATH: `${abs}/Debug-iphoneos`, LIST: [`${abs}/x`] });
  assert.equal(b!['TestHostPath'], `${abs}/Debug-iphoneos/R.app`);
  assert.equal(c!['TestHostPath'], `${abs}/Debug-iphoneos/R2.app`);
  assert.ok(!serializeXmlPlist(doc).includes('__TESTROOT__'));
  // No FormatVersion means version 1.
  const v1: Record<string, PlistValue> = { T: { TestHostPath: '__TESTROOT__/R.app' } };
  assert.equal(rewriteXctestrun(v1, '/p', {}), 1);
  assert.equal((v1['T'] as Record<string, PlistValue>)['TestHostPath'], '/p/R.app');
});

test('xctestrun: unreadable source is an XctestrunError', () => {
  const dir = testTempDir('apollo-sess-');
  assert.throws(() => writeSessionXctestrun(dir, join(dir, 'out.xctestrun'), {}), XctestrunError, 'a directory (EISDIR)');
});

test('XML plist writer: carriage returns survive, invalid characters and huge integers handled', () => {
  assert.deepEqual(parseXmlPlist(serializeXmlPlist({ s: 'a\r\nb' })), { s: 'a\r\nb' });
  assert.throws(() => serializeXmlPlist({ s: '￿' }), /XML cannot hold/);
  assert.throws(() => serializeXmlPlist({ s: '\ud800x' }), /XML cannot hold/);
  assert.match(serializeXmlPlist({ n: 1e21 }), /<real>1e\+21<\/real>/);
});
