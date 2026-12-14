/** Test-only encoders: ZIP archives (stored, deflated, ZIP64) and binary plists. */
import { deflateRawSync } from 'node:zlib';

export interface ZipInput { name: string; data: Buffer | string; deflate?: boolean }

/** Build a ZIP archive. `zip64` writes 0xFFFFFFFF in the 32-bit fields and the real values in ZIP64 records. */
export function makeZip(files: ZipInput[], opts: { zip64?: boolean; comment?: string } = {}): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data);
    const body = f.deflate ? deflateRawSync(data) : data;
    const name = Buffer.from(f.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(f.deflate ? 8 : 0, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(f.deflate ? 8 : 0, 10);
    central.writeUInt16LE(name.length, 28);
    let extra = Buffer.alloc(0);
    if (opts.zip64) {
      central.writeUInt32LE(0xffffffff, 20);
      central.writeUInt32LE(0xffffffff, 24);
      central.writeUInt32LE(0xffffffff, 42);
      extra = Buffer.alloc(4 + 24);
      extra.writeUInt16LE(0x0001, 0);
      extra.writeUInt16LE(24, 2);
      extra.writeBigUInt64LE(BigInt(data.length), 4);
      extra.writeBigUInt64LE(BigInt(body.length), 12);
      extra.writeBigUInt64LE(BigInt(offset), 20);
    } else {
      central.writeUInt32LE(body.length, 20);
      central.writeUInt32LE(data.length, 24);
      central.writeUInt32LE(offset, 42);
    }
    central.writeUInt16LE(extra.length, 30);
    centrals.push(central, name, extra);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const parts = [...locals, cd];
  const comment = Buffer.from(opts.comment ?? '');
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  if (opts.zip64) {
    const rec = Buffer.alloc(56);
    rec.writeUInt32LE(0x06064b50, 0);
    rec.writeBigUInt64LE(44n, 4);
    rec.writeBigUInt64LE(BigInt(files.length), 24);
    rec.writeBigUInt64LE(BigInt(files.length), 32);
    rec.writeBigUInt64LE(BigInt(cd.length), 40);
    rec.writeBigUInt64LE(BigInt(offset), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(offset + cd.length), 8);
    loc.writeUInt32LE(1, 16);
    parts.push(rec, loc);
    eocd.writeUInt16LE(0xffff, 8);
    eocd.writeUInt16LE(0xffff, 10);
    eocd.writeUInt32LE(0xffffffff, 12);
    eocd.writeUInt32LE(0xffffffff, 16);
  } else {
    eocd.writeUInt16LE(files.length, 8);
    eocd.writeUInt16LE(files.length, 10);
    eocd.writeUInt32LE(cd.length, 12);
    eocd.writeUInt32LE(offset, 16);
  }
  eocd.writeUInt16LE(comment.length, 20);
  parts.push(eocd, comment);
  return Buffer.concat(parts);
}

export type BValue = string | number | boolean | Date | Buffer | BValue[] | { [k: string]: BValue };

/** Encode a binary plist (bplist00) with 1-byte object refs and 2-byte offsets. */
export function makeBinaryPlist(root: BValue): Buffer {
  const objects: Buffer[] = [];
  const add = (b: Buffer): number => { objects.push(b); return objects.length - 1; };
  const len = (type: number, n: number): Buffer => (n < 15 ? Buffer.from([(type << 4) | n]) : Buffer.concat([Buffer.from([(type << 4) | 0xf, 0x11]), u16(n)]));
  const u16 = (n: number): Buffer => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
  const encode = (v: BValue): number => {
    if (typeof v === 'boolean') return add(Buffer.from([v ? 0x09 : 0x08]));
    if (typeof v === 'number') {
      if (Number.isInteger(v)) { const b = Buffer.alloc(9); b[0] = 0x13; b.writeBigInt64BE(BigInt(v), 1); return add(b); }
      const b = Buffer.alloc(9); b[0] = 0x23; b.writeDoubleBE(v, 1); return add(b);
    }
    if (typeof v === 'string') {
      // eslint-disable-next-line no-control-regex
      if (/^[\x00-\x7f]*$/.test(v)) return add(Buffer.concat([len(0x5, v.length), Buffer.from(v, 'latin1')]));
      const u = Buffer.from(v, 'utf16le').swap16();
      return add(Buffer.concat([len(0x6, u.length / 2), u]));
    }
    if (v instanceof Date) { const b = Buffer.alloc(9); b[0] = 0x33; b.writeDoubleBE((v.getTime() - Date.UTC(2001, 0, 1)) / 1000, 1); return add(b); }
    if (Buffer.isBuffer(v)) return add(Buffer.concat([len(0x4, v.length), v]));
    const at = add(Buffer.alloc(0));
    if (Array.isArray(v)) {
      const refs = v.map(encode);
      objects[at] = Buffer.concat([len(0xa, refs.length), Buffer.from(refs)]);
    } else {
      const keys = Object.keys(v);
      const kr = keys.map((k) => encode(k));
      const vr = keys.map((k) => encode(v[k]!));
      objects[at] = Buffer.concat([len(0xd, keys.length), Buffer.from(kr), Buffer.from(vr)]);
    }
    return at;
  };
  const top = encode(root);
  if (objects.length > 255) throw new Error('fixture too large');
  const header = Buffer.from('bplist00', 'latin1');
  const offsets: number[] = [];
  let pos = header.length;
  for (const o of objects) { offsets.push(pos); pos += o.length; }
  const table = Buffer.concat(offsets.map(u16));
  const trailer = Buffer.alloc(32);
  trailer[6] = 2;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  trailer.writeBigUInt64BE(BigInt(top), 16);
  trailer.writeBigUInt64BE(BigInt(pos), 24);
  return Buffer.concat([header, ...objects, table, trailer]);
}

/** An XML plist of a flat dict with string and string-array values. */
export function makeXmlPlist(dict: Record<string, string | string[] | boolean | number>): string {
  const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const val = (v: string | string[] | boolean | number): string => (Array.isArray(v)
    ? `<array>${v.map((s) => `<string>${esc(s)}</string>`).join('')}</array>`
    : typeof v === 'boolean' ? (v ? '<true/>' : '<false/>')
      : typeof v === 'number' ? `<integer>${v}</integer>` : `<string>${esc(v)}</string>`);
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<!-- generated -->
<dict>
${Object.entries(dict).map(([k, v]) => `\t<key>${esc(k)}</key>\n\t${val(v)}`).join('\n')}
</dict>
</plist>
`;
}
