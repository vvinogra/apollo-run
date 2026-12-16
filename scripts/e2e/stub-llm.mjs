#!/usr/bin/env node
// A deterministic stand-in for an LLM, for end-to-end runs without an API key (CI's emulator job).
//
// It speaks the subset of the OpenAI chat completions API that @apollo-run/providers uses for an
// `openai-compatible` provider (@ai-sdk/openai-compatible):
//   POST /v1/chat/completions, non-streaming, `messages` with a system message and user messages
//   whose content is a string or an array of `text` / `image_url` parts, and `response_format`
//   `{ type: "json_object" }` (structuredOutputs off: the JSON schema is appended to the system
//   prompt) or `{ type: "json_schema", json_schema: { schema } }` (structuredOutputs on).
// It answers with `choices[0].message.content` holding one JSON value and a `usage` block
// (prompt_tokens, completion_tokens, total_tokens).
//
// It is a tiny rule-based agent for the sample app `app.apollo.sample` (one sign-in screen), per role:
//   planner  (schema with `decision`): launch the app when it is not in the foreground; done when a
//            "Welcome, ..." text is listed, or once the history shows the "Sign in" tap changed
//            the screen (the welcome line is plain text, which the planner's element list leaves to
//            the screenshot; the test's assertion checks it); type the email (from the goal) into the Email field
//            when the field does not show it yet; otherwise tap "Sign in". Targets carry index null,
//            so every target goes through the grounder.
//   grounder (schema with `result`): the listed element whose text, label, hint or id best matches
//            the target description; not_found when nothing matches.
//   verifier (schema with `verdict`, pro profile only): pass when "Welcome, " is listed on the
//            screen now, else fail.
// The role is read from the schema the request carries, else from the model name (stub/<role>).
// Each request's role and decision are logged to stderr.
//
// Usage: node scripts/e2e/stub-llm.mjs [--port <n>]   (or STUB_LLM_PORT; default 41234; 0 picks a free port)
// Prints `stub-llm listening on http://127.0.0.1:<port>/v1` on stdout once it accepts connections.
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

export const DEFAULT_PORT = 41234;
export const SAMPLE_APP_ID = 'app.apollo.sample';
export const DEFAULT_EMAIL = 'qa@example.com';
const MAX_BODY_BYTES = 32 * 1024 * 1024;

// ---------------------------------------------------------------------------------------------
// Prompt parsing

/** All text of one message: a string, or the text parts of a content array (images skipped). */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
  return '';
}

/**
 * One element line of an observation, as formatNode writes it:
 * `[12] button "Sign in" label="..." id="..." hint="..." @(x,y,w,h) flags`.
 */
export function parseElementLine(line) {
  const m = /^\[(\d+)\]\s+(\S+)(.*)$/.exec(line.trim());
  if (!m) return undefined;
  const rest = m[3];
  const str = '"(?:[^"\\\\]|\\\\.)*"';
  const read = (raw) => { try { return JSON.parse(raw); } catch { return raw.slice(1, -1); } };
  const named = (key) => {
    const r = new RegExp(`\\b${key}=(${str})`).exec(rest);
    return r ? read(r[1]) : undefined;
  };
  const t = new RegExp(`^\\s+(${str})`).exec(rest);
  const b = /@\((-?\d+),(-?\d+),(\d+),(\d+)\)/.exec(rest);
  const flags = b ? rest.slice(b.index + b[0].length).trim().split(/\s+/).filter(Boolean) : [];
  return {
    index: Number(m[1]),
    role: m[2],
    text: t ? read(t[1]) : undefined,
    label: named('label'),
    id: named('id'),
    hint: named('hint'),
    bounds: b ? { x: Number(b[1]), y: Number(b[2]), width: Number(b[3]), height: Number(b[4]) } : undefined,
    flags,
  };
}

/** The element lines after the first `Elements:` line at or after `from`, up to the first non-element line. */
export function elementsAfter(text, from = 0) {
  const start = text.indexOf('Elements:', from);
  if (start < 0) return [];
  const out = [];
  for (const line of text.slice(start + 'Elements:'.length).split('\n').slice(1)) {
    const el = parseElementLine(line);
    if (!el) break;
    out.push(el);
  }
  return out;
}

const isField = (el) => /edit|text_?field/i.test(el.role) || el.flags.includes('editable');
const shown = (el) => [el.text, el.label].filter(Boolean).join(' ');

/** Which role a request is for: from the schema it carries, else from the model name. */
export function roleOf(body) {
  const system = (body.messages ?? []).filter((m) => m.role === 'system').map((m) => textOf(m.content)).join('\n');
  let schema = body.response_format?.json_schema?.schema;
  if (!schema) {
    const marker = 'It must validate against this JSON Schema:\n';
    const at = system.lastIndexOf(marker);
    if (at >= 0) {
      const line = system.slice(at + marker.length).split('\n')[0];
      try { schema = JSON.parse(line); } catch { /* fall through to the model name */ }
    }
  }
  const props = schema && typeof schema === 'object' ? Object.keys(schema.properties ?? {}) : [];
  if (props.includes('decision')) return 'planner';
  if (props.includes('verdict')) return 'verifier';
  if (props.includes('result')) return 'grounder';
  const model = String(body.model ?? '');
  for (const role of ['planner', 'grounder', 'verifier', 'summarizer']) if (model.includes(role)) return role;
  return 'unknown';
}

/** The first user message's text: the task. A repair retry appends turns after it; the answer stays the same. */
function taskText(body) {
  const user = (body.messages ?? []).find((m) => m.role === 'user');
  return user ? textOf(user.content) : '';
}

const section = (text, name) => {
  const m = new RegExp(`(?:^|\\n)${name}:\\n([\\s\\S]*?)(?:\\n\\n|$)`).exec(text);
  return m ? m[1].trim() : '';
};

// ---------------------------------------------------------------------------------------------
// Roles

/** The planner's rules. Returns a PlannerDecision. */
export function planner(text) {
  const goal = section(text, 'Goal');
  const email = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.exec(goal)?.[0] ?? DEFAULT_EMAIL;
  const screenAt = text.indexOf('Current screen:');
  const elements = elementsAfter(text, screenAt >= 0 ? screenAt : 0);
  const foreground = /App in foreground: ("(?:[^"\\]|\\.)*")/.exec(text.slice(Math.max(0, screenAt)));
  const app = foreground ? JSON.parse(foreground[1]) : undefined;
  const allowed = /launch_app \/ kill_app \/ set_permissions: ([^\n]+)/.exec(text)?.[1]?.split(',').map((s) => s.trim()) ?? [];
  const appId = allowed.includes(SAMPLE_APP_ID) || allowed.length === 0 || allowed[0] === 'none' ? SAMPLE_APP_ID : allowed[0];
  const plan = (current) => ['Launch the app', `Type ${email} in the Email field`, 'Tap Sign in', 'See the welcome message']
    .map((s, i) => `[${i < current ? '✓' : i === current ? '→' : '○'} ${s}]`).join(' ');

  if (app !== undefined && app !== appId) {
    return { plan: plan(0), think: `The foreground app is ${app}, not ${appId}.`, decision: { status: 'act', action: { type: 'launch_app', appId } } };
  }
  const welcome = elements.find((el) => /Welcome, /.test(shown(el)));
  if (welcome) {
    return { plan: plan(4), think: `Element [${welcome.index}] shows ${JSON.stringify(shown(welcome))}.`, decision: { status: 'done', reason: `The screen shows ${JSON.stringify(shown(welcome))}.` } };
  }
  // The planner's list holds interactive elements only; a model would read the welcome text off the
  // screenshot. The stub instead trusts a Sign in tap that changed the screen.
  if (/^\d+\. tap on the "Sign in" button -> done$/m.test(section(text, 'History'))) {
    return { plan: plan(4), think: 'The Sign in tap changed the screen.', decision: { status: 'done', reason: 'Signed in: the Sign in tap changed the screen.' } };
  }
  const field = elements.find((el) => isField(el) && /email/i.test([el.text, el.label, el.hint, el.id].filter(Boolean).join(' ')))
    ?? elements.find((el) => isField(el));
  if (!field) {
    return { plan: plan(1), think: 'No text field is listed.', decision: { status: 'failed', reason: 'Expected: an Email field. Actual: no text field on screen.', severity: 'major' } };
  }
  if (!(field.text ?? '').includes(email)) {
    return {
      plan: plan(1),
      think: `The Email field [${field.index}] shows ${JSON.stringify(field.text ?? '')}, not ${email}.`,
      decision: { status: 'act', action: { type: 'input_text', text: email, clear: true, target: { description: 'the Email field', index: null } } },
    };
  }
  return {
    plan: plan(2),
    think: `The Email field shows ${email}; no welcome message yet.`,
    decision: { status: 'act', action: { type: 'tap', target: { description: 'the "Sign in" button', index: null } } },
  };
}

const STOP = new Set(['the', 'a', 'an', 'in', 'on', 'of', 'to', 'at', 'field', 'button', 'element', 'top', 'bottom', 'screen']);
const words = (s) => (s ?? '').toLowerCase().split(/[^a-z0-9@.]+/).filter((w) => w && !STOP.has(w));

/** The grounder's rules. Returns a GrounderReply. */
export function grounder(text) {
  const target = /^Target: (.*)$/m.exec(text)?.[1] ?? '';
  const quoted = /"([^"]+)"/.exec(target)?.[1];
  const wantField = /\bfield\b|\binput\b/i.test(target);
  const wantButton = /\bbutton\b/i.test(target);
  const elements = elementsAfter(text);
  let best;
  let bestScore = 0;
  for (const el of elements) {
    const names = [el.text, el.label, el.hint, el.id].filter(Boolean);
    let score = 0;
    if (quoted && names.some((n) => n.toLowerCase() === quoted.toLowerCase())) score += 10;
    const have = new Set(names.flatMap(words));
    for (const w of words(target)) if (have.has(w)) score += 2;
    if (score === 0) continue;
    if (wantField && isField(el)) score += 3;
    if (wantButton && /button/i.test(el.role)) score += 3;
    if (score > bestScore) { best = el; bestScore = score; }
  }
  if (!best) return { reason: `No listed element matches ${JSON.stringify(target)}.`, result: { status: 'not_found' } };
  return { reason: `[${best.index}] ${best.role} ${JSON.stringify(shown(best) || best.hint || best.id || '')} matches ${JSON.stringify(target)}.`, result: { status: 'index', index: best.index } };
}

/** The verifier's rules (pro profile). Returns a VerifierVerdict. */
export function verifier(text) {
  const at = text.indexOf('Screen now');
  const elements = elementsAfter(text, at >= 0 ? at : 0);
  const welcome = elements.find((el) => /Welcome, /.test(shown(el)));
  return welcome
    ? { evidence: `The screen now shows ${JSON.stringify(shown(welcome))}.`, verdict: 'pass', reason: `Expected: a welcome message. Actual: ${JSON.stringify(shown(welcome))} is shown.` }
    : { evidence: 'No "Welcome, " text is listed on the screen now.', verdict: 'fail', reason: 'Expected: a welcome message. Actual: none is shown.' };
}

/** The answer for one chat completions request body: `{ role, value }`. */
export function answer(body) {
  const role = roleOf(body);
  const text = taskText(body);
  switch (role) {
    case 'planner': return { role, value: planner(text) };
    case 'grounder': return { role, value: grounder(text) };
    case 'verifier': return { role, value: verifier(text) };
    default: return { role, value: { error: `stub-llm: no rules for role ${role}` } };
  }
}

function summary(role, value) {
  if (role === 'planner') {
    const d = value.decision;
    if (d.status !== 'act') return `${d.status}: ${d.reason}`;
    const a = d.action;
    return `act ${a.type}${a.text !== undefined ? ` ${JSON.stringify(a.text)}` : ''}${a.target ? ` on ${a.target.description}` : ''}${a.appId ? ` ${a.appId}` : ''}`;
  }
  if (role === 'grounder') return value.result.status === 'index' ? `index ${value.result.index} (${value.reason})` : value.result.status;
  if (role === 'verifier') return `${value.verdict}: ${value.reason}`;
  return JSON.stringify(value);
}

// ---------------------------------------------------------------------------------------------
// HTTP

const estimateTokens = (s) => Math.max(1, Math.ceil(s.length / 4));

function send(res, status, json) {
  const body = JSON.stringify(json);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

/**
 * Start the stub. `log` gets one line per request (default: stderr). Resolves with the server and
 * the port it listens on, on 127.0.0.1 only.
 */
export function startStubServer({ port = DEFAULT_PORT, log = (line) => process.stderr.write(`${line}\n`) } = {}) {
  let seq = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/v1/models')) {
      send(res, 200, url.pathname === '/health' ? { ok: true } : { object: 'list', data: ['planner', 'grounder', 'verifier'].map((r) => ({ id: r, object: 'model', owned_by: 'stub' })) });
      return;
    }
    if (req.method !== 'POST' || url.pathname !== '/v1/chat/completions') {
      send(res, 404, { error: { message: `stub-llm: no route ${req.method} ${url.pathname}`, type: 'not_found' } });
      return;
    }
    const tooLarge = () => {
      res.setHeader('connection', 'close');
      send(res, 413, { error: { message: 'request too large', type: 'invalid_request_error' } });
      req.resume(); // drain the rest so the response reaches the client
    };
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) { tooLarge(); return; }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      if (res.writableEnded) return;
      size += c.length;
      if (size > MAX_BODY_BYTES) { chunks.length = 0; tooLarge(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (res.writableEnded) return;
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (e) {
        send(res, 400, { error: { message: `invalid JSON: ${e.message}`, type: 'invalid_request_error' } });
        return;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        send(res, 400, { error: { message: 'the body must be a JSON object', type: 'invalid_request_error' } });
        return;
      }
      if (body.stream) {
        send(res, 400, { error: { message: 'stub-llm does not stream', type: 'invalid_request_error' } });
        return;
      }
      const n = ++seq;
      let role = 'unknown';
      let content;
      try {
        const out = answer(body);
        role = out.role;
        content = JSON.stringify(out.value);
        log(`stub-llm #${n} ${role} (model ${body.model}, ${body.response_format?.type ?? 'no response_format'}): ${summary(out.role, out.value)}`);
      } catch (e) {
        log(`stub-llm #${n} ${role}: error ${e.stack ?? e}`);
        send(res, 500, { error: { message: `stub-llm: ${e.message}`, type: 'server_error' } });
        return;
      }
      const prompt = (body.messages ?? []).map((m) => textOf(m.content)).join('\n');
      const usage = { prompt_tokens: estimateTokens(prompt), completion_tokens: estimateTokens(content) };
      send(res, 200, {
        id: `chatcmpl-stub-${n}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: String(body.model ?? 'stub'),
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { ...usage, total_tokens: usage.prompt_tokens + usage.completion_tokens },
      });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve({ server, port: server.address().port });
    });
  });
}

function portFrom(argv, env) {
  const i = argv.indexOf('--port');
  const raw = i >= 0 ? argv[i + 1] : env.STUB_LLM_PORT;
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n > 65535) throw new Error(`stub-llm: bad port ${JSON.stringify(raw)}`);
  return n;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { server, port } = await startStubServer({ port: portFrom(process.argv.slice(2), process.env) });
  process.stdout.write(`stub-llm listening on http://127.0.0.1:${port}/v1\n`);
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
