import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AppMetadataError, compareVersions, iosAppProblems, readIosAppMetadata, validateIosApp, type IosAppMetadata } from '../ios/app-metadata.js';
import { parseBinaryPlist, parsePlist, parseXmlPlist, PlistError } from '../core/plist.js';
import { withZip, ZipError, ZipReader } from '../core/zip.js';
import { makeBinaryPlist, makeXmlPlist, makeZip } from './fixtures-zip-plist.js';
import { makeIos, testTempDir } from './helpers.js';
import { DriverActionError } from '../types.js';

const dir = testTempDir('apollo-appmeta-');
let n = 0;
const file = (name: string, data: Buffer | string): string => {
  const p = join(dir, `${n++}-${name}`);
  writeFileSync(p, data);
  return p;
};

const DEVICE_INFO = {
  CFBundleIdentifier: 'com.example.app',
  CFBundleShortVersionString: '2.3.1',
  CFBundleVersion: '481',
  CFBundleDisplayName: 'Example',
  MinimumOSVersion: '17.0',
  CFBundleSupportedPlatforms: ['iPhoneOS'],
  DTPlatformName: 'iphoneos',
};
const SIM_INFO = { ...DEVICE_INFO, CFBundleSupportedPlatforms: ['iPhoneSimulator'], DTPlatformName: 'iphonesimulator' };

const ipa = (info: Record<string, unknown> | Buffer, opts: { deflate?: boolean; zip64?: boolean; extra?: { name: string; data: string }[] } = {}): string =>
  file('App.ipa', makeZip([
    { name: 'Payload/', data: '' },
    { name: 'Payload/Example.app/Example', data: 'binary' },
    { name: 'Payload/Example.app/Info.plist', data: Buffer.isBuffer(info) ? info : makeBinaryPlist(info as never), deflate: opts.deflate ?? true },
    ...(opts.extra ?? []),
  ], { zip64: opts.zip64, comment: 'signed by test' }));

const appBundle = (info: Record<string, string | string[]> | null, xml = true): string => {
  const p = join(dir, `${n++}-Example.app`);
  mkdirSync(p);
  if (info) writeFileSync(join(p, 'Info.plist'), xml ? makeXmlPlist(info) : makeBinaryPlist(info));
  return p;
};

const phone = { platform: 'ios' as const, kind: 'physical' as const, osVersion: '18.2' };
const sim = { platform: 'ios' as const, kind: 'simulator' as const, osVersion: '18.2' };

test('reads an .ipa: binary Info.plist, deflated, and a stored one', () => {
  for (const deflate of [true, false]) {
    const meta = readIosAppMetadata(ipa(DEVICE_INFO, { deflate }));
    assert.deepEqual(meta, {
      format: 'ipa', bundleId: 'com.example.app', version: '2.3.1', build: '481', displayName: 'Example',
      minimumOsVersion: '17.0', supportedPlatforms: ['iPhoneOS'], platformName: 'iphoneos', target: 'device',
    });
  }
});

test('reads ZIP64 archives', () => {
  assert.equal(readIosAppMetadata(ipa(DEVICE_INFO, { zip64: true })).bundleId, 'com.example.app');
});

test('reads an .app bundle with an XML or binary Info.plist', () => {
  const xml = readIosAppMetadata(appBundle(SIM_INFO));
  assert.equal(xml.format, 'app');
  assert.equal(xml.target, 'simulator');
  assert.deepEqual(xml.supportedPlatforms, ['iPhoneSimulator']);
  assert.equal(readIosAppMetadata(appBundle(DEVICE_INFO, false)).target, 'device');
});

test('nested Info.plist files (frameworks, extensions) are not mistaken for the app', () => {
  const p = ipa(DEVICE_INFO, { extra: [
    { name: 'Payload/Example.app/Frameworks/Lib.framework/Info.plist', data: 'x' },
    { name: 'Payload/Example.app/PlugIns/Share.appex/Info.plist', data: 'x' },
  ] });
  assert.equal(readIosAppMetadata(p).bundleId, 'com.example.app');
});

test('invalid files are refused with a clear reason', () => {
  const bad = (p: string, re: RegExp): void => assert.throws(() => readIosAppMetadata(p), (e: Error) => e instanceof AppMetadataError && re.test(e.message), p);
  bad(join(dir, 'missing.ipa'), /file not found/);
  bad(file('empty.ipa', ''), /not a valid iOS app: not a zip archive/);
  bad(file('text.ipa', 'hello, this is not a zip file at all'), /not a zip archive/);
  const good = makeZip([{ name: 'Payload/Example.app/Info.plist', data: makeBinaryPlist(DEVICE_INFO), deflate: true }]);
  bad(file('trunc.ipa', good.subarray(0, good.length - 30)), /not a valid iOS app/);
  bad(file('head-trunc.ipa', good.subarray(20)), /not a valid iOS app/);
  bad(file('noinfo.ipa', makeZip([{ name: 'Payload/Example.app/Example', data: 'x' }])), /no Payload\/<name>\.app\/Info\.plist/);
  bad(file('two.ipa', makeZip([
    { name: 'Payload/A.app/Info.plist', data: makeBinaryPlist(DEVICE_INFO) },
    { name: 'Payload/B.app/Info.plist', data: makeBinaryPlist(DEVICE_INFO) },
  ])), /2 apps in Payload/);
  bad(ipa(Buffer.from('garbage plist')), /Info\.plist is not a valid property list/);
  bad(ipa({ CFBundleName: 'x' }), /no CFBundleIdentifier/);
  bad(ipa(makeBinaryPlist(['not', 'a', 'dict'])), /not a dictionary/);
  bad(appBundle(null), /Info\.plist is missing/);
  const notApp = join(dir, `${n++}-folder`);
  mkdirSync(notApp);
  bad(notApp, /must be an \.app bundle/);
});

test('a corrupt deflate stream or wrong size is refused', () => {
  const z = makeZip([{ name: 'Payload/E.app/Info.plist', data: makeBinaryPlist(DEVICE_INFO), deflate: true }]);
  // Flip bytes inside the compressed body (after the 30-byte header and the name).
  const body = 30 + 'Payload/E.app/Info.plist'.length;
  for (let i = body; i < body + 8; i++) z[i] = 0xff;
  assert.throws(() => readIosAppMetadata(file('corrupt.ipa', z)), AppMetadataError);
});

test('zip reader refuses oversized entries before reading them', () => {
  const p = file('big.zip', makeZip([{ name: 'a', data: 'x'.repeat(1000) }]));
  withZip(p, (zip) => {
    assert.throws(() => zip.extract(zip.entries()[0]!, 10), (e: Error) => e instanceof ZipError && /larger than 10 bytes/.test(e.message));
    assert.equal(zip.extract(zip.entries()[0]!).length, 1000);
  });
  const z = ZipReader.open(p);
  z.close();
});

test('device builds go to devices, simulator builds to simulators', () => {
  const dev = readIosAppMetadata(ipa(DEVICE_INFO));
  const simApp = readIosAppMetadata(appBundle(SIM_INFO));
  assert.deepEqual(iosAppProblems(dev, phone), []);
  assert.deepEqual(iosAppProblems(simApp, sim), []);
  assert.match(iosAppProblems(simApp, phone).join(), /simulator build.*real devices need/);
  assert.match(iosAppProblems(dev, sim).join(), /device build.*simulators need/);
  // An .ipa is a device archive even if its plist does not say so.
  const unknownIpa: IosAppMetadata = { ...dev, supportedPlatforms: [], platformName: undefined, target: 'unknown' };
  assert.match(iosAppProblems(unknownIpa, sim).join(), /an \.ipa is a device archive/);
  assert.match(iosAppProblems(dev, { platform: 'android', kind: 'physical', osVersion: '14' }).join(), /android device, not iOS/);
});

test('minimum OS above the device OS is refused and names both versions', () => {
  const meta = readIosAppMetadata(ipa({ ...DEVICE_INFO, MinimumOSVersion: '26.0' }));
  assert.throws(() => validateIosApp(ipa({ ...DEVICE_INFO, MinimumOSVersion: '26.0' }), { ...phone, osVersion: '18.5' }),
    (e: Error) => e instanceof AppMetadataError && /needs iOS 26\.0 or newer, but the device runs iOS 18\.5/.test(e.message));
  assert.deepEqual(iosAppProblems(meta, { ...phone, osVersion: '26.0' }), []);
  assert.deepEqual(iosAppProblems(meta, { ...phone, osVersion: '26.0.1' }), []);
  assert.deepEqual(iosAppProblems(meta, { ...phone, osVersion: '' }), [], 'unknown device OS is not guessed');
});

test('bundle id mismatch is refused; all problems are listed together', () => {
  const p = ipa({ ...DEVICE_INFO, CFBundleIdentifier: 'com.example.other', MinimumOSVersion: '99' });
  assert.throws(() => validateIosApp(p, phone, { expectedBundleId: 'com.example.app' }), (e: Error) => {
    assert.ok(e instanceof AppMetadataError);
    assert.equal(e.problems.length, 2);
    assert.match(e.message, /App\.ipa cannot be installed: .*99.*; its bundle id is com\.example\.other, expected com\.example\.app/);
    return true;
  });
  assert.equal(validateIosApp(ipa(DEVICE_INFO), phone, { expectedBundleId: 'com.example.app' }).bundleId, 'com.example.app');
});

test('a bundle id that is not a valid app id is refused, on simulators and devices alike', () => {
  for (const id of ['bad id;rm -rf', 'nodots', '-lead.dash', 'com..empty']) {
    for (const [info, device] of [[DEVICE_INFO, phone], [SIM_INFO, sim]] as const) {
      assert.throws(() => validateIosApp(ipa({ ...info, CFBundleIdentifier: id }), device), (e: Error) => {
        assert.ok(e instanceof AppMetadataError);
        assert.ok(e.problems.includes(`its bundle id ${JSON.stringify(id)} is not a valid app id (like com.example.app)`), e.message);
        return true;
      }, id);
    }
  }
  assert.deepEqual(iosAppProblems({ ...readIosAppMetadata(ipa(DEVICE_INFO)), bundleId: 'com.example.my-app' }, phone), []);
});

test('version comparison is numeric', () => {
  assert.equal(compareVersions('17.10', '17.9'), 1);
  assert.equal(compareVersions('17', '17.0.0'), 0);
  assert.equal(compareVersions('16.4.1', '17'), -1);
});

test('binary plist: all value types, long and unicode strings', () => {
  const date = new Date('2026-01-02T03:04:05Z');
  const long = 'x'.repeat(40);
  const v = parseBinaryPlist(makeBinaryPlist({ s: 'hi', u: 'Grüße ✓', long, n: -42, big: 2 ** 40, r: 1.5, t: true, f: false, d: date, b: Buffer.from([1, 2, 3]), a: ['x', 1], nested: { k: 'v' } }));
  assert.deepEqual(v, { s: 'hi', u: 'Grüße ✓', long, n: -42, big: 2 ** 40, r: 1.5, t: true, f: false, d: date, b: Buffer.from([1, 2, 3]), a: ['x', 1], nested: { k: 'v' } });
});

test('binary plist: malformed input is refused, never crashes', () => {
  const good = makeBinaryPlist({ a: ['b', 'c'] });
  assert.throws(() => parseBinaryPlist(Buffer.from('bplist00')), PlistError);
  assert.throws(() => parseBinaryPlist(good.subarray(0, good.length - 5)), PlistError);
  // Point the top object at an index past the object count.
  const badTop = Buffer.from(good);
  badTop.writeBigUInt64BE(999n, badTop.length - 16);
  assert.throws(() => parseBinaryPlist(badTop), PlistError);
  // A dict whose value refers back to itself.
  const cyc = makeBinaryPlist({ a: 'b' });
  const cycled = Buffer.from(cyc);
  // Objects: 0 = dict, 1 = key "a", 2 = value "b". The dict body is [marker, keyref, valref].
  cycled[8 + 2] = 0;
  assert.throws(() => parseBinaryPlist(cycled), /cycle/);
  // Random garbage after the header.
  for (let seed = 1; seed < 50; seed++) {
    const g = Buffer.from(good);
    for (let i = 8; i < g.length; i += 1 + (seed % 5)) g[i] = (g[i]! * 31 + seed) & 0xff;
    try { parseBinaryPlist(g); } catch (e) { assert.ok(e instanceof PlistError || e instanceof RangeError, String(e)); }
  }
});

test('a __proto__ key is plain data in both formats', () => {
  const xml = parseXmlPlist('<plist><dict><key>__proto__</key><dict><key>polluted</key><true/></dict></dict></plist>') as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(xml), Object.prototype);
  assert.deepEqual(Object.keys(xml), ['__proto__']);
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  const bin = parseBinaryPlist(makeBinaryPlist(JSON.parse('{"__proto__":{"polluted":true}}') as never)) as Record<string, unknown>;
  assert.deepEqual(Object.keys(bin), ['__proto__']);
  assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
});

test('XML plist: entities, comments, self-closing elements, nesting', () => {
  const xml = `<?xml version="1.0"?><!DOCTYPE plist><plist version="1.0"><!-- c --><dict>
    <key>A &amp; B</key><string>x &lt;y&gt; &#233; &#x2713;</string>
    <key>empty</key><string/>
    <key>list</key><array><integer>-3</integer><real>2.5</real><true/><false></false><dict/><array/></array>
    <key>when</key><date>2026-01-02T03:04:05Z</date>
    <key>blob</key><data>AQID
    </data>
  </dict></plist>`;
  assert.deepEqual(parsePlist(Buffer.from(xml)), {
    'A & B': 'x <y> é ✓', empty: '', list: [-3, 2.5, true, false, {}, []], when: new Date('2026-01-02T03:04:05Z'), blob: Buffer.from([1, 2, 3]),
  });
  assert.throws(() => parseXmlPlist('<plist><dict><key>a</key></dict></plist>'), PlistError);
  assert.throws(() => parseXmlPlist('<plist><dict><string>a</string></dict></plist>'), /expected <key>/);
  assert.throws(() => parseXmlPlist('<plist><string>a</plist>'), PlistError);
  assert.throws(() => parseXmlPlist('<plist><integer>abc</integer></plist>'), /bad integer/);
  assert.throws(() => parseXmlPlist('<plist><string>&bogus;</string></plist>'), /unknown entity/);
  assert.throws(() => parseXmlPlist('<plist><string>a</string></plist>junk'), /trailing content/);
  assert.throws(() => parseXmlPlist(`<plist>${'<array>'.repeat(100)}${'</array>'.repeat(100)}</plist>`), /too deep/);
});

test('simulator installApp validates first, installs with simctl, then re-sends app ids', async () => {
  const { driver, host, rpc } = makeIos();
  await driver.start();
  const before = host.simctlCommands().length;
  host.appIds = ['com.example.app', 'com.example.sim'];
  const app = appBundle({ ...SIM_INFO, CFBundleIdentifier: 'com.example.sim', MinimumOSVersion: '17.0' });
  const rpcBefore = rpc.methods().length;
  assert.deepEqual(await driver.installApp(app, { expectedAppId: 'com.example.sim' }), { appId: 'com.example.sim', version: '2.3.1', build: '481' });
  const cmds = host.simctlCommands().slice(before);
  assert.equal(cmds[0], `simctl install AAAA-BBBB ${app}`);
  assert.ok(rpc.methods().slice(rpcBefore).includes('updateAppIds'));
  const last = rpc.calls.filter((c) => c.method === 'updateAppIds').at(-1)!;
  assert.deepEqual(last.req, { appIds: ['com.example.app', 'com.example.sim'] });
  await driver.dispose();
});

test('simulator installApp refuses a device .ipa, a too-new app and a wrong id before any simctl call', async () => {
  const { driver, host } = makeIos();
  await driver.start();
  const before = host.simctlCommands().length;
  const refused = async (p: string, re: RegExp, expectedAppId?: string): Promise<void> => {
    await assert.rejects(driver.installApp(p, expectedAppId ? { expectedAppId } : {}), (e: Error) => e instanceof DriverActionError && e.action === 'install_app' && re.test(e.message));
  };
  await refused(ipa(DEVICE_INFO), /device build/);
  await refused(appBundle({ ...SIM_INFO, MinimumOSVersion: '18.0' }), /needs iOS 18\.0 or newer, but the device runs iOS 17\.5/);
  await refused(appBundle(SIM_INFO), /expected com\.other/, 'com.other');
  await refused(file('broken.ipa', 'nope'), /not a valid iOS app/);
  assert.equal(host.simctlCommands().length, before, 'no simctl command ran');
  await driver.dispose();
});

test('simulator installApp reports a simctl failure as install_app', async () => {
  const { driver, host } = makeIos();
  await driver.start();
  host.hooks.push((c) => (c.args[1] === 'install' && c.args[3]?.endsWith('Example.app') ? { code: 1, stdout: '', stderr: 'Failed to install the app' } : undefined));
  await assert.rejects(driver.installApp(appBundle(SIM_INFO)), (e: Error) => e instanceof DriverActionError && /Failed to install the app/.test(e.message));
  await driver.dispose();
});

/** A bplist from raw object bodies: 1-byte refs, 2-byte offsets, top object 0. */
function rawBplist(objects: Buffer[]): Buffer {
  const header = Buffer.from('bplist00', 'latin1');
  const offsets: number[] = [];
  let pos = 8;
  for (const o of objects) { offsets.push(pos); pos += o.length; }
  const table = Buffer.alloc(offsets.length * 2);
  offsets.forEach((o, i) => table.writeUInt16BE(o, i * 2));
  const trailer = Buffer.alloc(32);
  trailer[6] = 2;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(0n, 16);
  trailer.writeBigUInt64BE(BigInt(pos), 24);
  return Buffer.concat([header, ...objects, table, trailer]);
}

test('binary plist: shared references are parsed once (no exponential blow-up)', () => {
  // 12 nested arrays, each holding 15 references to the next: 15^12 paths, 13 objects.
  const objects: Buffer[] = [];
  for (let i = 0; i < 12; i++) objects.push(Buffer.concat([Buffer.from([0xaf, 0x10, 15]), Buffer.alloc(15, i + 1)]));
  objects.push(Buffer.from([0x50]));
  const started = Date.now();
  const v = parseBinaryPlist(rawBplist(objects)) as unknown[];
  assert.equal(v.length, 15);
  assert.ok(Date.now() - started < 2_000);
});

test('binary plist: bad length nibbles and UID sizes are PlistErrors, not RangeErrors', () => {
  // Data object whose extended length says a 16-byte integer follows.
  assert.throws(() => parseBinaryPlist(rawBplist([Buffer.from([0x4f, 0x14, ...Buffer.alloc(16)])])), /bad length marker/);
  assert.throws(() => parseBinaryPlist(rawBplist([Buffer.from([0x86, 1, 2, 3, 4, 5, 6, 7])])), /bad UID size/);
  assert.equal(parseBinaryPlist(rawBplist([Buffer.from([0x81, 0x01, 0x02])])), 0x0102);
  // A UID whose bytes run into the offset table.
  assert.throws(() => parseBinaryPlist(rawBplist([Buffer.from([0x87])])), PlistError);
  assert.throws(() => readIosAppMetadata(ipa(rawBplist([Buffer.from([0x4f, 0x14, ...Buffer.alloc(16)])]))), /not a valid property list/);
});

test('XML plist: signed hex integers', () => {
  assert.equal(parseXmlPlist('<plist><integer>-0x10</integer></plist>'), -16);
  assert.equal(parseXmlPlist('<plist><integer>+7</integer></plist>'), 7);
});

test('builds for other Apple platforms are refused on both simulators and devices', () => {
  const cases: [string[], string][] = [
    [['WatchSimulator'], 'watchsimulator'], [['AppleTVSimulator'], 'appletvsimulator'], [['XRSimulator'], 'xrsimulator'],
    [['MacOSX'], 'macosx'], [['WatchOS'], 'watchos'], [['AppleTVOS'], 'appletvos'], [['XROS'], 'xros'],
    [['iPhoneOS', 'iPhoneSimulator'], 'iphoneos'],
  ];
  for (const [platforms, name] of cases) {
    const meta = readIosAppMetadata(appBundle({ ...SIM_INFO, CFBundleSupportedPlatforms: platforms, DTPlatformName: name }));
    assert.equal(meta.target, 'other', platforms.join());
    assert.match(iosAppProblems(meta, sim).join(), /not for iPhone or iPad/);
    assert.match(iosAppProblems(meta, phone).join(), /not for iPhone or iPad/);
  }
  // iPad apps report iPhoneOS too.
  assert.equal(readIosAppMetadata(appBundle({ ...DEVICE_INFO, UIDeviceFamily: ['2'] })).target, 'device');
  // A macOS minimum version is never compared with the iOS version.
  const mac = readIosAppMetadata(appBundle({ CFBundleIdentifier: 'com.x', LSMinimumSystemVersion: '99.0' }));
  assert.equal(mac.minimumOsVersion, undefined);
  assert.equal(mac.target, 'unknown');
});

test('zip: a comment that contains the end-of-directory signature is not mistaken for it', () => {
  const fake = Buffer.alloc(22);
  fake.writeUInt32LE(0x06054b50, 0);
  fake.writeUInt16LE(5, 10);
  const p = file('comment.ipa', makeZip([{ name: 'Payload/E.app/Info.plist', data: makeBinaryPlist(DEVICE_INFO) }], { comment: `x${fake.toString('latin1')}y` }));
  assert.equal(readIosAppMetadata(p).bundleId, 'com.example.app');
});

test('zip: encrypted entries, multi-disk archives and broken extra fields are refused', () => {
  const enc = makeZip([{ name: 'Payload/E.app/Info.plist', data: makeBinaryPlist(DEVICE_INFO) }]);
  // Set the encrypted flag in the central directory entry (flags at +8).
  const cdAt = enc.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  enc.writeUInt16LE(1, cdAt + 8);
  assert.throws(() => readIosAppMetadata(file('enc.ipa', enc)), /is encrypted/);
  const multi = makeZip([{ name: 'a', data: 'b' }]);
  multi.writeUInt16LE(1, multi.length - 22 + 4);
  assert.throws(() => withZip(file('multi.zip', multi), (z) => z.entries()), /multi-disk/);
  const z64 = makeZip([{ name: 'Payload/E.app/Info.plist', data: makeBinaryPlist(DEVICE_INFO) }], { zip64: true });
  const cd = z64.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  const nameLen = z64.readUInt16LE(cd + 28);
  z64.writeUInt16LE(200, cd + 46 + nameLen + 2); // extra field claims 200 bytes
  assert.throws(() => readIosAppMetadata(file('badextra.ipa', z64)), /not a valid iOS app/);
});
