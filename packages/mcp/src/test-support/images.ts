// Real images for the screenshot tests: three small JPEGs an encoder wrote (Pillow 12, 48x80: a
// baseline one, a progressive one and a greyscale one), a PNG builder for any size, and helpers
// that change what a real JPEG's headers say without touching its image data.
import { deflateSync } from 'node:zlib';

const b64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'base64'));

/** The size of the three JPEGs below. */
export const JPEG_SIZE = { width: 48, height: 80 };

/** Baseline (SOF0), 3 components, with the JFIF header, two quantisation and four Huffman tables before the frame header. */
export const BASELINE_JPEG = b64(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCABQADADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDmaKK9xr6DFYr2FtL3OSEOc8Oor3GiuT+0/wC5+P8AwDT2HmeHUV7jXjuuf8h7Uf8Ar6k/9CNdWGxft21a1jOdPlKFe414dXsf9s6T/wBBSy/8CE/xrnzKLfLZd/0LovcvUVR/tnSf+gpZf+BCf40f2zpP/QUsv/AhP8a8v2c+xvdF6vHdc/5D2o/9fUn/AKEa9U/tnSf+gpZf+BCf415TrLpJrV9JGyujXEjKynIILHBBr0cti1KV0Y1mrIpUUU+KMyNgcDua9Sc404uUnZIyp05VJKEFdsZRV9EVB8o/HvSsqsPmANeO86hzWUNPX9P+Ce2siny3c1f0/X/gGfRUs0RjPHKnvUVevSqxqxU4O6Z4tWlOlNwmrNBVy2XEWfU1Tq3bNmPb6GvPzdS+r6d1f+vWx6WTOP1nXs7f16XJqKKK+XPrBky7om9hmqNXZ22xH34qlX0mTKXsXfa58vnjj7eNt7BTkco24U2ivWlFSTjLZnjxk4SUovVF1JkYdcH0NK00aj7wP05qjRXlPJqPNe7t2PYWd11G1lfuPkkMjZPGOgplFFepCEacVGKskeRUqSqSc5u7Z//Z',
);

/** Progressive (SOF2): its frame header comes before the first of its several scans. */
export const PROGRESSIVE_JPEG = b64(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wgARCABQADADASIAAhEBAxEB/8QAGgAAAwEBAQEAAAAAAAAAAAAAAAMGAQIEBf/EABcBAQEBAQAAAAAAAAAAAAAAAAQCBQP/2gAMAwEAAhADEAAAAfmBcaHGHLg41DlxHdZRcQ9jzp4gLb46qlEwkNVOD9G3znXKxDktOnsDL1sQ5Ollm4LG7UBWbgKJ/8QAHxAAAQMEAwEAAAAAAAAAAAAAAQADEAIREzEgMDMh/9oACAEBAAEFAut/34v+6zNLM0szSzNJ769zAvJFpp1B1FOoOpurhE36P//EAB0RAAMBAAIDAQAAAAAAAAAAAAABAhEEEBITFDH/2gAIAQMBAT8BS08BzhHVky6eI+F5+lS5eM4eezrnZ5oTx6j7bwqnT1n/xAAgEQACAQQCAwEAAAAAAAAAAAAAARECAwQSFCEQEzFh/9oACAECAQE/Abt3Q5P4W7u5kr4asxl2xtUqWc1T8KalUpRlz6/GHOg1PTOHRIkqVCP/xAAfEAAABgEFAAAAAAAAAAAAAAAAAQIDM5JyECAwUFL/2gAIAQEABj8C43Mj3OZHpKiwlRYSosJUWCzL0fS//8QAIBABAAEDBAMBAAAAAAAAAAAAAQAQEfEwMVHwIEFxgf/aAAgBAQABPyHT6rny6rmmETCJhEwiIWCKCfdC4gBtEHefkqKjdVWyrtUNm8CxL3LjQ//aAAwDAQACAAMAAAAQFPPW/wDRCSx/yw4YP//EAB4RAQACAQQDAAAAAAAAAAAAAAEAESEQMVFxweHw/9oACAEDAQE/EJ++kW8siKIAO1hnJvrz6j86SPd4a+6vRYW9RCTJA6UXzED2s//EAB8RAAMAAQQDAQAAAAAAAAAAAAABESExUXHBEOHwYf/aAAgBAgEBPxDBxafd9F7UkGPBb9H4jFRDwyJDwljz17Fp9TF0N1fuZ4Wl0ohHoMeZXNhYREj/xAAiEAABAwMEAwEAAAAAAAAAAAABABEhEFHwMDFBwSBhcYH/2gAIAQEAAT8Q08Jd5YS6mS9rJe1kvayXtHgMA4IJMQdAzAgclDYfvKAQBRSiS5q0+5r8EHq96DV59xU7RCt2NigGw/JRHDDbDQ//2Q==',
);

/** Baseline, 1 component (greyscale). */
export const GRAY_JPEG = b64(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/wAALCABQADABAREA/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/9oACAEBAAA/AMCiiiiiivXKKKK8v1f/AJDF7/18Sf8AoRqnXrlFFFeX6v8A8hi9/wCviT/0I1Tr1H+1dO/5/wC1/wC/y/40f2rp3/P/AGv/AH+X/Gj+1dO/5/7X/v8AL/jR/aunf8/9r/3+X/GvOdUdZNVvHRgytO5DA5BG481Uoooooop8aF2x27mrKoqjgfjSsobqAarSx7D6g96joq1AMR59akopko3Rn25qpRVm3bKY9KlopkzbYz78VUopyMUbIqysqMOuD70NKi/xA/Sq8jlzk0yiiiiiiv/Z',
);

/** Where the frame header (SOF0 to SOF15, without DHT, JPG and DAC) of a JPEG starts: the index of its 0xFF. */
function frameHeader(jpeg: Uint8Array): number {
  let at = 2;
  while (at + 3 < jpeg.length) {
    const marker = jpeg[at + 1]!;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return at;
    at += 2 + ((jpeg[at + 2]! << 8) | jpeg[at + 3]!);
  }
  throw new Error('no frame header');
}

/** `jpeg` with its frame header saying `width` x `height` (the image data is left as it is: only headers are read). */
export function jpegSaying(jpeg: Uint8Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(jpeg);
  const at = frameHeader(out);
  out.set([height >> 8, height & 0xff, width >> 8, width & 0xff], at + 5);
  return out;
}

/** `jpeg` with `segment` (a whole marker segment, or any bytes) put in right after the start-of-image marker. */
export function jpegWith(jpeg: Uint8Array, segment: Uint8Array): Uint8Array {
  return new Uint8Array([...jpeg.subarray(0, 2), ...segment, ...jpeg.subarray(2)]);
}

/** An APP1 (EXIF) segment whose payload is `thumbnail`, a whole JPEG with its own frame header, as cameras embed one. */
export function exifWithThumbnail(thumbnail: Uint8Array): Uint8Array {
  const payload = [...Buffer.from('Exif\0\0'), ...thumbnail];
  const length = payload.length + 2;
  return new Uint8Array([0xff, 0xe1, length >> 8, length & 0xff, ...payload]);
}

/** `jpeg` cut right before its frame header, then ended: a file whose size cannot be read. */
export function jpegWithoutFrame(jpeg: Uint8Array): Uint8Array {
  return new Uint8Array([...jpeg.subarray(0, frameHeader(jpeg)), 0xff, 0xd9]);
}

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const body = new Uint8Array([...Buffer.from(type, 'latin1'), ...data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  out.set(body, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

/**
 * A valid 8-bit RGB PNG of `width` x `height`: one flat colour by default (a few kilobytes whatever
 * the size); with `noise`, pixels that do not compress, so the file is about width x height x 3 bytes.
 */
export function png(width: number, height: number, opts: { noise?: boolean } = {}): Uint8Array {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits, RGB, deflate, no filter, no interlace
  const row = 1 + width * 3;
  const raw = Buffer.alloc(row * height, 0x40);
  if (opts.noise) {
    // xorshift32: the same bytes every run, and nothing deflate can shorten.
    let x = 0x2545f491;
    for (let i = 0; i < raw.length; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      raw[i] = x & 0xff;
    }
  }
  for (let y = 0; y < height; y++) raw[y * row] = 0; // each scanline's filter type: none
  return new Uint8Array(
    Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw, { level: opts.noise ? 0 : 9 })), chunk('IEND', new Uint8Array())]),
  );
}
