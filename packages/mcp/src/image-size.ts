/**
 * A screenshot's type and pixel size, read from its header alone (no decoder, no dependency).
 *
 * The size matters to whoever aims by the image: `act_on_device` takes points in `screen` units (the
 * observation's `screen`, the units of the element bounds), and a screenshot is rarely that size.
 * The Android driver scales it down, and the iOS driver reports `screen` in points while its
 * screenshot is in device pixels. A position read off the image must be multiplied by `imageScale`
 * before it is tapped. Neither factor is written down here: it is computed from the two sizes of
 * each observation.
 */

/** The largest width or height taken as real: beyond it the header is treated as unreadable. */
export const MAX_IMAGE_SIDE = 100_000;

export interface ImageSize {
  width: number;
  height: number;
}

/** PNG or JPEG by the first bytes, else undefined. */
export function imageType(data: Uint8Array): 'image/png' | 'image/jpeg' | undefined {
  if (data.length >= 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  return undefined;
}

const u16 = (data: Uint8Array, at: number): number => (data[at]! << 8) | data[at + 1]!;
const u32 = (data: Uint8Array, at: number): number => data[at]! * 0x1000000 + ((data[at + 1]! << 16) | (data[at + 2]! << 8) | data[at + 3]!);

const sane = (width: number, height: number): ImageSize | undefined =>
  width > 0 && height > 0 && width <= MAX_IMAGE_SIDE && height <= MAX_IMAGE_SIDE ? { width, height } : undefined;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const IHDR = [0x49, 0x48, 0x44, 0x52];

/** A PNG's size: its first chunk must be IHDR, which starts with the width and height. */
function pngSize(data: Uint8Array): ImageSize | undefined {
  if (data.length < 24) return undefined;
  if (!PNG_SIGNATURE.every((byte, i) => data[i] === byte)) return undefined;
  if (!IHDR.every((byte, i) => data[12 + i] === byte)) return undefined;
  return sane(u32(data, 16), u32(data, 20));
}

/**
 * A JPEG's size: the frame header (SOF0 to SOF15: baseline, extended, progressive, lossless and
 * their arithmetic-coded forms; not DHT 0xC4, JPG 0xC8 or DAC 0xCC, which share the range). Every
 * segment before it is skipped by its length (an EXIF block with a thumbnail has its own frame
 * headers inside, never read here). Undefined when the scan starts (SOS) or the image ends before a
 * frame header, or a length points outside the data.
 */
function jpegSize(data: Uint8Array): ImageSize | undefined {
  let at = 2;
  while (at + 1 < data.length) {
    if (data[at] !== 0xff) return undefined;
    // Fill bytes: any number of 0xFF may precede a marker.
    while (at + 1 < data.length && data[at + 1] === 0xff) at++;
    const marker = data[at + 1];
    if (marker === undefined) return undefined;
    at += 2;
    // 0xFF00 is a stuffed byte of scan data, never a marker here.
    if (marker === 0x00) return undefined;
    // Markers with no segment: TEM, RST0 to RST7, SOI.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    // End of image, or the scan: no frame header came first.
    if (marker === 0xd9 || marker === 0xda) return undefined;
    if (at + 1 >= data.length) return undefined;
    const length = u16(data, at);
    if (length < 2 || at + length > data.length) return undefined;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      // Length (2), sample precision (1), height (2), width (2).
      if (length < 7) return undefined;
      return sane(u16(data, at + 5), u16(data, at + 3));
    }
    at += length;
  }
  return undefined;
}

/** The pixel size of a PNG or JPEG, or undefined when its header cannot be read (the size is then left out, never guessed). */
export function imageSize(data: Uint8Array): ImageSize | undefined {
  const type = imageType(data);
  return type === 'image/png' ? pngSize(data) : type === 'image/jpeg' ? jpegSize(data) : undefined;
}

/** How far the two axes' factors may differ and still be one scale (rounding of a scaled bitmap is far below it). */
export const MAX_SCALE_SKEW = 0.01;

/**
 * The factor that turns a position in image pixels into `screen` units (both axes): screen size
 * over image size, to 4 decimals. Undefined when either size is unknown, or the two axes disagree
 * by more than MAX_SCALE_SKEW (an image that is not the whole screen at one scale, such as one
 * taken in the other orientation): then no factor would be right.
 */
export function imageScale(screen: ImageSize | null | undefined, image: ImageSize | undefined): number | undefined {
  if (!screen || !image || !(screen.width > 0) || !(screen.height > 0)) return undefined;
  const x = screen.width / image.width;
  const y = screen.height / image.height;
  if (Math.abs(x - y) > MAX_SCALE_SKEW * Math.max(x, y)) return undefined;
  return Math.round(((x + y) / 2) * 10_000) / 10_000;
}
