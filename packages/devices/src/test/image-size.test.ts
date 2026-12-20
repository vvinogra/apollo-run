import { test } from 'node:test';
import assert from 'node:assert/strict';
import { imageSize } from './image-size.js';

const be16 = (n: number): number[] => [(n >> 8) & 0xff, n & 0xff];
const be32 = (n: number): number[] => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];

/** A JPEG segment: marker, its two length bytes (which count themselves) and the payload. */
const segment = (marker: number, payload: number[]): number[] => [0xff, marker, ...be16(payload.length + 2), ...payload];
const frame = (marker: number, width: number, height: number): number[] => segment(marker, [8, ...be16(height), ...be16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
const jpeg = (...parts: number[][]): Uint8Array => Uint8Array.from([0xff, 0xd8, ...parts.flat()]);
const png = (width: number, height: number): Uint8Array =>
  Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...be32(13), 0x49, 0x48, 0x44, 0x52, ...be32(width), ...be32(height), 8, 2, 0, 0, 0]);

test('imageSize: a PNG gives its IHDR size', () => {
  assert.deepEqual(imageSize(png(1179, 2556)), { type: 'png', width: 1179, height: 2556 });
  // Sizes that need all four bytes are not read as negative numbers.
  assert.deepEqual(imageSize(png(0x80000001, 3)), { type: 'png', width: 0x80000001, height: 3 });
});

test('imageSize: a JPEG gives the size of its frame header, past the segments before it', () => {
  const app0 = segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const quant = segment(0xdb, new Array<number>(65).fill(1));
  assert.deepEqual(imageSize(jpeg(app0, quant, frame(0xc0, 723, 1568))), { type: 'jpeg', width: 723, height: 1568 });
  // Progressive frames (SOF2) carry the size the same way.
  assert.deepEqual(imageSize(jpeg(app0, frame(0xc2, 756, 1680))), { type: 'jpeg', width: 756, height: 1680 });
});

test('imageSize: a Huffman table is not a frame header, and fill bytes before a marker are skipped', () => {
  // DHT is marker C4, inside the SOF range: its payload must not be read as a size.
  const huffman = segment(0xc4, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.deepEqual(imageSize(jpeg(huffman, [0xff, 0xff], frame(0xc0, 393, 852))), { type: 'jpeg', width: 393, height: 852 });
});

test('imageSize: undefined for other bytes and for an image cut before its size', () => {
  assert.equal(imageSize(new Uint8Array(0)), undefined);
  assert.equal(imageSize(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0])), undefined);
  assert.equal(imageSize(png(10, 10).subarray(0, 20)), undefined);
  assert.equal(imageSize(jpeg(segment(0xe0, [1, 2, 3]))), undefined);
  assert.equal(imageSize(jpeg(frame(0xc0, 10, 10)).subarray(0, 8)), undefined);
  // The scan starts before any frame header: not a readable JPEG.
  assert.equal(imageSize(jpeg(segment(0xda, [1, 2, 3]), frame(0xc0, 10, 10))), undefined);
});
