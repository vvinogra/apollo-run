import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRedactor } from '@apollo-run/security';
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
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-har-'));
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

test('keys matching the token/secret pattern are masked in any case, camelCase included; OAuth code is kept', () => {
  const body = { accessToken: 'a', refreshToken: 'r', idToken: 'i', token: 't', session_token: 's', apiKey: 'k', 'api-key': 'k2', client_secret: 'c', passwd: 'p', userOtp: 1, code: 'E42', keep: 'v' };
  const out = only(redactHar(har(entry({
    request: {
      method: 'POST',
      url: 'http://example.test/cb?sessionId=abc&code=xyz&page=2#accessToken=a1&state=s',
      queryString: [{ name: 'apiKey', value: 'k' }, { name: 'code', value: 'xyz' }],
      postData: { mimeType: 'application/json', text: JSON.stringify(body) },
    },
  }))));
  assert.equal(out.request.url, 'http://example.test/cb?sessionId=***&code=xyz&page=2#accessToken=***&state=s');
  assert.deepEqual(out.request.queryString?.map((q) => q.value), ['***', 'xyz']);
  const parsed = JSON.parse(out.request.postData?.text ?? '') as Record<string, unknown>;
  for (const k of Object.keys(body)) assert.equal(parsed[k], k === 'code' ? 'E42' : k === 'keep' ? 'v' : '***', k);
});

test('a URL fragment from the OAuth implicit flow (#access_token=) is masked', () => {
  const out = only(redactHar(har(entry({
    request: { url: 'http://example.test/cb#access_token=tok1&token_type=bearer&expires_in=3600' },
    response: { status: 302, redirectURL: 'app://cb#access_token=tok2&expires_in=1', headers: [{ name: 'Location', value: 'app://cb#access_token=tok2' }] },
  }))));
  assert.equal(out.request.url, 'http://example.test/cb#access_token=***&token_type=***&expires_in=3600');
  assert.equal(out.response.redirectURL, 'app://cb#access_token=***&expires_in=1');
  assert.equal(out.response.headers?.[0]?.value, 'app://cb#access_token=***');
});

test('headers matching the auth/token/session/csrf pattern are masked, plus cloud key headers', () => {
  const names = ['X-Auth-Token', 'X-CSRF-Token', 'X-XSRF-TOKEN', 'X-Session-Id', 'X-Client-Secret', 'Api-Key', 'X-Amz-Security-Token', 'X-Goog-Api-Key', 'WWW-Authenticate'];
  const out = only(redactHar(har(entry({
    request: { headers: [...names.map((name) => ({ name, value: 'v' })), { name: 'Accept', value: 'a' }, { name: 'User-Agent', value: 'u' }] },
  }))));
  assert.deepEqual(out.request.headers?.map((h) => h.value), [...names.map(() => '***'), 'a', 'u']);
});

test('form-encoded response bodies are masked like request bodies', () => {
  const out = only(redactHar(har(entry({
    response: { content: { size: 0, mimeType: 'application/x-www-form-urlencoded; charset=utf-8', text: 'access_token=a&refreshToken=r&expires_in=3600' } },
  }))));
  assert.equal(out.response.content?.text, 'access_token=***&refreshToken=***&expires_in=3600');
});

test('multipart bodies are dropped in both directions; params are kept and masked', () => {
  const mp = '--b\r\nContent-Disposition: form-data; name="password"\r\n\r\nhunter2\r\n--b--\r\n';
  const out = only(redactHar(har(entry({
    request: { method: 'POST', postData: { mimeType: 'multipart/form-data; boundary=b', text: mp, params: [{ name: 'password', value: 'hunter2' }, { name: 'user', value: 'u' }] } },
    response: { content: { size: 0, mimeType: 'multipart/mixed; boundary=b', text: mp } },
  }))));
  assert.equal(out.request.postData?.text, undefined);
  assert.match(out.request.postData?.comment ?? '', /multipart body .* dropped/);
  assert.deepEqual(out.request.postData?.params?.map((p) => p.value), ['***', 'u']);
  assert.equal(out.response.content?.text, undefined);
  assert.match(out.response.content?.comment ?? '', /multipart body .* dropped/);
  assert.doesNotMatch(JSON.stringify(out), /hunter2/);
});

test('a \\u-escaped secret in a JSON body is replaced after decoding', () => {
  const escaped = '{"note":"\\u006b3y/with spaces&+=","n":1}';
  assert.equal((JSON.parse(escaped) as { note: string }).note, API_KEY.value);
  const out = only(redactHar(har(entry({
    response: { content: { size: 0, mimeType: 'application/json', text: escaped } },
  })), { secrets: [API_KEY] }));
  assert.deepEqual(JSON.parse(out.response.content?.text ?? ''), { note: '${secrets.api_key}', n: 1 });
});

test('cutting a body keeps real U+FFFD characters and drops only a partial trailing character', () => {
  const text = `ab\uFFFD${'é'.repeat(10)}`; // 2 + 3 + 20 bytes
  const out = only(redactHar(har(entry({ response: { content: { size: 0, mimeType: 'text/plain', text } } })), { maxBodyBytes: 6 }));
  assert.equal(out.response.content?.text, 'ab\uFFFD'); // 6th byte would start 'é'; it is cut whole
  const out2 = only(redactHar(har(entry({ response: { content: { size: 0, mimeType: 'text/plain', text: 'ab\uFFFD\uFFFDz' } } })), { maxBodyBytes: 8 }));
  assert.equal(out2.response.content?.text, 'ab\uFFFD\uFFFD');
});

test('masked keys and secrets are applied inside private _ fields and websocket messages', () => {
  const e = entry();
  e._webSocketMessages = [
    { type: 'send', time: 1, opcode: 1, data: JSON.stringify({ op: 'auth', accessToken: 'ws1', key: API_KEY.value }) },
    { type: 'receive', time: 2, opcode: 1, data: '{"sessionToken": "ws2", "partial' },
  ];
  e.response._transferSize = 10;
  (e.request as Record<string, unknown>)._meta = { password: 'pw', nested: { apiKey: 'k' }, ok: 'yes' };
  const out = only(redactHar(har(e), { secrets: [API_KEY] }));
  const msgs = out._webSocketMessages as Array<{ data: string }>;
  assert.deepEqual(JSON.parse(msgs[0]?.data ?? ''), { op: 'auth', accessToken: '***', key: '${secrets.api_key}' });
  assert.equal(msgs[1]?.data, '{"sessionToken": "***", "partial');
  assert.deepEqual((out.request as Record<string, unknown>)._meta, { password: '***', nested: { apiKey: '***' }, ok: 'yes' });
  assert.equal(out.response._transferSize, 10);
});

test('bearer tokens and credentials in bodies, websocket frames and query strings are masked by key', () => {
  const har = {
    log: {
      version: '1.2', creator: { name: 't', version: '0' }, entries: [{
        startedDateTime: '2026-01-01T00:00:00.000Z', time: 1,
        request: {
          method: 'POST', url: 'https://api.test/x?privateKey=k1&author=ann', httpVersion: 'HTTP/1.1', headers: [], cookies: [],
          queryString: [{ name: 'privateKey', value: 'k1' }, { name: 'author', value: 'ann' }], headersSize: -1, bodySize: 0,
          postData: { mimeType: 'application/json', text: '{"authorization":"Bearer abc","privateKey":"k2","pwd":"p1","author":"ann"}' },
        },
        response: { status: 200, statusText: 'OK', httpVersion: 'HTTP/1.1', headers: [], cookies: [], content: { size: 0, mimeType: 'text/plain', text: '' }, redirectURL: '', headersSize: -1, bodySize: 0 },
        _webSocketMessages: [{ type: 'send', time: 1, opcode: 1, data: '{"type":"connection_init","payload":{"Authorization":"Bearer wsTok"}}' }],
        cache: {}, timings: { send: 0, wait: 0, receive: 0 },
      }],
    },
  };
  const out = JSON.stringify(redactHar(har as never, {}));
  for (const leaked of ['abc', 'k1', 'k2', 'p1', 'wsTok']) assert.ok(!out.includes(leaked), `${leaked} leaked: ${out}`);
  assert.ok(out.includes('ann'), 'author is not a credential');
});

test('writeRedactedHar: a device whose raw HAR cannot be read is named, and the others are still written', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-har-'));
  try {
    const alice = path.join(dir, 'alice.har');
    const bob = path.join(dir, 'bob.har');
    writeFileSync(alice, '{"log": {"entries": [');
    writeFileSync(bob, JSON.stringify(har(entry({}))));
    const skipped: (string | undefined)[] = [];
    const out = writeRedactedHar([{ path: alice, device: 'alice' }, { path: bob, device: 'bob' }], path.join(dir, 'network.har'), {
      onUnreadable: (raw) => skipped.push(raw.device),
    });
    assert.deepEqual(skipped, ['alice']);
    assert.deepEqual(out.log.entries.map((e) => e._device), ['bob']);
    assert.equal(existsSync(alice) || existsSync(bob), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
