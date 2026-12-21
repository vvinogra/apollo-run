#!/usr/bin/env node
// A/B: one action per planner turn against batched actions (models config batch_actions), run through
// the apollo-run MCP server's run_tests tool. Each arm gets its own server process with
// APOLLO_BATCH_ACTIONS set; arms alternate test by test so drift on the device hits both alike.
//
//   node benchmarks/batch-actions/ab.mjs --device emulator-5558 --reps 2 --batch 4 [--tests a,b] [--out dir]
//
// Writes <out>/runs.jsonl (one line per test run) and <out>/report.md (the comparison).
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, appendFileSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createWriteStream } from 'node:fs';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const { values: args } = parseArgs({
  options: {
    device: { type: 'string' },
    reps: { type: 'string', default: '2' },
    batch: { type: 'string', default: '4' },
    tests: { type: 'string' },
    out: { type: 'string', default: join(here, 'results', new Date().toISOString().replace(/[:.]/g, '-')) },
    report: { type: 'boolean', default: false },
  },
});
const out = resolve(args.out);
mkdirSync(out, { recursive: true });
const runsFile = join(out, 'runs.jsonl');

/** Test file (under tests/) -> env name (the app). */
const TESTS = {
  'contacts-add.yaml': 'contacts',
  'expense-add.yaml': 'expense',
  'recipe-add.yaml': 'recipes',
  'calendar-event.yaml': 'calendar',
  'tasks-add.yaml': 'tasks',
  'markor-note.yaml': 'markor',
};
const chosen = args.tests ? args.tests.split(',').map((t) => (t.endsWith('.yaml') ? t : `${t}.yaml`)) : Object.keys(TESTS);
const arms = [1, Number(args.batch)];

async function withServer(batch, fn) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(repo, 'packages', 'mcp', 'dist', 'bin.js')],
    cwd: here,
    env: { ...process.env, APOLLO_BATCH_ACTIONS: String(batch), APOLLO_ALLOW_HELPER_INSTALL: '1' },
    stderr: 'pipe',
  });
  // The server logs to stderr: kept in the output dir (an unread pipe would fill up and stall it).
  transport.stderr?.pipe(createWriteStream(join(out, 'server.log'), { flags: 'a' }));
  const client = new Client({ name: 'batch-ab', version: '1.0.0' });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

const structured = (res) => {
  if (res.isError) throw new Error(res.content?.map((c) => c.text).join('\n') ?? 'tool error');
  return res.structuredContent;
};

/** Every events.jsonl under `dir`. */
function eventFiles(dir) {
  if (!existsSync(dir)) return [];
  const found = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) found.push(...eventFiles(p));
    else if (name === 'events.jsonl') found.push(p);
  }
  return found;
}

/** Counts from a test's events.jsonl: planner turns, device actions, batches, time per phase. */
function metrics(file) {
  const m = { plans: 0, grounds: 0, acts: 0, actionsUsed: 0, batches: 0, batchedActions: 0, dropped: 0, droppedActions: 0, planMs: 0, performMs: 0, settleMs: 0, groundMs: 0 };
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'step-end') m.actionsUsed += e.step?.actionsUsed ?? 0;
    if (e.type !== 'agent') continue;
    const ev = e.event;
    if (ev.type === 'plan') m.plans++;
    else if (ev.type === 'act') m.acts++;
    else if (ev.type === 'batch') { m.batches++; m.batchedActions += ev.size; }
    else if (ev.type === 'batch-dropped') { m.dropped++; m.droppedActions += ev.dropped; }
    else if (ev.type === 'timing') {
      if (ev.phase === 'plan') m.planMs += ev.ms;
      else if (ev.phase === 'ground') { m.groundMs += ev.ms; m.grounds++; }
      else if (ev.phase === 'perform') m.performMs += ev.ms;
      else if (ev.phase === 'settle') m.settleMs += ev.ms;
    }
  }
  return m;
}

async function runOne(client, test, env, batch, rep) {
  let status = structured(await client.callTool({
    name: 'run_tests',
    arguments: { tests: [test], env, platform: 'android', ...(args.device ? { device: args.device } : {}), cache: 'off', install: false, waitS: 30 },
  }, { timeout: 120_000 }));
  while (status.state !== 'done') {
    status = structured(await client.callTool({ name: 'get_run', arguments: { runId: status.runId, waitS: 60 } }, { timeout: 120_000 }));
  }
  const verdict = status.tests[0] ?? {};
  const files = eventFiles(resolve(here, status.artifactsDir));
  const m = files.length ? metrics(files[0]) : {};
  const row = {
    test, batch, rep, runId: status.runId, outcome: status.outcome, status: verdict.status ?? null,
    message: (verdict.message ?? verdict.reason ?? '').slice(0, 300), durationMs: verdict.durationMs ?? status.durationMs,
    costUsd: status.cost?.usedUsd ?? null, ...m,
  };
  appendFileSync(runsFile, `${JSON.stringify(row)}\n`);
  console.log(`${test} batch=${batch} rep=${rep}: ${row.status} ${(row.durationMs / 1000).toFixed(0)} s, ${row.plans} planner turns, ${row.actionsUsed} actions, $${row.costUsd?.toFixed(3)}`);
  return row;
}

function report() {
  const all = readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  // A harness error a later run of the same test, arm and repetition replaced is left out.
  const key = (r) => `${r.test}|${r.batch}|${r.rep}`;
  const rows = all.filter((r) => r.status !== 'harness-error' || !all.some((o) => o !== r && key(o) === key(r) && o.status !== 'harness-error'));
  const by = (batch) => rows.filter((r) => r.batch === batch);
  const mean = (all) => {
    const xs = all.filter((x) => Number.isFinite(x));
    return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
  };
  const f = (n, d = 1) => (Number.isFinite(n) ? n.toFixed(d) : '-');
  const line = (label, batch) => {
    const r = by(batch);
    const passed = r.filter((x) => x.status === 'passed');
    return `| ${label} | ${passed.length}/${r.length} | ${f(mean(r.map((x) => x.durationMs / 1000)), 0)} s | ${f(mean(passed.map((x) => x.durationMs / 1000)), 0)} s | ${f(mean(r.map((x) => x.plans)))} | ${f(mean(r.map((x) => x.actionsUsed)))} | ${f(mean(r.map((x) => x.planMs / 1000)), 0)} s | $${f(mean(r.map((x) => x.costUsd ?? 0)), 3)} | ${r.reduce((a, x) => a + (x.batches ?? 0), 0)} / ${r.reduce((a, x) => a + (x.dropped ?? 0), 0)} |`;
  };
  const batchArm = Math.max(...rows.map((r) => r.batch));
  const lines = [
    '# Batched actions A/B (via the apollo-run MCP server, run_tests)',
    '',
    '| Arm | Passed | Mean time | Mean time (passed) | Planner turns | Actions | Planning time | Cost | Batches / dropped |',
    '|---|---|---|---|---|---|---|---|---|',
    line('1 action per turn', 1),
    line(`up to ${batchArm} per turn`, batchArm),
    '',
    '## Per test',
    '',
    '| Test | Arm | Status | Time | Planner turns | Actions | Cost | Batches / dropped |',
    '|---|---|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.test} | ${r.batch} | ${r.status} | ${f(r.durationMs / 1000, 0)} s | ${r.plans} | ${r.actionsUsed} | $${f(r.costUsd ?? 0, 3)} | ${r.batches ?? 0} / ${r.dropped ?? 0} |`),
  ];
  writeFileSync(join(out, 'report.md'), `${lines.join('\n')}\n`);
  console.log(lines.join('\n'));
}

/** Runs already recorded in runs.jsonl (not harness errors), as "test|batch|rep": a restarted run skips them. */
const done = new Set(existsSync(runsFile)
  ? readFileSync(runsFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.status !== 'harness-error').map((r) => `${r.test}|${r.batch}|${r.rep}`)
  : []);

if (!args.report) {
  const reps = Number(args.reps);
  for (let rep = 1; rep <= reps; rep++) {
    for (const [i, test] of chosen.entries()) {
      // Alternate which arm goes first, so neither always meets the app as the other left it.
      const order = (rep + i) % 2 === 0 ? arms : [...arms].reverse();
      for (const batch of order) {
        if (done.has(`${test}|${batch}|${rep}`)) continue;
        try {
          await withServer(batch, (client) => runOne(client, test, TESTS[test], batch, rep));
        } catch (err) {
          appendFileSync(runsFile, `${JSON.stringify({ test, batch, rep, status: 'harness-error', message: String(err?.message ?? err).slice(0, 300), durationMs: 0 })}\n`);
          console.error(`${test} batch=${batch} rep=${rep}: harness error: ${err?.message ?? err}`);
        }
        // Back to the launcher between runs, so each test starts its app the same way.
        if (args.device) spawnSync('adb', ['-s', args.device, 'shell', 'input', 'keyevent', 'KEYCODE_HOME']);
      }
    }
  }
}
report();
