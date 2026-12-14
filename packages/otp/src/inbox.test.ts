import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  codeFromBodies,
  createInbox,
  extractCode,
  htmlToText,
  MAILPIT_SKEW_MS,
  mailosaurDelay,
  MailosaurInbox,
  MailpitInbox,
  mailpitQuery,
  OtpInboxError,
  OtpTimeoutError,
  type Sleep,
} from './index.js';

const API_KEY = 'mk-live-SECRETKEY-9f8e7d6c';
const PASSWORD = 'pit-pass-S3cret!';
const CODE = '493817';

interface Recorded {
  method: string;
  url: URL;
  headers: IncomingMessage['headers'];
  body: string;
}

async function fakeServer(handler: (req: Recorded, res: ServerResponse) => void | Promise<void>) {
  const requests: Recorded[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString('utf8')));
    req.on('end', () => {
      const rec = { method: req.method ?? '', url: new URL(req.url ?? '/', 'http://x'), headers: req.headers, body };
      requests.push(rec);
      void handler(rec, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }),
  };
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

/** A clock that only moves when the code under test sleeps. */
function fakeClock(start = 1_700_000_000_000) {
  let t = start;
  const sleeps: number[] = [];
  const sleep: Sleep = async (ms, signal) => {
    signal?.throwIfAborted();
    sleeps.push(ms);
    t += ms;
  };
  return { now: () => t, sleep, sleeps };
}

interface PitMessage {
  ID: string;
  Created: string;
  Subject: string;
  To: Array<{ Name: string; Address: string }>;
  Text: string;
  HTML: string;
}

/** Mailpit: messages become visible from the given poll number on. */
async function fakeMailpit(messages: Array<PitMessage & { visibleFrom?: number }>, opts: { auth?: string } = {}) {
  let polls = 0;
  return fakeServer((req, res) => {
    if (opts.auth && req.headers.authorization !== opts.auth) return json(res, 401, { error: 'unauthorized' });
    if (req.url.pathname === '/api/v1/search' || req.url.pathname === '/api/v1/messages') {
      polls++;
      const visible = messages.filter((m) => (m.visibleFrom ?? 1) <= polls);
      return json(res, 200, {
        total: visible.length,
        messages: visible.map(({ ID, Created, Subject, To }) => ({ ID, MessageID: `${ID}@x`, Created, Subject, To, Snippet: '' })),
      });
    }
    const m = /^\/api\/v1\/message\/(.+)$/.exec(req.url.pathname);
    const msg = m && messages.find((x) => x.ID === decodeURIComponent(m[1]!));
    if (msg) return json(res, 200, { ID: msg.ID, Subject: msg.Subject, Text: msg.Text, HTML: msg.HTML });
    json(res, 404, {});
  });
}

const iso = (ms: number) => new Date(ms).toISOString();

test('code extraction: default pattern, capture group, HTML fallback, global flag', () => {
  assert.equal(extractCode('Your code is 123456. Valid 10 min'), '123456');
  assert.equal(extractCode('ref 12 then 9876'), '9876');
  assert.equal(extractCode('no digits here'), undefined);
  assert.equal(extractCode('id 1234567890'), undefined, 'a 10-digit run is not a 4-8 digit code');
  assert.equal(extractCode('code: AB12CD', /code: ([A-Z0-9]{6})/), 'AB12CD');
  assert.equal(extractCode('X-42-Y', /\d+/), '42');
  const g = /\d{4}/g;
  assert.equal(extractCode('1111', g), '1111');
  assert.equal(extractCode('2222', g), '2222', 'a global pattern is not stateful between calls');
  assert.doesNotMatch(htmlToText('<style>.a{color:red}</style><p>x &amp; y</p>'), /color|&amp;/);
  assert.match(htmlToText('<p>Code&nbsp;<b>5678</b></p>'), /Code\s+5678/);
  assert.equal(codeFromBodies('', '<div style="color:#123456">Your code: <b>4321</b></div>'), '4321');
  assert.equal(codeFromBodies('text has none', '<p>1111</p>'), '1111');
});

test('mailpit query: to and quoted subject; quotes and spaces cannot break out', () => {
  assert.equal(mailpitQuery('a@x.test', 'Your login code'), 'to:a@x.test subject:"Your login code"');
  assert.equal(mailpitQuery(undefined, 'He said "hi"'), 'subject:"He said hi"');
  assert.equal(mailpitQuery(undefined, undefined), '');
  assert.throws(() => mailpitQuery('a@x subject:"x"', undefined));
});

test('mailpit: polls until the message arrives, sends the search and basic auth, returns the code', async () => {
  const clock = fakeClock();
  const since = new Date(clock.now());
  const auth = `Basic ${Buffer.from(`qa:${PASSWORD}`).toString('base64')}`;
  const srv = await fakeMailpit(
    [
      { ID: 'old', Created: iso(clock.now() - 60_000), Subject: 'Your login code', To: [{ Name: '', Address: 'a@x.test' }], Text: 'Code 111111', HTML: '' },
      { ID: 'new', Created: iso(clock.now() + 2500), Subject: 'Your login code', To: [{ Name: '', Address: 'a@x.test' }], Text: `Your code is ${CODE}`, HTML: '', visibleFrom: 3 },
    ],
    { auth },
  );
  try {
    const inbox = new MailpitInbox({ baseUrl: `${srv.url}/`, username: 'qa', password: PASSWORD, name: 'staging', ...clock });
    const got = await inbox.waitForCode({ to: 'a@x.test', subject: 'Your login code', since, timeoutMs: 30_000, pollMs: 500 });
    assert.deepEqual(got, { code: CODE, messageId: 'new' });
    assert.deepEqual(clock.sleeps, [500, 500]);
    const searches = srv.requests.filter((r) => r.url.pathname === '/api/v1/search');
    assert.equal(searches.length, 3);
    for (const r of srv.requests) {
      assert.equal(r.method, 'GET');
      assert.equal(r.headers.authorization, auth);
    }
    assert.equal(searches[0]!.url.searchParams.get('query'), 'to:a@x.test subject:"Your login code"');
    // The old message (before `since`) is never fetched.
    assert.deepEqual(srv.requests.filter((r) => r.url.pathname.startsWith('/api/v1/message/')).map((r) => r.url.pathname), ['/api/v1/message/new']);
  } finally {
    await srv.close();
  }
});

test('mailpit: newest first, skips messages without a code, HTML fallback, pattern override, no auth header without credentials', async () => {
  const clock = fakeClock();
  const t = clock.now();
  const srv = await fakeMailpit([
    { ID: 'a', Created: iso(t + 1000), Subject: 's', To: [], Text: 'Welcome!', HTML: '' },
    { ID: 'b', Created: iso(t + 3000), Subject: 's', To: [], Text: '', HTML: '<p>Use <b>AB12CD</b> or 2468</p>' },
    { ID: 'c', Created: iso(t + 2000), Subject: 's', To: [], Text: 'Code 1357', HTML: '' },
  ]);
  try {
    const inbox = () => new MailpitInbox({ baseUrl: srv.url, ...clock });
    assert.deepEqual(await inbox().waitForCode({ since: new Date(t), timeoutMs: 5000 }), { code: '2468', messageId: 'b' });
    assert.deepEqual(await inbox().waitForCode({ since: new Date(t), timeoutMs: 5000, pattern: /\b([A-Z]{2}\d{2}[A-Z]{2})\b/ }), { code: 'AB12CD', messageId: 'b' });
    assert.deepEqual(await inbox().waitForCode({ since: new Date(t), timeoutMs: 5000, pattern: /Code (\d+)/ }), { code: '1357', messageId: 'c' });
    for (const r of srv.requests) assert.equal(r.headers.authorization, undefined);
    assert.ok(srv.requests.some((r) => r.url.pathname === '/api/v1/messages'), 'no terms: lists messages');
  } finally {
    await srv.close();
  }
});

test('mailpit: since allows 2 s of clock skew, never older; a returned message is not returned again', async () => {
  const clock = fakeClock();
  const t = clock.now();
  const srv = await fakeMailpit([
    { ID: 'stale', Created: iso(t - MAILPIT_SKEW_MS - 1), Subject: 's', To: [], Text: 'Code 9999', HTML: '' },
    { ID: 'skewed', Created: iso(t - 1500), Subject: 's', To: [], Text: 'Code 8888', HTML: '' },
  ]);
  try {
    const inbox = new MailpitInbox({ baseUrl: srv.url, ...clock });
    assert.deepEqual(await inbox.waitForCode({ since: new Date(t), timeoutMs: 3000 }), { code: '8888', messageId: 'skewed' });
    // The same inbox never hands out a message twice, even within the skew window.
    await assert.rejects(inbox.waitForCode({ since: new Date(t), timeoutMs: 3000, pollMs: 1000 }), OtpTimeoutError);
    // An earlier `since` reaches the stale one; 'skewed' stays taken.
    assert.deepEqual(await inbox.waitForCode({ since: new Date(t - 5000), timeoutMs: 3000 }), { code: '9999', messageId: 'stale' });
  } finally {
    await srv.close();
  }
});

test('mailpit: timeout names the inbox, never the password; the clock is fake', async () => {
  const clock = fakeClock();
  const srv = await fakeMailpit([]);
  try {
    const inbox = new MailpitInbox({ baseUrl: srv.url, username: 'qa', password: PASSWORD, name: 'staging', ...clock });
    const err = await inbox.waitForCode({ since: new Date(clock.now()), timeoutMs: 2500, pollMs: 1000 }).catch((e: unknown) => e);
    assert.ok(err instanceof OtpTimeoutError);
    assert.match(err.message, /mailpit inbox "staging" at http:\/\/127\.0\.0\.1:\d+/);
    assert.match(err.message, /2500 ms/);
    assert.ok(!err.message.includes(PASSWORD));
    assert.deepEqual(clock.sleeps, [1000, 1000, 500]);
    assert.equal(srv.requests.length, 3, 'no request once the deadline has passed');
  } finally {
    await srv.close();
  }
});

test('mailpit: abort stops polling with the signal reason', async () => {
  const srv = await fakeMailpit([]);
  try {
    const ac = new AbortController();
    let polls = 0;
    const inbox = new MailpitInbox({
      baseUrl: srv.url,
      now: () => 0,
      sleep: async (_ms, signal) => {
        if (++polls === 2) ac.abort(new Error('test cancelled'));
        signal?.throwIfAborted();
      },
    });
    await assert.rejects(inbox.waitForCode({ since: new Date(0), timeoutMs: 60_000, signal: ac.signal }), /test cancelled/);
    const pre = new AbortController();
    pre.abort(new Error('already'));
    await assert.rejects(inbox.waitForCode({ since: new Date(0), timeoutMs: 60_000, signal: pre.signal }), /already/);
  } finally {
    await srv.close();
  }
});

test('mailpit: HTTP errors carry the status, not the body or password', async () => {
  const srv = await fakeServer((_req, res) => json(res, 401, { error: `bad password ${PASSWORD}` }));
  try {
    const inbox = new MailpitInbox({ baseUrl: srv.url, username: 'qa', password: PASSWORD });
    const err = await inbox.waitForCode({ since: new Date(), timeoutMs: 1000 }).catch((e: unknown) => e);
    assert.ok(err instanceof OtpInboxError);
    assert.equal(err.status, 401);
    assert.match(err.message, /HTTP 401/);
    assert.ok(!err.message.includes(PASSWORD));
  } finally {
    await srv.close();
  }
});

interface SaurMessage {
  id: string;
  received: string;
  text?: { body?: string; codes?: Array<{ value: string }> };
  html?: { body?: string; codes?: Array<{ value: string }> };
  /** Visible in search from this search number on (1-based). Default 1. */
  visibleFrom?: number;
}

/** Mailosaur: search lists visible messages received after receivedAfter, newest first; GET returns one. */
async function fakeMailosaur(messages: SaurMessage[], opts: { delayHeader?: string; hangSearch?: boolean; hangBody?: boolean } = {}) {
  let searches = 0;
  return fakeServer((req, res) => {
    if (req.headers.authorization !== `Basic ${Buffer.from(`${API_KEY}:`).toString('base64')}`) return json(res, 401, { key: API_KEY });
    if (req.url.pathname === '/api/messages/search' && req.method === 'POST') {
      searches++;
      if (opts.hangSearch) return; // never answers
      if (opts.hangBody) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"items": [');
        return; // body never ends
      }
      const after = Date.parse(req.url.searchParams.get('receivedAfter') ?? '');
      const items = messages
        .filter((m) => (m.visibleFrom ?? 1) <= searches && Date.parse(m.received) >= after)
        .sort((a, b) => Date.parse(b.received) - Date.parse(a.received))
        .map(({ id, received }) => ({ id, received, subject: 's' }));
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (opts.delayHeader) headers['x-ms-delay'] = opts.delayHeader;
      res.writeHead(200, headers);
      res.end(JSON.stringify({ items }));
      return;
    }
    const m = /^\/api\/messages\/(.+)$/.exec(req.url.pathname);
    const msg = req.method === 'GET' && m && messages.find((x) => x.id === decodeURIComponent(m[1]!));
    if (msg) return json(res, 200, { id: msg.id, received: msg.received, text: msg.text, html: msg.html });
    json(res, 404, {});
  });
}

const SAUR_AUTH = `Basic ${Buffer.from(`${API_KEY}:`).toString('base64')}`;

test('mailosaur: POST search with server, receivedAfter, page, itemsPerPage and criteria; GET the full message', async () => {
  const srv = await fakeMailosaur([
    { id: 'm-1', received: '2026-01-01T00:00:05.000Z', text: { body: `Your code ${CODE}`, codes: [{ value: CODE }] }, html: { body: '' } },
  ]);
  try {
    const clock = fakeClock();
    const inbox = new MailosaurInbox({ apiKey: API_KEY, serverId: 'abc123', baseUrl: srv.url, ...clock });
    const since = new Date('2026-01-01T00:00:00.000Z');
    assert.deepEqual(await inbox.waitForCode({ to: 'u@abc123.mailosaur.net', subject: 'Code', since, timeoutMs: 20_000 }), { code: CODE, messageId: 'm-1' });
    const [s, g] = srv.requests;
    assert.equal(s!.method, 'POST');
    assert.equal(s!.url.pathname, '/api/messages/search');
    assert.equal(s!.url.searchParams.get('server'), 'abc123');
    assert.equal(s!.url.searchParams.get('receivedAfter'), new Date(since.getTime() - MAILPIT_SKEW_MS).toISOString());
    assert.equal(s!.url.searchParams.get('page'), '0');
    assert.equal(s!.url.searchParams.get('itemsPerPage'), '50');
    assert.equal(s!.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(s!.body), { sentTo: 'u@abc123.mailosaur.net', subject: 'Code', match: 'ALL' });
    assert.equal(g!.method, 'GET');
    assert.equal(g!.url.pathname, '/api/messages/m-1');
    for (const r of srv.requests) assert.equal(r.headers.authorization, SAUR_AUTH);
    assert.deepEqual(clock.sleeps, []);
  } finally {
    await srv.close();
  }
});

test('mailosaur: polls with the x-ms-delay delays (last one repeats), capped by the time left', async () => {
  const srv = await fakeMailosaur([{ id: 'late', received: '2026-01-01T00:00:09.000Z', text: { body: `Code ${CODE}` }, visibleFrom: 4 }], {
    delayHeader: '200, 700',
  });
  try {
    const clock = fakeClock();
    const inbox = new MailosaurInbox({ apiKey: API_KEY, serverId: 'abc123', baseUrl: srv.url, ...clock });
    assert.deepEqual(await inbox.waitForCode({ since: new Date(0), timeoutMs: 10_000 }), { code: CODE, messageId: 'late' });
    assert.deepEqual(clock.sleeps, [200, 700, 700]);
    assert.deepEqual(JSON.parse(srv.requests[0]!.body), { match: 'ALL' });

    const empty = await fakeMailosaur([], { delayHeader: '5000' });
    try {
      const c2 = fakeClock();
      const i2 = new MailosaurInbox({ apiKey: API_KEY, serverId: 'abc123', baseUrl: empty.url, name: 'qa-mail', ...c2 });
      const err = await i2.waitForCode({ since: new Date(0), timeoutMs: 7000 }).catch((e: unknown) => e);
      assert.ok(err instanceof OtpTimeoutError);
      assert.match(err.message, /mailosaur server "qa-mail" \(abc123\)/);
      assert.ok(!err.message.includes(API_KEY));
      assert.deepEqual(c2.sleeps, [5000, 2000]);
      assert.equal(empty.requests.length, 2);
    } finally {
      await empty.close();
    }
  } finally {
    await srv.close();
  }
  assert.equal(mailosaurDelay(null, 0, 1000), 1000);
  assert.equal(mailosaurDelay('10,x,30', 1, 1000), 1000);
  assert.equal(mailosaurDelay('10,x,30', 9, 1000), 30);
});

test('mailosaur: pattern override reads the body; html fallback; codes[] used by default', async () => {
  const msg: SaurMessage = { id: 'm-2', received: '2026-01-01T00:00:05.000Z', text: { body: 'Ref 77777 code XY9Z', codes: [{ value: '77777' }] }, html: { body: '<b>5555</b>' } };
  const srv = await fakeMailosaur([msg]);
  try {
    const inbox = () => new MailosaurInbox({ apiKey: API_KEY, serverId: 'abc123', baseUrl: srv.url });
    assert.equal((await inbox().waitForCode({ since: new Date(0), timeoutMs: 1000 })).code, '77777');
    assert.equal((await inbox().waitForCode({ since: new Date(0), timeoutMs: 1000, pattern: /code (\w{4})/ })).code, 'XY9Z');
  } finally {
    await srv.close();
  }
  const srv2 = await fakeMailosaur([{ id: 'm-3', received: '2026-01-01T00:00:05.000Z', text: { body: '' }, html: { body: '<p>Code <b>5555</b></p>' } }]);
  try {
    const inbox = new MailosaurInbox({ apiKey: API_KEY, serverId: 'abc123', baseUrl: srv2.url });
    assert.equal((await inbox.waitForCode({ since: new Date(0), timeoutMs: 1000 })).code, '5555');
  } finally {
    await srv2.close();
  }
});

test('mailosaur: a match without a code is read once and skipped; a returned message is not returned again', async () => {
  const srv = await fakeMailosaur([
    { id: 'welcome', received: '2026-01-01T00:00:05.000Z', text: { body: 'Welcome!' } },
    { id: 'otp', received: '2026-01-01T00:00:06.000Z', text: { body: `Code ${CODE}` }, visibleFrom: 3 },
  ]);
  try {
    const clock = fakeClock();
    const inbox = new MailosaurInbox({ apiKey: API_KEY, serverId: 'abc123', baseUrl: srv.url, ...clock });
    const since = new Date('2026-01-01T00:00:00.000Z');
    assert.deepEqual(await inbox.waitForCode({ since, timeoutMs: 10_000 }), { code: CODE, messageId: 'otp' });
    const gets = srv.requests.filter((r) => r.method === 'GET').map((r) => r.url.pathname);
    assert.deepEqual(gets, ['/api/messages/welcome', '/api/messages/otp']);
    for (const r of srv.requests.filter((x) => x.method === 'POST')) assert.equal(r.url.searchParams.get('receivedAfter'), new Date(since.getTime() - MAILPIT_SKEW_MS).toISOString());
    await assert.rejects(inbox.waitForCode({ since, timeoutMs: 2000 }), OtpTimeoutError);
  } finally {
    await srv.close();
  }
});

test('mailosaur: a wrong key is HTTP 401 without the key or body; abort cancels the request', async () => {
  const srv = await fakeMailosaur([], { hangSearch: true });
  try {
    const wrong = new MailosaurInbox({ apiKey: 'wrong-key-123', serverId: 'abc123', baseUrl: srv.url });
    const err = await wrong.waitForCode({ since: new Date(), timeoutMs: 1000 }).catch((e: unknown) => e);
    assert.ok(err instanceof OtpInboxError);
    assert.match(err.message, /HTTP 401 \(check the API key\)/);
    assert.ok(!err.message.includes('wrong-key-123') && !err.message.includes(API_KEY));

    const inbox = new MailosaurInbox({ apiKey: API_KEY, serverId: 'abc123', baseUrl: srv.url });
    const ac = new AbortController();
    const p = inbox.waitForCode({ since: new Date(), timeoutMs: 60_000, signal: ac.signal });
    setTimeout(() => ac.abort(new Error('user cancelled')), 50);
    await assert.rejects(p, /user cancelled/);
  } finally {
    await srv.close();
  }
});

test('a request that hangs is cut off at the deadline as OtpTimeoutError (both providers)', async () => {
  const hang = await fakeServer(() => {}); // never answers
  const saur = await fakeMailosaur([], { hangSearch: true });
  try {
    const started = Date.now();
    const pit = new MailpitInbox({ baseUrl: hang.url, name: 'slow' });
    const e1 = await pit.waitForCode({ since: new Date(), timeoutMs: 300 }).catch((e: unknown) => e);
    assert.ok(e1 instanceof OtpTimeoutError, String(e1));
    assert.match(e1.message, /"slow".*within 300 ms/);
    const sau = new MailosaurInbox({ apiKey: API_KEY, serverId: 'abc123', baseUrl: saur.url });
    const e2 = await sau.waitForCode({ since: new Date(), timeoutMs: 300 }).catch((e: unknown) => e);
    assert.ok(e2 instanceof OtpTimeoutError, String(e2));
    assert.ok(Date.now() - started < 5000, 'each request is bounded by the time left');
  } finally {
    await hang.close();
    await saur.close();
  }
});

test('timeout or abort while reading the body is not "response is not JSON"', async () => {
  const srv = await fakeMailosaur([], { hangBody: true });
  const pitSrv = await fakeServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{"messages": [');
  });
  try {
    const sau = new MailosaurInbox({ apiKey: API_KEY, serverId: 'abc123', baseUrl: srv.url });
    const e1 = await sau.waitForCode({ since: new Date(), timeoutMs: 300 }).catch((e: unknown) => e);
    assert.ok(e1 instanceof OtpTimeoutError, String(e1));
    const pit = new MailpitInbox({ baseUrl: pitSrv.url });
    const e2 = await pit.waitForCode({ since: new Date(), timeoutMs: 300 }).catch((e: unknown) => e);
    assert.ok(e2 instanceof OtpTimeoutError, String(e2));

    const ac = new AbortController();
    const reason = new Error('user cancelled mid-body');
    const p = sau.waitForCode({ since: new Date(), timeoutMs: 60_000, signal: ac.signal });
    setTimeout(() => ac.abort(reason), 100);
    assert.equal(await p.catch((e: unknown) => e), reason);
  } finally {
    await srv.close();
    await pitSrv.close();
  }
});

test('a body that is not JSON is OtpInboxError', async () => {
  const srv = await fakeServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('<html>oops</html>');
  });
  try {
    const err = await new MailpitInbox({ baseUrl: srv.url }).waitForCode({ since: new Date(), timeoutMs: 1000 }).catch((e: unknown) => e);
    assert.ok(err instanceof OtpInboxError);
    assert.match(err.message, /response is not JSON/);
  } finally {
    await srv.close();
  }
});

test('createInbox: secrets come only through the callback, literals and bad URLs are refused without echo', () => {
  const asked: string[] = [];
  const resolve = (name: string) => {
    asked.push(name);
    return ({ mailosaur_key: API_KEY, pit_pass: PASSWORD } as Record<string, string>)[name] ?? '';
  };
  const m = createInbox({ provider: 'mailosaur', server: 'abc123', api_key: '${secrets.mailosaur_key}' }, resolve, { name: 'qa' });
  assert.ok(m instanceof MailosaurInbox);
  assert.equal(m.label, 'mailosaur server "qa" (abc123)');
  const p = createInbox({ provider: 'mailpit', url: 'http://localhost:8025', username: 'qa', password: '${secrets.pit_pass}' }, resolve);
  assert.ok(p instanceof MailpitInbox);
  assert.deepEqual(asked, ['mailosaur_key', 'pit_pass']);
  assert.ok(!JSON.stringify(m).includes(API_KEY) && !JSON.stringify(p).includes(PASSWORD));

  const bad: Array<[Parameters<typeof createInbox>[0], RegExp]> = [
    [{ provider: 'mailosaur', server: 'abc123', api_key: API_KEY }, /must be a \$\{secrets/],
    [{ provider: 'mailosaur', server: 'abc123', api_key: '${secrets.missing}' }, /secret "missing" for api_key has no value/],
    [{ provider: 'mailosaur', api_key: '${secrets.mailosaur_key}' }, /needs server/],
    [{ provider: 'mailpit', url: 'http://localhost:8025', username: 'qa', password: PASSWORD }, /must be a \$\{secrets/],
    [{ provider: 'mailpit', url: 'ftp://localhost' }, /http or https/],
    [{ provider: 'mailpit', url: `http://qa:${PASSWORD}@localhost:8025` }, /must not hold credentials/],
    [{ provider: 'mailpit', url: 'not a url' }, /not a valid URL/],
    [{ provider: 'mailpit', url: 'http://h/?x=1' }, /query/],
    [{ provider: 'mailpit' }, /needs url/],
    [{ provider: 'mailosaur', server: 'abc123', api_key: '${secrets.mailosaur_key}', url: 'javascript:alert(1)' }, /http or https/],
    [{ provider: 'gmail' } as unknown as Parameters<typeof createInbox>[0], /provider must be/],
    [{ provider: 'mailpit', url: 'http://h', token: 'x' } as unknown as Parameters<typeof createInbox>[0], /unknown setting token/],
  ];
  for (const [cfg, re] of bad) {
    assert.throws(() => createInbox(cfg, resolve), (e: Error) => re.test(e.message) && !e.message.includes(API_KEY) && !e.message.includes(PASSWORD), JSON.stringify(cfg));
  }
});

test('no console output and no error message ever holds the key, password or code', async () => {
  const logged: string[] = [];
  const methods = ['log', 'info', 'warn', 'error', 'debug', 'trace'] as const;
  const saved = methods.map((m) => console[m]);
  for (const m of methods) console[m] = (...args: unknown[]) => void logged.push(args.map(String).join(' '));
  const errors: string[] = [];
  const capture = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e) {
      errors.push(`${(e as Error).message}\n${(e as Error).stack ?? ''}\n${JSON.stringify(e)}`);
    }
  };
  try {
    const clock = fakeClock();
    const t = clock.now();
    const pit = await fakeMailpit([{ ID: 'x', Created: iso(t), Subject: 's', To: [], Text: `Code ${CODE}`, HTML: '' }], {
      auth: `Basic ${Buffer.from(`qa:${PASSWORD}`).toString('base64')}`,
    });
    const sau = await fakeMailosaur([]);
    try {
      const good = new MailpitInbox({ baseUrl: pit.url, username: 'qa', password: PASSWORD, ...clock });
      assert.equal((await good.waitForCode({ since: new Date(t), timeoutMs: 1000 })).code, CODE);
      // The code is in the mailbox but the pattern never matches: timeout.
      await capture(good.waitForCode({ since: new Date(t), timeoutMs: 1000, pattern: /nomatch(\d+)/ }));
      await capture(new MailpitInbox({ baseUrl: pit.url, username: 'qa', password: `${PASSWORD}x`, ...clock }).waitForCode({ since: new Date(t), timeoutMs: 1000 }));
      await capture(new MailosaurInbox({ apiKey: API_KEY, serverId: 'abc123', baseUrl: sau.url, ...clock }).waitForCode({ since: new Date(t), timeoutMs: 1000 }));
      await capture(new MailosaurInbox({ apiKey: API_KEY, serverId: 'abc123', baseUrl: 'http://127.0.0.1:1' }).waitForCode({ since: new Date(t), timeoutMs: 1000 }));
    } finally {
      await pit.close();
      await sau.close();
    }
  } finally {
    methods.forEach((m, i) => (console[m] = saved[i]!));
  }
  assert.equal(errors.length, 4);
  assert.deepEqual(logged, []);
  for (const text of errors) {
    for (const secret of [API_KEY, PASSWORD, CODE, Buffer.from(`${API_KEY}:`).toString('base64')]) assert.ok(!text.includes(secret), text);
  }
});
