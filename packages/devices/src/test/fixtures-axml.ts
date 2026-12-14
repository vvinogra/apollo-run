/** Test-only encoder for Android binary XML (the compiled AndroidManifest.xml in an APK). */

export const ANDROID_NS = 'http://schemas.android.com/apk/res/android';

export type XAttrValue = string | number | boolean | { ref: number } | { hex: number };
export interface XAttr { name: string; ns?: string; resId?: number; value: XAttrValue }
export interface XElement { name: string; attrs?: XAttr[]; children?: XElement[] }

const u16 = (n: number): Buffer => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n: number): Buffer => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const chunk = (type: number, header: Buffer, body: Buffer): Buffer => {
  const headerSize = 8 + header.length;
  return Buffer.concat([u16(type), u16(headerSize), u32(headerSize + body.length), header, body]);
};

function stringPool(strings: string[], utf8: boolean, styled: boolean): Buffer {
  const datas = strings.map((s) => {
    if (utf8) {
      const bytes = Buffer.from(s, 'utf8');
      const len = (n: number): Buffer => (n > 0x7f ? Buffer.from([0x80 | (n >> 8), n & 0xff]) : Buffer.from([n]));
      return Buffer.concat([len(s.length), len(bytes.length), bytes, Buffer.from([0])]);
    }
    return Buffer.concat([u16(s.length), Buffer.from(s, 'utf16le'), u16(0)]);
  });
  const offsets: Buffer[] = [];
  let off = 0;
  for (const d of datas) { offsets.push(u32(off)); off += d.length; }
  let data = Buffer.concat(datas);
  if (data.length % 4) data = Buffer.concat([data, Buffer.alloc(4 - (data.length % 4))]);
  const headerSize = 28;
  // One style (a span list ended by 0xFFFFFFFF, then the pool's two 0xFFFFFFFF terminators), as aapt writes for styled text.
  const styleOffsets = styled ? [u32(0)] : [];
  const styles = styled ? Buffer.concat([u32(0), u32(0), u32(3), u32(0xffffffff), u32(0xffffffff), u32(0xffffffff)]) : Buffer.alloc(0);
  const stringsStart = headerSize + (strings.length + styleOffsets.length) * 4;
  const header = Buffer.concat([u32(strings.length), u32(styleOffsets.length), u32(utf8 ? 0x100 : 0), u32(stringsStart), u32(styled ? stringsStart + data.length : 0)]);
  return chunk(0x0001, header, Buffer.concat([...offsets, ...styleOffsets, data, styles]));
}

/** Encode `root` as binary XML. Attribute names with a `resId` go first in the pool, as aapt2 writes them. */
export function makeAxml(root: XElement, opts: {
  utf8?: boolean;
  /** Write a style in the pool (styleCount 1). */
  styled?: boolean;
  /** aapt1 style: integer attributes also carry their text as rawValue. */
  rawInts?: boolean;
  /** Add a CDATA (text) node inside the root element. */
  cdata?: string;
} = {}): Buffer {
  const withId: XAttr[] = [];
  const walk = (e: XElement, f: (e: XElement) => void): void => { f(e); for (const c of e.children ?? []) walk(c, f); };
  walk(root, (e) => { for (const a of e.attrs ?? []) if (a.resId !== undefined && !withId.some((w) => w.resId === a.resId)) withId.push(a); });
  const strings: string[] = withId.map((a) => a.name);
  // Plain strings are looked up after the attribute names, so an obfuscated (empty) name is never reused.
  const idx = (s: string): number => { let i = strings.indexOf(s, withId.length); if (i < 0) { i = strings.length; strings.push(s); } return i; };
  const nameIdx = (a: XAttr): number => (a.resId !== undefined ? withId.findIndex((w) => w.resId === a.resId) : idx(a.name));
  idx(ANDROID_NS);
  idx('android');
  walk(root, (e) => { idx(e.name); for (const a of e.attrs ?? []) { nameIdx(a); if (typeof a.value === 'string') idx(a.value); } });
  if (opts.cdata !== undefined) idx(opts.cdata);
  const nodes: Buffer[] = [];
  const nodeHeader = Buffer.concat([u32(1), u32(0xffffffff)]); // line number, comment
  nodes.push(chunk(0x0100, nodeHeader, Buffer.concat([u32(idx('android')), u32(idx(ANDROID_NS))])));
  const emit = (e: XElement): void => {
    const attrs = (e.attrs ?? []).map((a) => {
      const ns = a.ns !== undefined ? idx(a.ns) : 0xffffffff;
      let raw = 0xffffffff; let type: number; let data: number;
      if (typeof a.value === 'string') { raw = idx(a.value); type = 0x03; data = raw; }
      else if (typeof a.value === 'boolean') { type = 0x12; data = a.value ? 0xffffffff : 0; }
      else if (typeof a.value === 'number') { type = 0x10; data = a.value; if (opts.rawInts) raw = idx(String(a.value)); }
      else if ('hex' in a.value) { type = 0x11; data = a.value.hex; if (opts.rawInts) raw = idx(`0x${a.value.hex.toString(16)}`); }
      else { type = 0x01; data = a.value.ref; }
      return Buffer.concat([u32(ns), u32(nameIdx(a)), u32(raw), u16(8), Buffer.from([0, type]), u32(data)]);
    });
    const ext = Buffer.concat([u32(0xffffffff), u32(idx(e.name)), u16(20), u16(20), u16(attrs.length), u16(0), u16(0), u16(0), ...attrs]);
    nodes.push(chunk(0x0102, nodeHeader, ext));
    if (e === root && opts.cdata !== undefined) {
      nodes.push(chunk(0x0104, nodeHeader, Buffer.concat([u32(idx(opts.cdata)), u16(8), Buffer.from([0, 0x03]), u32(idx(opts.cdata))])));
    }
    for (const c of e.children ?? []) emit(c);
    nodes.push(chunk(0x0103, nodeHeader, Buffer.concat([u32(0xffffffff), u32(idx(e.name))])));
  };
  emit(root);
  nodes.push(chunk(0x0101, nodeHeader, Buffer.concat([u32(idx('android')), u32(idx(ANDROID_NS))])));
  // rawInts / cdata strings are added while emitting, so the pool is built last.
  const pool = stringPool(strings, opts.utf8 ?? false, opts.styled ?? false);
  const resMap = chunk(0x0180, Buffer.alloc(0), Buffer.concat(withId.map((a) => u32(a.resId!))));
  const body = Buffer.concat([pool, resMap, ...nodes]);
  return chunk(0x0003, Buffer.alloc(0), body);
}

/** A typical manifest: package, versions, uses-sdk and an application element. */
export function manifest(o: {
  pkg?: string; versionCode?: number | { hex: number }; versionName?: XAttrValue; minSdk?: XAttrValue; targetSdk?: number;
  testOnly?: boolean; debuggable?: boolean; split?: string; obfuscated?: boolean;
  isSplitRequired?: boolean; requiredSplitTypes?: string; splitsRequiredMetaData?: boolean;
} = {}): XElement {
  const a = (name: string, resId: number, value: XAttrValue): XAttr => ({ name: o.obfuscated ? '' : name, ns: ANDROID_NS, resId, value });
  const rootAttrs: XAttr[] = [];
  if (o.versionCode !== undefined) rootAttrs.push(a('versionCode', 0x0101021b, o.versionCode));
  if (o.versionName !== undefined) rootAttrs.push(a('versionName', 0x0101021c, o.versionName));
  rootAttrs.push({ name: 'package', value: o.pkg ?? 'com.example.app' });
  if (o.split !== undefined) rootAttrs.push({ name: 'split', value: o.split });
  if (o.requiredSplitTypes !== undefined) rootAttrs.push(a('requiredSplitTypes', 0x01010660, o.requiredSplitTypes));
  const sdk: XAttr[] = [];
  if (o.minSdk !== undefined) sdk.push(a('minSdkVersion', 0x0101020c, o.minSdk));
  if (o.targetSdk !== undefined) sdk.push(a('targetSdkVersion', 0x01010270, o.targetSdk));
  const appAttrs: XAttr[] = [a('label', 0x01010001, { ref: 0x7f0e0001 })];
  if (o.debuggable !== undefined) appAttrs.push(a('debuggable', 0x0101000f, o.debuggable));
  if (o.testOnly !== undefined) appAttrs.push(a('testOnly', 0x01010272, o.testOnly));
  if (o.isSplitRequired !== undefined) appAttrs.push(a('isSplitRequired', 0x01010591, o.isSplitRequired));
  const appChildren: XElement[] = [{ name: 'activity', attrs: [a('name', 0x01010003, '.MainActivity')] }];
  if (o.splitsRequiredMetaData) appChildren.push({ name: 'meta-data', attrs: [a('name', 0x01010003, 'com.android.vending.splits.required'), a('value', 0x01010024, true)] });
  return {
    name: 'manifest', attrs: rootAttrs, children: [
      { name: 'uses-sdk', attrs: sdk },
      { name: 'application', attrs: appAttrs, children: appChildren },
    ],
  };
}
