import { test } from 'node:test';
import assert from 'node:assert/strict';
import { base32Decode, freshTotp, hotp, totp, totpRemainingMs, type TotpAlgorithm } from './totp.js';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(bytes: Buffer): string {
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(acc >>> bits) & 31];
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

const SEEDS: Record<TotpAlgorithm, string> = {
  SHA1: base32Encode(Buffer.from('12345678901234567890')),
  SHA256: base32Encode(Buffer.from('12345678901234567890123456789012')),
  SHA512: base32Encode(Buffer.from('1234567890123456789012345678901234567890123456789012345678901234')),
};

// RFC 6238 Appendix B.
const RFC6238: Array<[number, string, string, string]> = [
  [59, '94287082', '46119246', '90693936'],
  [1111111109, '07081804', '68084774', '25091201'],
  [1111111111, '14050471', '67062674', '99943326'],
  [1234567890, '89005924', '91819424', '93441116'],
  [2000000000, '69279037', '90698825', '38618901'],
  [20000000000, '65353130', '77737706', '47863826'],
];

test('RFC 6238 Appendix B vectors, all three algorithms, 8 digits', () => {
  assert.equal(SEEDS.SHA1, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  for (const [t, sha1, sha256, sha512] of RFC6238) {
    const now = () => t * 1000;
    assert.equal(totp(SEEDS.SHA1, { digits: 8, algorithm: 'SHA1', now }), sha1, `SHA1 @${t}`);
    assert.equal(totp(SEEDS.SHA256, { digits: 8, algorithm: 'SHA256', now }), sha256, `SHA256 @${t}`);
    assert.equal(totp(SEEDS.SHA512, { digits: 8, algorithm: 'SHA512', now }), sha512, `SHA512 @${t}`);
  }
});

test('RFC 4226 Appendix D HOTP vectors', () => {
  const expected = ['755224', '287082', '359152', '969429', '338314', '254676', '287922', '162583', '399871', '520489'];
  const key = Buffer.from('12345678901234567890');
  expected.forEach((code, counter) => assert.equal(hotp(key, counter), code, `counter ${counter}`));
});

test('6-digit default is the low 6 digits of the 8-digit code, and periods are 30 s', () => {
  assert.equal(totp(SEEDS.SHA1, { now: () => 59_000 }), '287082');
  assert.equal(totp(SEEDS.SHA1, { now: () => 30_000 }), totp(SEEDS.SHA1, { now: () => 59_999 }));
  assert.notEqual(totp(SEEDS.SHA1, { now: () => 59_999 }), totp(SEEDS.SHA1, { now: () => 60_000 }));
  assert.equal(totp(SEEDS.SHA1, { period: 60, now: () => 59_000 }), hotp(Buffer.from('12345678901234567890'), 0));
});

test('base32: spaces, lower case and padding are accepted', () => {
  const want = Buffer.from('12345678901234567890');
  assert.deepEqual(base32Decode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq'), want);
  assert.deepEqual(base32Decode('MZXW6==='), Buffer.from('foo'));
  assert.deepEqual(base32Decode('MZXW6'), Buffer.from('foo'));
  assert.deepEqual(base32Decode('MZXW6YTBOI======'), Buffer.from('foobar'));
  assert.deepEqual(base32Decode(''), Buffer.alloc(0));
});

test('base32: invalid characters, misplaced padding and impossible lengths are refused without echoing input', () => {
  for (const bad of ['MZXW1', 'MZXW8', 'MZ=XW6', 'MZXW6=A', 'M', 'MZX', 'MZXW6Y', 'MZXW6-']) {
    assert.throws(() => base32Decode(bad), (e: Error) => /invalid base32/.test(e.message) && !e.message.includes(bad), bad);
  }
  assert.throws(() => totp('SECRETSEED0'), (e: Error) => !e.message.includes('SECRETSEED0'));
  assert.throws(() => totp('  '), /empty/);
});

test('options are validated', () => {
  assert.throws(() => totp(SEEDS.SHA1, { digits: 5 }), RangeError);
  assert.throws(() => totp(SEEDS.SHA1, { digits: 9 }), RangeError);
  assert.throws(() => totp(SEEDS.SHA1, { period: 0 }), RangeError);
  assert.throws(() => totp(SEEDS.SHA1, { algorithm: 'MD5' as TotpAlgorithm }), RangeError);
});

test('freshTotp returns at once when enough of the period is left', async () => {
  let slept = 0;
  const code = await freshTotp(SEEDS.SHA1, { now: () => 31_000, sleep: async (ms) => { slept += ms; } });
  assert.equal(slept, 0);
  assert.equal(code, totp(SEEDS.SHA1, { now: () => 31_000 }));
  assert.equal(totpRemainingMs({ now: () => 31_000 }), 29_000);
});

test('freshTotp waits for the next period when fewer than minRemainingMs are left', async () => {
  let t = 56_000; // 4 s left in [30 s, 60 s)
  const sleeps: number[] = [];
  const code = await freshTotp(SEEDS.SHA1, {
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += ms;
    },
  });
  assert.deepEqual(sleeps, [4000]);
  assert.equal(code, totp(SEEDS.SHA1, { now: () => 60_000 }));
  assert.notEqual(code, totp(SEEDS.SHA1, { now: () => 56_000 }));
  // A custom threshold.
  sleeps.length = 0;
  t = 56_000;
  await freshTotp(SEEDS.SHA1, { now: () => t, minRemainingMs: 3000, sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(sleeps, []);
  await assert.rejects(freshTotp(SEEDS.SHA1, { minRemainingMs: 30_000 }), RangeError);
});

test('freshTotp re-checks after a sleep that ends just before the period boundary', async () => {
  let t = 56_000;
  const sleeps: number[] = [];
  const code = await freshTotp(SEEDS.SHA1, {
    now: () => t,
    sleep: async (ms) => {
      sleeps.push(ms);
      t += sleeps.length === 1 ? ms - 1 : ms; // the first timer fires 1 ms early
    },
  });
  assert.deepEqual(sleeps, [4000, 1]);
  assert.equal(t, 60_000);
  assert.equal(code, totp(SEEDS.SHA1, { now: () => 60_000 }));
  // Exactly minRemainingMs left is enough.
  sleeps.length = 0;
  t = 55_000;
  await freshTotp(SEEDS.SHA1, { now: () => t, sleep: async (ms) => void sleeps.push(ms) });
  assert.deepEqual(sleeps, []);
  // A clock that never moves does not loop forever.
  await assert.rejects(freshTotp(SEEDS.SHA1, { now: () => 59_000, sleep: async () => {} }), /did not reach the next TOTP period/);
});

test('totpRemainingMs validates now like totp', () => {
  assert.equal(totpRemainingMs({ now: () => 0 }), 30_000);
  assert.equal(totpRemainingMs({ now: () => 29_999, period: 30 }), 1);
  for (const now of [-1, NaN, Infinity]) assert.throws(() => totpRemainingMs({ now: () => now }), RangeError);
});

test('freshTotp honours AbortSignal, before and during the wait', async () => {
  const ac = new AbortController();
  ac.abort(new Error('stop'));
  await assert.rejects(freshTotp(SEEDS.SHA1, { signal: ac.signal }), /stop/);
  const ac2 = new AbortController();
  const p = freshTotp(SEEDS.SHA1, { now: () => 59_000, signal: ac2.signal }); // real sleep of 1 s
  ac2.abort(new Error('cancelled'));
  await assert.rejects(p, /cancelled/);
});
