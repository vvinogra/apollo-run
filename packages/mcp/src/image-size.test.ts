// The pixel size of a screenshot from its header, and the factor from image pixels to screen units.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { imageScale, imageSize, imageType, MAX_IMAGE_SIDE } from './image-size.js';
import { BASELINE_JPEG, exifWithThumbnail, GRAY_JPEG, JPEG_SIZE, jpegSaying, jpegWith, jpegWithoutFrame, png, PROGRESSIVE_JPEG } from './test-support/images.js';

test('image size: real JPEGs, baseline, progressive and greyscale', () => {
  for (const [name, jpeg, marker] of [['baseline', BASELINE_JPEG, 0xc0], ['progressive', PROGRESSIVE_JPEG, 0xc2], ['greyscale', GRAY_JPEG, 0xc0]] as const) {
    assert.equal(imageType(jpeg), 'image/jpeg', name);
    assert.deepEqual(imageSize(jpeg), JPEG_SIZE, name);
    // The fixture is what its name says: its frame header is that marker.
    assert.ok(jpeg.some((byte, i) => byte === 0xff && jpeg[i + 1] === marker && jpeg[i + 4] === 8), `${name} has a 0x${marker.toString(16)} frame header`);
  }
  // A progressive JPEG has several scans; the frame header is read before the first.
  assert.ok(PROGRESSIVE_JPEG.filter((byte, i) => byte === 0xff && PROGRESSIVE_JPEG[i + 1] === 0xda).length > 1);
});

test('image size: the frame header\'s own size, whatever it says and whatever comes before it', () => {
  // An Android screenshot at 0.7 of a 1080x2400 screen, an iPhone's at 3x of 393x852 points.
  assert.deepEqual(imageSize(jpegSaying(BASELINE_JPEG, 756, 1680)), { width: 756, height: 1680 });
  assert.deepEqual(imageSize(jpegSaying(PROGRESSIVE_JPEG, 1179, 2556)), { width: 1179, height: 2556 });
  // An EXIF block with a thumbnail holds a whole JPEG with its own frame header: skipped by its length.
  const withThumbnail = jpegWith(jpegSaying(BASELINE_JPEG, 756, 1680), exifWithThumbnail(GRAY_JPEG));
  assert.deepEqual(imageSize(withThumbnail), { width: 756, height: 1680 });
  // Fill bytes before a marker, and a comment segment.
  const padded = jpegWith(BASELINE_JPEG, new Uint8Array([0xff, 0xff, 0xff, 0xfe, 0x00, 0x05, 0x61, 0x62, 0x63]));
  assert.deepEqual(imageSize(padded), JPEG_SIZE);
});

test('image size: real PNGs of any size', () => {
  for (const [width, height] of [[1, 1], [756, 1680], [1179, 2556], [2400, 1080]] as const) {
    const image = png(width, height);
    assert.equal(imageType(image), 'image/png');
    assert.deepEqual(imageSize(image), { width, height });
  }
});

test('image size: what cannot be read has no size (never a guess)', () => {
  const none: [string, Uint8Array][] = [
    ['empty', new Uint8Array()],
    ['not an image', new Uint8Array(Buffer.from('<html>'))],
    ['a PNG signature alone', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    ['the first four PNG bytes and a digest (the fake driver\'s screenshot)', new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8])],
    ['a PNG cut inside IHDR', png(10, 10).subarray(0, 20)],
    ['a PNG whose first chunk is not IHDR', (() => { const p = png(10, 10); p[12] = 0x74; return p; })()],
    ['a PNG 0 wide', (() => { const p = png(10, 10); p.set([0, 0, 0, 0], 16); return p; })()],
    ['a PNG wider than any screen', (() => { const p = png(10, 10); p.set([0x7f, 0xff, 0xff, 0xff], 16); return p; })()],
    ['a JPEG start alone', new Uint8Array([0xff, 0xd8, 0xff])],
    ['a JPEG with no frame header', jpegWithoutFrame(BASELINE_JPEG)],
    ['a JPEG cut inside its frame header', BASELINE_JPEG.subarray(0, BASELINE_JPEG.findIndex((byte, i) => byte === 0xff && BASELINE_JPEG[i + 1] === 0xc0) + 6)],
    ['a JPEG whose segment length points past the end', jpegWith(BASELINE_JPEG, new Uint8Array([0xff, 0xe1, 0xff, 0xff]))],
    ['a JPEG with a segment length under 2', jpegWith(BASELINE_JPEG, new Uint8Array([0xff, 0xe1, 0x00, 0x01]))],
    ['a JPEG with bytes that are no marker', jpegWith(BASELINE_JPEG, new Uint8Array([0x12, 0x34]))],
    ['a JPEG 0 high (its height comes in a later segment)', jpegSaying(BASELINE_JPEG, 48, 0)],
  ];
  for (const [name, data] of none) assert.equal(imageSize(data), undefined, name);
  assert.ok(MAX_IMAGE_SIDE >= 16_384);
  // The type is still told by the first bytes: such an image is sent, without a size.
  assert.equal(imageType(none[3]![1]), 'image/png');
  assert.equal(imageType(none[9]![1]), 'image/jpeg');
  assert.equal(imageType(none[1]![1]), undefined);
});

test('image scale: image pixels times it are screen units; none when a size is unknown or the image is not the screen at one scale', () => {
  // Android: the driver scales the screenshot down; the factor is whatever the two sizes say.
  assert.equal(imageScale({ width: 1080, height: 2400 }, { width: 756, height: 1680 }), 1.4286);
  assert.equal(imageScale({ width: 1080, height: 2400 }, { width: 540, height: 1200 }), 2);
  assert.equal(imageScale({ width: 1080, height: 2400 }, { width: 1080, height: 2400 }), 1);
  // iOS: the screen is in points, the screenshot in device pixels (3x, 2x, or anything else).
  assert.equal(imageScale({ width: 393, height: 852 }, { width: 1179, height: 2556 }), 0.3333);
  assert.equal(imageScale({ width: 375, height: 667 }, { width: 750, height: 1334 }), 0.5);
  assert.equal(imageScale({ width: 393, height: 852 }, { width: 393, height: 852 }), 1);
  // An iPhone 16 as its driver sends it: XCTest's capture is 1178 (not 1179) wide, and a capture scaled to 1568 on its long
  // edge has a short edge rounded to a whole pixel. The two axes then differ a little (0.54357 and 0.54337): the factor is
  // their mean, and a position anywhere in the image still lands within a point of where it is on the screen.
  assert.equal(imageScale({ width: 393, height: 852 }, { width: 1178, height: 2556 }), 0.3335);
  const iphone = imageScale({ width: 393, height: 852 }, { width: 723, height: 1568 })!;
  assert.equal(iphone, 0.5435);
  assert.ok(Math.abs(723 * iphone - 393) < 0.5 && Math.abs(1568 * iphone - 852) < 0.5);
  // Rounding of a scaled bitmap (1081 x 0.7 = 756.7) is not a different scale.
  assert.equal(imageScale({ width: 1081, height: 2401 }, { width: 757, height: 1681 }), 1.4282);
  // A position read off the image lands where the element is: the centre of a 756x1680 image is the centre of the screen.
  const scale = imageScale({ width: 1080, height: 2400 }, { width: 756, height: 1680 })!;
  assert.ok(Math.abs(378 * scale - 540) < 1 && Math.abs(840 * scale - 1200) < 1);
  // No factor is right for an image in the other orientation, or with other proportions.
  assert.equal(imageScale({ width: 1080, height: 2400 }, { width: 1680, height: 756 }), undefined);
  assert.equal(imageScale({ width: 1080, height: 2400 }, { width: 756, height: 1500 }), undefined);
  assert.equal(imageScale(null, { width: 756, height: 1680 }), undefined);
  assert.equal(imageScale({ width: 1080, height: 2400 }, undefined), undefined);
  assert.equal(imageScale({ width: 0, height: 0 }, { width: 756, height: 1680 }), undefined);
});
