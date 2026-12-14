/**
 * A small reader for Android's compiled binary XML (the `AndroidManifest.xml`
 * inside an APK), written for appolo-run without dependencies. It reads the
 * element tree with each attribute's name, namespace, framework resource id
 * and value; it does not resolve resource references.
 *
 * Format (frameworks/base/libs/androidfw/include/androidfw/ResourceTypes.h):
 * chunks with a header `{ u16 type, u16 headerSize, u32 size }`; a
 * RES_XML_TYPE chunk holds a string pool, an optional resource map (attribute
 * name index -> framework resource id) and the element and namespace nodes.
 * Every offset and size is checked: a broken file throws `AxmlError`.
 */

export class AxmlError extends Error {
  override readonly name = 'AxmlError';
}

export type AxmlValue = string | number | boolean | { ref: number };

export interface AxmlAttribute {
  /** Namespace URI, empty when none. */
  ns: string;
  /** Name from the string pool; may be empty in obfuscated builds (use `resId`). */
  name: string;
  /** Framework attribute id from the resource map (e.g. 0x0101020c for minSdkVersion), when present. */
  resId?: number;
  value: AxmlValue;
}

export interface AxmlElement {
  name: string;
  attributes: AxmlAttribute[];
  children: AxmlElement[];
}

const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_TYPE = 0x0003;
const RES_XML_START_NAMESPACE_TYPE = 0x0100;
const RES_XML_END_NAMESPACE_TYPE = 0x0101;
const RES_XML_START_ELEMENT_TYPE = 0x0102;
const RES_XML_END_ELEMENT_TYPE = 0x0103;
const RES_XML_CDATA_TYPE = 0x0104;
const RES_XML_RESOURCE_MAP_TYPE = 0x0180;

const UTF8_FLAG = 0x100;
const NO_INDEX = 0xffffffff;

// Res_value data types.
const TYPE_REFERENCE = 0x01;
const TYPE_STRING = 0x03;
const TYPE_INT_DEC = 0x10;
const TYPE_INT_HEX = 0x11;
const TYPE_INT_BOOLEAN = 0x12;

const MAX_STRINGS = 200_000;
const MAX_ELEMENTS = 200_000;
const MAX_DEPTH = 256;
/** Longer strings are read as '' (no check needs them); also bounds a single decode. */
const MAX_STRING_BYTES = 64 * 1024;

function u16(buf: Buffer, off: number, end: number): number {
  if (off < 0 || off + 2 > end) throw new AxmlError('binary XML is truncated');
  return buf.readUInt16LE(off);
}

function u32(buf: Buffer, off: number, end: number): number {
  if (off < 0 || off + 4 > end) throw new AxmlError('binary XML is truncated');
  return buf.readUInt32LE(off);
}

interface StringPool { count: number; get(i: number): string }

/**
 * Index a string pool; strings are decoded on first use and cached. Decoding all of them up
 * front would let a tiny compressed manifest (many offsets pointing at one huge string) use
 * gigabytes of memory.
 */
function readStringPool(buf: Buffer, start: number, end: number): StringPool {
  const headerSize = u16(buf, start + 2, end);
  const count = u32(buf, start + 8, end);
  const flags = u32(buf, start + 16, end);
  const stringsStart = u32(buf, start + 20, end);
  if (count > MAX_STRINGS) throw new AxmlError(`string pool has too many strings (${count})`);
  if (headerSize < 28 || start + headerSize + count * 4 > end) throw new AxmlError('string pool header is broken');
  const base = start + stringsStart;
  if (count > 0 && (stringsStart < headerSize || base > end)) throw new AxmlError('string pool data is out of range');
  const utf8 = (flags & UTF8_FLAG) !== 0;
  const cache = new Map<number, string>();
  // Real pools never overlap, so all their strings together fit in the chunk. Overlapping
  // offsets (many indices on one string) are the only way past this budget.
  let budget = 2 * (end - start);
  const decode = (i: number): string => {
    let p = base + u32(buf, start + headerSize + i * 4, end);
    if (utf8) {
      // Two lengths (UTF-16 units, then bytes), each 1 byte or 2 bytes with the high bit set.
      const len = (): number => {
        const a = u8(buf, p++, end);
        return a & 0x80 ? ((a & 0x7f) << 8) | u8(buf, p++, end) : a;
      };
      len();
      const bytes = len();
      if (p + bytes > end) throw new AxmlError('string pool entry is out of range');
      // No check reads a string this long (a long meta-data value, say): keep the document readable without it.
      if (bytes > MAX_STRING_BYTES) return '';
      charge(2 * bytes); // the decoded string can take 2 bytes per character
      return buf.toString('utf8', p, p + bytes);
    }
    let units = u16(buf, p, end);
    p += 2;
    if (units & 0x8000) {
      units = ((units & 0x7fff) << 16) | u16(buf, p, end);
      p += 2;
    }
    if (p + units * 2 > end) throw new AxmlError('string pool entry is out of range');
    if (units * 2 > MAX_STRING_BYTES) return '';
    charge(units * 2);
    return buf.toString('utf16le', p, p + units * 2);
  };
  function charge(bytes: number): void {
    budget -= bytes;
    if (budget < 0) throw new AxmlError('string pool strings overlap beyond the pool size');
  }
  return {
    count,
    get(i: number): string {
      if (i >= count) throw new AxmlError(`string index ${i} is out of range`);
      let s = cache.get(i);
      if (s === undefined) {
        s = decode(i);
        cache.set(i, s);
      }
      return s;
    },
  };
}

function u8(buf: Buffer, off: number, end: number): number {
  if (off < 0 || off >= end) throw new AxmlError('binary XML is truncated');
  return buf[off]!;
}

/** Parse a compiled binary XML document and return its root element. */
export function parseAxml(buf: Buffer): AxmlElement {
  const end = buf.length;
  if (u16(buf, 0, end) !== RES_XML_TYPE) throw new AxmlError('not a binary XML document');
  const docHeader = u16(buf, 2, end);
  const docSize = u32(buf, 4, end);
  if (docHeader < 8 || docSize > end || docSize < docHeader) throw new AxmlError('binary XML header is broken');
  const limit = docSize;
  let strings: StringPool = { count: 0, get: (i) => { throw new AxmlError(`string index ${i} is out of range`); } };
  let resIds: number[] = [];
  const str = (i: number): string => (i === NO_INDEX ? '' : strings.get(i));
  const roots: AxmlElement[] = [];
  const stack: AxmlElement[] = [];
  let elements = 0;
  let off = docHeader;
  while (off < limit) {
    const type = u16(buf, off, limit);
    const headerSize = u16(buf, off + 2, limit);
    const size = u32(buf, off + 4, limit);
    if (size < 8 || headerSize < 8 || headerSize > size || off + size > limit) throw new AxmlError(`chunk at ${off} has a broken size`);
    const chunkEnd = off + size;
    switch (type) {
      case RES_STRING_POOL_TYPE:
        strings = readStringPool(buf, off, chunkEnd);
        break;
      case RES_XML_RESOURCE_MAP_TYPE:
        resIds = [];
        for (let p = off + headerSize; p + 4 <= chunkEnd; p += 4) resIds.push(buf.readUInt32LE(p));
        break;
      case RES_XML_START_ELEMENT_TYPE: {
        if (++elements > MAX_ELEMENTS) throw new AxmlError('too many elements');
        if (stack.length >= MAX_DEPTH) throw new AxmlError('elements are nested too deeply');
        const ext = off + headerSize;
        const name = str(u32(buf, ext + 4, chunkEnd));
        const attrStart = u16(buf, ext + 8, chunkEnd);
        const attrSize = u16(buf, ext + 10, chunkEnd);
        const attrCount = u16(buf, ext + 12, chunkEnd);
        if (attrCount > 0 && attrSize < 20) throw new AxmlError('attribute size is broken');
        const attributes: AxmlAttribute[] = [];
        for (let i = 0; i < attrCount; i++) {
          const a = ext + attrStart + i * attrSize;
          if (a + 20 > chunkEnd) throw new AxmlError('attribute is out of range');
          const nameIdx = u32(buf, a + 4, chunkEnd);
          const raw = u32(buf, a + 8, chunkEnd);
          const dataType = u8(buf, a + 15, chunkEnd);
          const data = u32(buf, a + 16, chunkEnd);
          let value: AxmlValue;
          if (dataType === TYPE_STRING) value = str(raw !== NO_INDEX ? raw : data);
          else if (dataType === TYPE_INT_DEC || dataType === TYPE_INT_HEX) value = data | 0;
          else if (dataType === TYPE_INT_BOOLEAN) value = data !== 0;
          else if (dataType === TYPE_REFERENCE) value = { ref: data };
          else value = raw !== NO_INDEX ? str(raw) : data;
          const resId = resIds[nameIdx];
          attributes.push({ ns: str(u32(buf, a, chunkEnd)), name: str(nameIdx), ...(resId !== undefined ? { resId } : {}), value });
        }
        const el: AxmlElement = { name, attributes, children: [] };
        (stack.at(-1)?.children ?? roots).push(el);
        stack.push(el);
        break;
      }
      case RES_XML_END_ELEMENT_TYPE:
        if (!stack.pop()) throw new AxmlError('end tag without a start tag');
        break;
      case RES_XML_START_NAMESPACE_TYPE:
      case RES_XML_END_NAMESPACE_TYPE:
      case RES_XML_CDATA_TYPE:
        break;
      default:
        break; // unknown chunks are skipped by size
    }
    off = chunkEnd;
  }
  if (stack.length > 0) throw new AxmlError(`<${stack.at(-1)!.name}> is never closed`);
  if (roots.length !== 1) throw new AxmlError(roots.length === 0 ? 'document has no root element' : 'document has more than one root element');
  return roots[0]!;
}

/** An attribute's value by framework resource id (stable even when names are obfuscated), else by name. */
export function axmlAttr(el: AxmlElement, name: string, resId?: number): AxmlValue | undefined {
  const byId = resId !== undefined ? el.attributes.find((a) => a.resId === resId) : undefined;
  return (byId ?? el.attributes.find((a) => a.name === name))?.value;
}
