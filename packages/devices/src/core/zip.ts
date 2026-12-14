/**
 * Minimal read-only ZIP reader for app archives (`.ipa`): lists the central
 * directory and extracts single small entries (an `Info.plist`) without
 * loading the whole archive into memory. Stored and deflated entries, ZIP64
 * sizes and offsets. Anything malformed throws `ZipError`.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

export class ZipError extends Error {
  override readonly name = 'ZipError';
}

export interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
  encrypted: boolean;
}

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const MAX_COMMENT = 0xffff;
/** Hard cap on the central directory we are willing to read. */
const MAX_CENTRAL_DIR = 64 * 1024 * 1024;

export class ZipReader {
  private readonly fd: number;
  private readonly size: number;
  private entriesCache: ZipEntry[] | undefined;

  private constructor(fd: number) {
    this.fd = fd;
    this.size = fstatSync(fd).size;
  }

  /** Open an archive; call `close()` when done (or use `withZip`). */
  static open(path: string): ZipReader {
    return new ZipReader(openSync(path, 'r'));
  }

  close(): void {
    closeSync(this.fd);
  }

  private read(offset: number, length: number): Buffer {
    if (offset < 0 || length < 0 || offset + length > this.size) throw new ZipError('archive is truncated');
    const buf = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const n = readSync(this.fd, buf, done, length - done, offset + done);
      if (n === 0) throw new ZipError('archive is truncated');
      done += n;
    }
    return buf;
  }

  entries(): ZipEntry[] {
    if (this.entriesCache) return this.entriesCache;
    if (this.size < 22) throw new ZipError('not a zip archive (too small)');
    const tailLen = Math.min(this.size, 22 + MAX_COMMENT);
    const tail = this.read(this.size - tailLen, tailLen);
    let eocd = -1;
    // The record must end exactly where its comment ends, so a comment that
    // happens to contain the signature is not taken for the record.
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === EOCD_SIG && i + 22 + tail.readUInt16LE(i + 20) === tail.length) { eocd = i; break; }
    }
    if (eocd < 0) throw new ZipError('not a zip archive (no end of central directory)');
    if (tail.readUInt16LE(eocd + 4) !== 0 || tail.readUInt16LE(eocd + 6) !== 0) throw new ZipError('multi-disk archives are not supported');
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      const locAt = this.size - tailLen + eocd - 20;
      const loc = this.read(locAt, 20);
      if (loc.readUInt32LE(0) !== ZIP64_LOCATOR_SIG) throw new ZipError('ZIP64 locator missing');
      const recAt = Number(loc.readBigUInt64LE(8));
      const rec = this.read(recAt, 56);
      if (rec.readUInt32LE(0) !== ZIP64_EOCD_SIG) throw new ZipError('ZIP64 end record missing');
      count = Number(rec.readBigUInt64LE(32));
      cdSize = Number(rec.readBigUInt64LE(40));
      cdOffset = Number(rec.readBigUInt64LE(48));
    }
    if (cdSize > MAX_CENTRAL_DIR) throw new ZipError('central directory is too large');
    const cd = this.read(cdOffset, cdSize);
    const out: ZipEntry[] = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== CENTRAL_SIG) throw new ZipError('central directory is corrupt');
      const flags = cd.readUInt16LE(p + 8);
      const method = cd.readUInt16LE(p + 10);
      let compressedSize = cd.readUInt32LE(p + 20);
      let uncompressedSize = cd.readUInt32LE(p + 24);
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      let localHeaderOffset = cd.readUInt32LE(p + 42);
      if (p + 46 + nameLen + extraLen + commentLen > cd.length) throw new ZipError('central directory is corrupt');
      const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
      // ZIP64 extended information extra field (0x0001): only the fields that overflowed, in this order.
      let e = p + 46 + nameLen;
      const extraEnd = e + extraLen;
      while (e + 4 <= extraEnd) {
        const id = cd.readUInt16LE(e);
        const len = cd.readUInt16LE(e + 2);
        if (e + 4 + len > extraEnd) throw new ZipError('extra field is corrupt');
        if (id === 0x0001) {
          let q = e + 4;
          const take = (): number => {
            if (q + 8 > e + 4 + len) throw new ZipError('ZIP64 extra field is corrupt');
            const v = Number(cd.readBigUInt64LE(q)); q += 8; return v;
          };
          if (uncompressedSize === 0xffffffff) uncompressedSize = take();
          if (compressedSize === 0xffffffff) compressedSize = take();
          if (localHeaderOffset === 0xffffffff) localHeaderOffset = take();
        }
        e += 4 + len;
      }
      out.push({ name, method, compressedSize, uncompressedSize, localHeaderOffset, encrypted: (flags & 0x1) !== 0 });
      p += 46 + nameLen + extraLen + commentLen;
    }
    this.entriesCache = out;
    return out;
  }

  /** Extract one entry. Refuses entries larger than `maxBytes` (default 16 MiB) before reading them. */
  extract(entry: ZipEntry, maxBytes = 16 * 1024 * 1024): Buffer {
    if (entry.encrypted) throw new ZipError(`${entry.name} is encrypted`);
    if (entry.uncompressedSize > maxBytes || entry.compressedSize > maxBytes) throw new ZipError(`${entry.name} is larger than ${maxBytes} bytes`);
    const header = this.read(entry.localHeaderOffset, 30);
    if (header.readUInt32LE(0) !== LOCAL_SIG) throw new ZipError(`local header of ${entry.name} is corrupt`);
    const dataAt = entry.localHeaderOffset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
    const raw = this.read(dataAt, entry.compressedSize);
    let data: Buffer;
    if (entry.method === 0) data = raw;
    else if (entry.method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: maxBytes });
      } catch (e) {
        throw new ZipError(`${entry.name} could not be inflated: ${(e as Error).message}`);
      }
    } else throw new ZipError(`${entry.name} uses unsupported compression method ${entry.method}`);
    if (data.length !== entry.uncompressedSize) throw new ZipError(`${entry.name} has the wrong size`);
    return data;
  }
}

/** Open, use and always close an archive. */
export function withZip<T>(path: string, fn: (zip: ZipReader) => T): T {
  const zip = ZipReader.open(path);
  try {
    return fn(zip);
  } finally {
    zip.close();
  }
}
