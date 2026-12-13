import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRedactor } from '@appolo/security';
import type { Har, HarEntry } from './har.js';
import { createSecretScrubber, redactHar, writeRedactedHar } from './redact.js';
import { summarizeHar } from './summary.js';

function entry(over: { request?: Partial<HarEntry['request']>; response?: Partial<HarEntry['response']>; time?: number } = {}): HarEntry {
  return {
    startedDateTime: '2026-12-13T00:00:00.000Z',
    time: over.time ?? 10,
    request: { method: 'GET', url: 'http://example.test/api', httpVersion: 'HTTP/1.1', headers: [], cookies: [], queryString: [], headersSize: -1, bodySize: 0, ...over.request },
    response: { status: 200, statusText: 'OK', httpVersion: 'HTTP/1.1', headers: [], cookies: [], content: { size: 0, mimeType: 'text/plain', text: '' }, redirectURL: '', headersSize: -1, bodySize: 0, ...over.response },
  };
}

function har(...entries: HarEntry[]): Har {
  return { log: { version: '1.2', creator: { name: 'mitmproxy', version: '10.1.5' }, entries } };
}

function only(h: Har): HarEntry {
  const e = h.log.entries[0];
  assert.ok(e);
  return e;
}

const API_KEY = { name: 'api_key', value: 'k3y/with spaces&+=' };
const OTP = { name: 'otp_code', value: '482913' };

test('Authorization: Bearer is masked, other headers kept; input is not mutated', () => {
  const input = har(entry({ request: { headers: [{ name: 'Authorization', value: 'Bearer abc' }, { name: 'Accept', value: 'application/json' }] } }));
  const out = redactHar(input);
  assert.deepEqual(only(out).request.headers, [{ name: 'Authorization', value: '***' }, { name: 'Accept', value: 'application/json' }]);
  assert.equal(only(input).request.headers?.[0]?.value, 'Bearer abc');
});

test('cookie, set-cookie, proxy-authorization, x-api-key and configured headers are masked in both directions', () => {
  const out = only(redactHar(har(entry({
    request: { headers: [{ name: 'Cookie', value: 'sid=s1' }, { name: 'proxy-authorization', value: 'Basic dTpw' }, { name: 'X-API-Key', value: 'k' }, { name: 'X-Session', value: 'abc' }] },
    response: { headers: [{ name: 'Set-Cookie', value: 'sid=s2; HttpOnly' }, { name: 'x-session', value: 'def' }, { name: 'Content-Type', value: 'text/plain' }] },
  })), { maskHeaders: ['X-Session'] }));
  assert.deepEqual(out.request.headers?.map((h) => h.value), ['***', '***', '***', '***']);
  assert.deepEqual(out.response.headers?.map((h) => h.value), ['***', '***', 'text/plain']);
});

test('cookies arrays have every value masked', () => {
  const out = only(redactHar(har(entry({
    request: { cookies: [{ name: 'sid', value: 's1' }] },
    response: { cookies: [{ name: 'sid', value: 's2', httpOnly: true }, { name: 'theme', value: 'dark' }] },
  }))));
  assert.deepEqual(out.request.cookies, [{ name: 'sid', value: '***' }]);
  assert.deepEqual(out.response.cookies?.map((c) => [c.name, c.value, c.httpOnly]), [['sid', '***', true], ['theme', '***', undefined]]);
});

test('a secret in the query string becomes its placeholder, plain and URL-encoded', () => {
  const enc = encodeURIComponent(API_KEY.value);
  const out = only(redactHar(har(entry({
    request: {
      url: `http://example.test/api?key=${enc}&raw=482913&q=ok`,
      queryString: [{ name: 'key', value: API_KEY.value }, { name: 'raw', value: OTP.value }, { name: 'q', value: 'ok' }],
    },
  })), { secrets: [API_KEY, OTP] }));
  assert.equal(out.request.url, 'http://example.test/api?key=${secrets.api_key}&raw=${secrets.otp_code}&q=ok');
  assert.deepEqual(out.request.queryString?.map((q) => q.value), ['${secrets.api_key}', '${secrets.otp_code}', 'ok']);
});

test('form-encoded secrets (+ for space) are replaced too', () => {
  const form = new URLSearchParams([['k', API_KEY.value]]).toString();
  const out = only(redactHar(har(entry({ request: { method: 'POST', postData: { mimeType: 'application/x-www-form-urlencoded', text: form } } })), { secrets: [API_KEY] }));
  assert.equal(out.request.postData?.text, 'k=${secrets.api_key}');
});

test('a JSON-escaped secret in a body is replaced; a TOTP code in a request body is redacted', () => {
  const secret = { name: 'pw', value: 'p"a\\ss/word' };
  const body = JSON.stringify({ user: 'u', note: `my ${secret.value}`, code: OTP.value });
  const out = only(redactHar(har(entry({
    request: { method: 'POST', postData: { mimeType: 'application/json', text: body } },
    response: { content: { size: 0, mimeType: 'application/json', text: JSON.stringify({ echo: secret.value }) } },
  })), { secrets: [secret, OTP] }));
  const text = out.request.postData?.text ?? '';
  assert.doesNotMatch(text, /482913/);
  assert.ok(!text.includes(JSON.stringify(secret.value).slice(1, -1)));
  assert.deepEqual(JSON.parse(text), { user: 'u', note: 'my ${secrets.pw}', code: '${secrets.otp_code}' });
  assert.deepEqual(JSON.parse(out.response.content?.text ?? ''), { echo: '${secrets.pw}' });
});

test('secret values are scrubbed from header values, redirect URLs and any other string', () => {
  const out = only(redactHar(har(entry({
    request: { headers: [{ name: 'X-Trace', value: `t-${OTP.value}` }], comment: `otp ${OTP.value}` },
    response: { status: 302, redirectURL: `http://example.test/next?c=${OTP.value}`, headers: [{ name: 'Location', value: `/next?c=${OTP.value}` }] },
  })), { secrets: [OTP] }));
  assert.equal(out.request.headers?.[0]?.value, 't-${secrets.otp_code}');
  assert.equal(out.request.comment, 'otp ${secrets.otp_code}');
  assert.equal(out.response.redirectURL, 'http://example.test/next?c=${secrets.otp_code}');
  assert.equal(out.response.headers?.[0]?.value, '/next?c=${secrets.otp_code}');
});

test('token keys are masked in JSON bodies, nested and in any case', () => {
  const response = {
    access_token: 'xyz',
    data: { Refresh_Token: 'r1', list: [{ id_token: 'i1', keep: 1 }, { OTP: 123456 }] },
    user: { name: 'n', password: { hash: 'h' } },
    client_secret: 's',
    custom_key: 'c',
  };
  const out = only(redactHar(har(entry({
    request: { method: 'POST', postData: { mimeType: 'application/json; charset=utf-8', text: JSON.stringify({ password: 'pw', nested: { otp: '000111' } }) } },
    response: { content: { size: 0, mimeType: 'application/json', text: JSON.stringify(response) } },
  })), { maskJsonKeys: ['Custom_Key'] }));
  assert.deepEqual(JSON.parse(out.request.postData?.text ?? ''), { password: '***', nested: { otp: '***' } });
  assert.deepEqual(JSON.parse(out.response.content?.text ?? ''), {
    access_token: '***',
    data: { Refresh_Token: '***', list: [{ id_token: '***', keep: 1 }, { OTP: '***' }] },
    user: { name: 'n', password: '***' },
    client_secret: '***',
    custom_key: '***',
  });
});

test('token keys are masked in JSON that does not parse, form bodies, params, query strings and fragments', () => {
  const out = only(redactHar(har(entry({
    request: {
      method: 'POST',
      url: 'http://example.test/cb?access_token=a1&state=s#id_token=t1&x=1',
      queryString: [{ name: 'access_token', value: 'a1' }, { name: 'state', value: 's' }],
      postData: { mimeType: 'application/x-www-form-urlencoded', text: 'grant_type=password&password=pw&client_secret=cs', params: [{ name: 'password', value: 'pw' }, { name: 'grant_type', value: 'password' }] },
    },
    response: { content: { size: 0, mimeType: 'application/json', text: '{"access_token": "xyz", "otp": 12, "note": "cut' } },
  }))));
  assert.equal(out.request.url, 'http://example.test/cb?access_token=***&state=s#id_token=***&x=1');
  assert.deepEqual(out.request.queryString?.map((q) => q.value), ['***', 's']);
  assert.equal(out.request.postData?.text, 'grant_type=password&password=***&client_secret=***');
  assert.deepEqual(out.request.postData?.params?.map((p) => p.value), ['***', 'password']);
  assert.equal(out.response.content?.text, '{"access_token": "***", "otp": "***", "note": "cut');
});

test('bodies over maxBodyBytes are cut with a note; smaller ones are kept whole', () => {
  const big = 'a'.repeat(70_000);
  const out = only(redactHar(har(entry({
    request: { method: 'POST', postData: { mimeType: 'text/plain', text: 'é'.repeat(10) } },
    response: { content: { size: big.length, mimeType: 'text/plain', text: big } },
  })), { maxBodyBytes: 65_536 }));
  assert.equal(out.response.content?.text?.length, 65_536);
  assert.match(out.response.content?.comment ?? '', /body cut from 70000 to 65536 bytes/);
  assert.equal(out.request.postData?.text, 'é'.repeat(10));
  assert.equal(out.request.postData?.comment, undefined);

  // A multi-byte character is never split.
  const small = only(redactHar(har(entry({ request: { method: 'POST', postData: { mimeType: 'text/plain', text: 'é'.repeat(10) } } })), { maxBodyBytes: 5 }));
  assert.equal(small.request.postData?.text, 'éé');
  assert.match(small.request.postData?.comment ?? '', /cut from 20 to 4 bytes/);
});

test('a secret is replaced before a body is cut, so no prefix of it survives the cut', () => {
  const secret = { name: 'tok', value: 'SECRETSECRETSECRET' };
  const out = only(redactHar(har(entry({ response: { content: { size: 0, mimeType: 'text/plain', text: `${'x'.repeat(10)}${secret.value}` } } })), { secrets: [secret], maxBodyBytes: 15 }));
  assert.doesNotMatch(out.response.content?.text ?? '', /SECRET/);
});

test('base64 and binary bodies are dropped with a note', () => {
  const out = only(redactHar(har(entry({
    request: { method: 'POST', postData: { mimeType: 'application/octet-stream', text: '\u0000\u0001binary' } },
    response: { content: { size: 4, mimeType: 'image/png', encoding: 'base64', text: 'iVBORw0K' } },
  }))));
  assert.equal(out.request.postData?.text, undefined);
  assert.match(out.request.postData?.comment ?? '', /binary body \(application\/octet-stream, 8 bytes\) dropped/);
  assert.equal(out.response.content?.text, undefined);
  assert.equal(out.response.content?.encoding, undefined);
  assert.match(out.response.content?.comment ?? '', /binary body \(image\/png\) dropped/);

  const textB64 = only(redactHar(har(entry({ response: { content: { size: 4, mimeType: 'application/json', encoding: 'base64', text: 'e30=' } } }))));
  assert.equal(textB64.response.content?.text, undefined, 'base64 is dropped even for a text type');
});

test('the extra scrub function runs on every string after the secret placeholders', () => {
  const scrub = createRedactor(['internal-host-name']);
  const out = only(redactHar(har(entry({ request: { url: 'http://internal-host-name/api?o=482913' } })), { secrets: [OTP], scrub }));
  assert.equal(out.request.url, 'http://***/api?o=${secrets.otp_code}');
});

test('createSecretScrubber: longest first, short values ignored', () => {
  const s = createSecretScrubber([{ name: 'a', value: 'abcdef' }, { name: 'b', value: 'abcdefgh' }, { name: 'tiny', value: 'ab' }]);
  assert.equal(s('x abcdefgh y abcdef z ab'), 'x ${secrets.b} y ${secrets.a} z ab');
});

test('redactHar rejects something that is not a HAR', () => {
  assert.throws(() => redactHar({} as Har), /not a HAR/);
});

test('writeRedactedHar writes 0600, deletes the raw file, and deletes it on failure too', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'appolo-har-'));
  try {
    const raw = path.join(dir, 'raw.har');
    writeFileSync(raw, JSON.stringify(har(entry({ request: { headers: [{ name: 'authorization', value: 'Bearer abc' }] } }))));
    const out = path.join(dir, 'network.har');
    writeRedactedHar(raw, out, { secrets: [OTP] });
    assert.equal(existsSync(raw), false);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.doesNotMatch(readFileSync(out, 'utf8'), /Bearer abc/);

    writeFileSync(raw, 'not json');
    assert.throws(() => writeRedactedHar(raw, path.join(dir, 'other.har')));
    assert.equal(existsSync(raw), false);
    assert.equal(existsSync(path.join(dir, 'other.har')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('summarizeHar: total, failures (>= 400 or 0), five slowest, count per host', () => {
  const h = har(
    entry({ time: 50, request: { url: 'https://api.test/a' }, response: { status: 200 } }),
    entry({ time: 900, request: { method: 'POST', url: 'https://api.test/b' }, response: { status: 500 } }),
    entry({ time: 10, request: { url: 'https://cdn.test:8443/c' }, response: { status: 404 } }),
    entry({ time: 300, request: { url: 'http://api.test/d' }, response: { status: 0 } }),
    entry({ time: 70, request: { url: 'https://api.test/e' }, response: { status: 302 } }),
    entry({ time: 70, request: { url: 'https://cdn.test:8443/f' }, response: { status: 204 } }),
    entry({ time: 1, request: { url: 'not a url' }, response: { status: 200 } }),
  );
  const s = summarizeHar(h);
  assert.equal(s.total, 7);
  assert.equal(s.failed, 3);
  assert.deepEqual(s.slowest, [
    { method: 'POST', url: 'https://api.test/b', status: 500, timeMs: 900 },
    { method: 'GET', url: 'http://api.test/d', status: 0, timeMs: 300 },
    { method: 'GET', url: 'https://api.test/e', status: 302, timeMs: 70 },
    { method: 'GET', url: 'https://cdn.test:8443/f', status: 204, timeMs: 70 },
    { method: 'GET', url: 'https://api.test/a', status: 200, timeMs: 50 },
  ]);
  assert.deepEqual(s.byHost, { 'api.test': 4, 'cdn.test:8443': 2, '(invalid url)': 1 });
  assert.deepEqual(summarizeHar(har()), { total: 0, failed: 0, slowest: [], byHost: {} });
});
