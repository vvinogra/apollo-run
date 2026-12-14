/**
 * Property list parser (binary `bplist00` and XML), enough to read an app's
 * `Info.plist` on any OS without `plutil`. Values: string, number, boolean,
 * Date, Buffer (data), arrays and dictionaries. Malformed input throws
 * `PlistError`; object references are bounds-checked and cycles refused.
 */
export type PlistValue = string | number | boolean | Date | Buffer | null | PlistValue[] | { [key: string]: PlistValue };

export class PlistError extends Error {
  override readonly name = 'PlistError';
}

/** Parse a binary or XML property list. */
export function parsePlist(buf: Buffer): PlistValue {
  if (buf.length >= 8 && buf.toString('latin1', 0, 6) === 'bplist') return parseBinaryPlist(buf);
  return parseXmlPlist(buf.toString('utf8'));
}

const MAX_DEPTH = 64;
/** Defensive cap on objects parsed per file (shared references are parsed once, see `memo`). */
const MAX_READS = 100_000;

/** Define rather than assign, so a key like `__proto__` is plain data and never touches the prototype. */
function setKey(obj: Record<string, PlistValue>, key: string, value: PlistValue): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

export function parseBinaryPlist(buf: Buffer): PlistValue {
  if (buf.length < 8 + 32 || buf.toString('latin1', 0, 8) !== 'bplist00') throw new PlistError('not a bplist00 file');
  const t = buf.length - 32;
  const offsetSize = buf.readUInt8(t + 6);
  const refSize = buf.readUInt8(t + 7);
  const numObjects = Number(buf.readBigUInt64BE(t + 8));
  const top = Number(buf.readBigUInt64BE(t + 16));
  const tableAt = Number(buf.readBigUInt64BE(t + 24));
  if (![1, 2, 4, 8].includes(offsetSize) || ![1, 2, 4, 8].includes(refSize)) throw new PlistError('bad trailer');
  if (numObjects <= 0 || top >= numObjects || tableAt < 8 || tableAt + numObjects * offsetSize > t) throw new PlistError('bad trailer');

  const uint = (at: number, size: number): number => {
    if (size !== 1 && size !== 2 && size !== 4 && size !== 8) throw new PlistError(`bad integer size ${size}`);
    if (at < 0 || at + size > buf.length) throw new PlistError('reference out of range');
    if (size === 8) {
      const v = buf.readBigUInt64BE(at);
      if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new PlistError('integer too large');
      return Number(v);
    }
    return buf.readUIntBE(at, size);
  };
  const offsetOf = (ref: number): number => {
    if (ref < 0 || ref >= numObjects) throw new PlistError('object reference out of range');
    const off = uint(tableAt + ref * offsetSize, offsetSize);
    if (off < 8 || off >= tableAt) throw new PlistError('object offset out of range');
    return off;
  };
  const visiting = new Set<number>();
  let reads = 0;
  const memo = new Map<number, PlistValue>();

  const lengthAt = (at: number, info: number): { len: number; start: number } => {
    if (info !== 0xf) return { len: info, start: at + 1 };
    if (at + 2 > tableAt) throw new PlistError('object runs past the offset table');
    const marker = buf.readUInt8(at + 1);
    if (marker >> 4 !== 0x1 || (marker & 0xf) > 3) throw new PlistError('bad length marker');
    const size = 1 << (marker & 0xf);
    return { len: uint(at + 2, size), start: at + 2 + size };
  };
  const slice = (start: number, len: number): Buffer => {
    if (start + len > tableAt) throw new PlistError('object runs past the offset table');
    return buf.subarray(start, start + len);
  };

  const read = (ref: number, depth: number): PlistValue => {
    if (depth > MAX_DEPTH) throw new PlistError('nesting too deep');
    // A shared reference is parsed once; without this, a small file with many
    // refs to the same nested array costs exponential time.
    if (memo.has(ref)) return memo.get(ref)!;
    const v = readUncached(ref, depth);
    memo.set(ref, v);
    return v;
  };
  const readUncached = (ref: number, depth: number): PlistValue => {
    if (visiting.has(ref)) throw new PlistError('reference cycle');
    if (++reads > MAX_READS) throw new PlistError('too many objects');
    const at = offsetOf(ref);
    const marker = buf.readUInt8(at);
    const type = marker >> 4;
    const info = marker & 0xf;
    switch (type) {
      case 0x0:
        if (info === 0x8) return false;
        if (info === 0x9) return true;
        if (info === 0x0) return null;
        throw new PlistError(`unsupported simple value 0x${marker.toString(16)}`);
      case 0x1: {
        const size = 1 << info;
        if (size > 8) throw new PlistError('integer too wide');
        if (size === 8) {
          if (at + 9 > tableAt) throw new PlistError('object runs past the offset table');
          const v = buf.readBigInt64BE(at + 1);
          if (v > BigInt(Number.MAX_SAFE_INTEGER) || v < BigInt(Number.MIN_SAFE_INTEGER)) throw new PlistError('integer too large');
          return Number(v);
        }
        return slice(at + 1, size).readUIntBE(0, size);
      }
      case 0x2: {
        const size = 1 << info;
        if (size === 4) return slice(at + 1, 4).readFloatBE(0);
        if (size === 8) return slice(at + 1, 8).readDoubleBE(0);
        throw new PlistError('bad real size');
      }
      case 0x3:
        // Seconds since 2001-01-01T00:00:00Z.
        return new Date(Date.UTC(2001, 0, 1) + slice(at + 1, 8).readDoubleBE(0) * 1000);
      case 0x4: {
        const { len, start } = lengthAt(at, info);
        return Buffer.from(slice(start, len));
      }
      case 0x5: {
        const { len, start } = lengthAt(at, info);
        return slice(start, len).toString('latin1');
      }
      case 0x6: {
        const { len, start } = lengthAt(at, info);
        const bytes = Buffer.from(slice(start, len * 2));
        return bytes.swap16().toString('utf16le');
      }
      case 0x8: {
        const size = info + 1;
        if (size !== 1 && size !== 2 && size !== 4 && size !== 8) throw new PlistError('bad UID size');
        slice(at + 1, size); // bounds check against the offset table
        return uint(at + 1, size);
      }
      case 0xa:
      case 0xc: {
        const { len, start } = lengthAt(at, info);
        if (start + len * refSize > tableAt) throw new PlistError('array runs past the offset table');
        visiting.add(ref);
        const out: PlistValue[] = [];
        for (let i = 0; i < len; i++) out.push(read(uint(start + i * refSize, refSize), depth + 1));
        visiting.delete(ref);
        return out;
      }
      case 0xd: {
        const { len, start } = lengthAt(at, info);
        if (start + 2 * len * refSize > tableAt) throw new PlistError('dictionary runs past the offset table');
        visiting.add(ref);
        const out: Record<string, PlistValue> = {};
        for (let i = 0; i < len; i++) {
          const key = read(uint(start + i * refSize, refSize), depth + 1);
          if (typeof key !== 'string') throw new PlistError('dictionary key is not a string');
          setKey(out, key, read(uint(start + (len + i) * refSize, refSize), depth + 1));
        }
        visiting.delete(ref);
        return out;
      }
      default:
        throw new PlistError(`unsupported object type 0x${type.toString(16)}`);
    }
  };
  return read(top, 0);
}

const ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-z]+);/g, (m, e: string) => {
    if (e.startsWith('#x')) return String.fromCodePoint(Number.parseInt(e.slice(2), 16));
    if (e.startsWith('#')) return String.fromCodePoint(Number.parseInt(e.slice(1), 10));
    const v = ENTITIES[e];
    if (v === undefined) throw new PlistError(`unknown entity ${m}`);
    return v;
  });
}

interface Tag { name: string; close: boolean; selfClose: boolean }

export function parseXmlPlist(text: string): PlistValue {
  let i = 0;
  const skipMisc = (): void => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i]!)) i++;
      if (text.startsWith('<?', i)) { const e = text.indexOf('?>', i); if (e < 0) throw new PlistError('unterminated <?'); i = e + 2; continue; }
      if (text.startsWith('<!--', i)) { const e = text.indexOf('-->', i); if (e < 0) throw new PlistError('unterminated comment'); i = e + 3; continue; }
      if (text.startsWith('<!', i)) { const e = text.indexOf('>', i); if (e < 0) throw new PlistError('unterminated <!'); i = e + 1; continue; }
      return;
    }
  };
  const tag = (): Tag => {
    skipMisc();
    if (text[i] !== '<') throw new PlistError(`expected a tag at offset ${i}`);
    const e = text.indexOf('>', i);
    if (e < 0) throw new PlistError('unterminated tag');
    const inner = text.slice(i + 1, e).trim();
    i = e + 1;
    const close = inner.startsWith('/');
    const selfClose = inner.endsWith('/');
    const name = inner.replace(/^\//, '').replace(/\/$/, '').trim().split(/\s+/)[0] ?? '';
    return { name, close, selfClose };
  };
  const textUntil = (name: string): string => {
    const end = text.indexOf(`</${name}`, i);
    if (end < 0) throw new PlistError(`missing </${name}>`);
    const raw = text.slice(i, end);
    if (raw.includes('<')) throw new PlistError(`unexpected markup inside <${name}>`);
    i = end;
    const t = tag();
    if (!t.close || t.name !== name) throw new PlistError(`expected </${name}>`);
    return decodeEntities(raw);
  };
  const value = (t: Tag, depth: number): PlistValue => {
    if (depth > MAX_DEPTH) throw new PlistError('nesting too deep');
    if (t.close) throw new PlistError(`unexpected </${t.name}>`);
    switch (t.name) {
      case 'true': if (!t.selfClose) expectClose('true'); return true;
      case 'false': if (!t.selfClose) expectClose('false'); return false;
      case 'string': return t.selfClose ? '' : textUntil('string');
      case 'integer': {
        const s = t.selfClose ? '' : textUntil('integer').trim();
        const m = /^([+-]?)(0x[0-9a-fA-F]+|\d+)$/.exec(s);
        if (!m) throw new PlistError(`bad integer ${JSON.stringify(s)}`);
        const n = (m[1] === '-' ? -1 : 1) * Number(m[2]);
        if (!Number.isSafeInteger(n)) throw new PlistError('integer too large');
        return n;
      }
      case 'real': {
        const n = Number(t.selfClose ? '' : textUntil('real').trim());
        if (Number.isNaN(n)) throw new PlistError('bad real');
        return n;
      }
      case 'date': {
        const d = new Date(t.selfClose ? '' : textUntil('date').trim());
        if (Number.isNaN(d.getTime())) throw new PlistError('bad date');
        return d;
      }
      case 'data': return Buffer.from(t.selfClose ? '' : textUntil('data').replace(/\s+/g, ''), 'base64');
      case 'array': {
        const out: PlistValue[] = [];
        if (t.selfClose) return out;
        for (;;) {
          const n = tag();
          if (n.close) { if (n.name !== 'array') throw new PlistError(`expected </array>, got </${n.name}>`); return out; }
          out.push(value(n, depth + 1));
        }
      }
      case 'dict': {
        const out: Record<string, PlistValue> = {};
        if (t.selfClose) return out;
        for (;;) {
          const k = tag();
          if (k.close) { if (k.name !== 'dict') throw new PlistError(`expected </dict>, got </${k.name}>`); return out; }
          if (k.name !== 'key') throw new PlistError(`expected <key>, got <${k.name}>`);
          const key = k.selfClose ? '' : textUntil('key');
          setKey(out, key, value(tag(), depth + 1));
        }
      }
      default:
        throw new PlistError(`unsupported element <${t.name}>`);
    }
  };
  const expectClose = (name: string): void => {
    const c = tag();
    if (!c.close || c.name !== name) throw new PlistError(`expected </${name}>`);
  };

  const root = tag();
  if (root.name === 'plist' && !root.close) {
    const v = value(tag(), 0);
    expectClose('plist');
    skipMisc();
    if (i < text.length) throw new PlistError('trailing content after </plist>');
    return v;
  }
  return value(root, 0);
}

function escapeXml(s: string): string {
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(s) || /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s)) {
    throw new PlistError('characters that XML cannot hold (control characters, U+FFFE/U+FFFF, lone surrogates)');
  }
  // \r is escaped so XML end-of-line handling does not turn it into \n.
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\r/g, '&#13;');
}

/** Write a value as an XML property list (what xcodebuild writes for `.xctestrun`). */
export function serializeXmlPlist(value: PlistValue): string {
  const out: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
  ];
  const write = (v: PlistValue, indent: string, depth: number): void => {
    if (depth > MAX_DEPTH) throw new PlistError('nesting too deep');
    if (v === null) throw new PlistError('null cannot be written to an XML plist');
    if (typeof v === 'string') out.push(`${indent}<string>${escapeXml(v)}</string>`);
    else if (typeof v === 'boolean') out.push(`${indent}<${v ? 'true' : 'false'}/>`);
    else if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new PlistError('non-finite number');
      out.push(Number.isSafeInteger(v) ? `${indent}<integer>${v}</integer>` : `${indent}<real>${v}</real>`);
    } else if (v instanceof Date) out.push(`${indent}<date>${v.toISOString().replace(/\.\d{3}Z$/, 'Z')}</date>`);
    else if (Buffer.isBuffer(v)) out.push(`${indent}<data>${v.toString('base64')}</data>`);
    else if (Array.isArray(v)) {
      out.push(`${indent}<array>`);
      for (const x of v) write(x, `${indent}\t`, depth + 1);
      out.push(`${indent}</array>`);
    } else {
      out.push(`${indent}<dict>`);
      for (const [k, x] of Object.entries(v)) {
        out.push(`${indent}\t<key>${escapeXml(k)}</key>`);
        write(x, `${indent}\t`, depth + 1);
      }
      out.push(`${indent}</dict>`);
    }
  };
  write(value, '', 0);
  out.push('</plist>', '');
  return out.join('\n');
}
