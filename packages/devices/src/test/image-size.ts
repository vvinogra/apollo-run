/**
 * Test helper: the pixel size of a screenshot, read from its PNG or JPEG header (no decoding).
 * The on-device tests use it to check what size the drivers really send.
 */

export interface ImageSize { type: 'png' | 'jpeg'; width: number; height: number }

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR = [0x49, 0x48, 0x44, 0x52];

const u16 = (b: Uint8Array, at: number): number => (b[at]! << 8) | b[at + 1]!;
const u32 = (b: Uint8Array, at: number): number => b[at]! * 0x1000000 + ((b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!);
const startsWith = (b: Uint8Array, at: number, magic: readonly number[]): boolean =>
  b.length >= at + magic.length && magic.every((v, i) => b[at + i] === v);

/**
 * The size of a PNG (its IHDR chunk) or a JPEG (its first frame header), in pixels as stored.
 * Undefined when the bytes are neither, or end before the size. An EXIF orientation is not applied
 * (the drivers write none).
 */
export function imageSize(bytes: Uint8Array): ImageSize | undefined {
  if (startsWith(bytes, 0, PNG_SIGNATURE)) {
    if (!startsWith(bytes, 12, IHDR) || bytes.length < 24) return undefined;
    return { type: 'png', width: u32(bytes, 16), height: u32(bytes, 20) };
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let at = 2;
  while (at + 1 < bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1]!;
    if (marker === 0xff) { at++; continue; } // fill byte before a marker
    at += 2;
    // Markers that stand alone: TEM, RSTn, SOI. The frame header always comes before the scan (SOS) and the end (EOI).
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (marker === 0xda || marker === 0xd9) return undefined;
    if (at + 2 > bytes.length) return undefined;
    const length = u16(bytes, at);
    if (length < 2) return undefined;
    // SOF0-SOF15, without DHT (C4), JPG (C8) and DAC (CC): length, precision, height, width.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (at + 7 > bytes.length) return undefined;
      return { type: 'jpeg', width: u16(bytes, at + 5), height: u16(bytes, at + 3) };
    }
    at += length;
  }
  return undefined;
}

/**
 * Longest edge, in pixels, of a screenshot the iOS driver sends: `ScreenshotSize.maxLongEdge` in
 * drivers/ios/apollo-ios-test/ScreenshotScaling.swift (ios-screenshot-size.test.ts checks they agree).
 */
export const IOS_SCREENSHOT_MAX_LONG_EDGE = 1568;

/**
 * The iOS driver's size rule (`ScreenshotSize.scaled` in the same Swift file), so a test can say
 * what the driver must send for a screen of `width` x `height` pixels: as it is when its long edge
 * is at most 1568, else scaled to a long edge of 1568 with the other edge rounded to the nearest
 * pixel (a half rounds up).
 */
export function iosScreenshotSize(width: number, height: number): { width: number; height: number } {
  const longEdge = Math.max(width, height);
  if (!(width > 0 && height > 0) || longEdge <= IOS_SCREENSHOT_MAX_LONG_EDGE) return { width, height };
  const scale = (edge: number): number => Math.max(1, Math.floor((2 * edge * IOS_SCREENSHOT_MAX_LONG_EDGE + longEdge) / (2 * longEdge)));
  return { width: scale(width), height: scale(height) };
}
