// Test fixture: a run as `appolo run` writes it. summary.json comes from the runner's own
// runSummaryJson, so a change to its shape shows up here; events.jsonl lines have the shape the
// CLI sink (packages/cli/src/sink.ts) writes, screenshots replaced by `{ file, bytes }`.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runSummaryJson, type ReportRun } from '@appolo/runner';

/** Screen text that is also HTML: it must stay text in the report. */
export const HOSTILE = '<img src=x onerror="alert(1)"><script>alert(2)</script>';

/** PNG signature plus a marker, enough for content checks. */
export const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fixture')]);

const source = { file: 'tests/login.yaml', line: 3, flows: [] };

/** The `login` test's events: two steps, the second failing, a hostile screen text, a secret-omitted screenshot. */
export const LOGIN_EVENTS: unknown[] = [
  { type: 'step-start', index: 0, kind: 'action', text: 'Open the login screen', source },
  { type: 'agent', index: 0, event: { type: 'observe', observation: { screenshot: { file: 'screenshot-0001.png', bytes: 15 }, hierarchy: [], foregroundApp: 'com.example', takenAt: 1 }, hash: 'a' } },
  { type: 'agent', index: 0, event: { type: 'plan', decision: { plan: '[→ open]', think: 'The app shows a splash; tap Sign in', decision: { status: 'act', action: { type: 'tap' } } }, modelId: 'm' } },
  { type: 'agent', index: 0, event: { type: 'act', action: { type: 'tap', target: { x: 120.4, y: 640 } } } },
  { type: 'agent', index: 0, event: { type: 'observe', observation: { screenshot: { file: 'screenshot-0002.png', bytes: 15 }, hierarchy: [], foregroundApp: 'com.example', takenAt: 2 }, hash: 'b' } },
  { type: 'step-end', step: { index: 0, kind: 'action', text: 'Open the login screen', source, status: 'passed', message: 'done', usage: {}, meteredCostUsd: 0.01, actionsUsed: 1, durationMs: 4200 } },
  { type: 'step-start', index: 1, kind: 'action', text: 'Type ${secrets.password} and sign in', source },
  { type: 'agent', index: 1, event: { type: 'observe', observation: { screenshot: { omitted: 'secret', bytes: 15 }, hierarchy: [], foregroundApp: 'com.example', takenAt: 3 }, hash: 'c' } },
  { type: 'agent', index: 1, event: { type: 'act', action: { type: 'input_text', text: '***' } } },
  { type: 'agent', index: 1, event: { type: 'action-failed', intent: { type: 'tap' }, error: 'no element', cause: 'grounding' } },
  { type: 'agent', index: 1, event: { type: 'plan', decision: { plan: 'p', think: HOSTILE, decision: { status: 'failed', reason: 'stuck', severity: null } }, modelId: 'm' } },
  { type: 'step-end', step: { index: 1, kind: 'action', text: 'Type ${secrets.password} and sign in', source, status: 'failed', message: `Screen says ${HOSTILE}`, usage: {}, meteredCostUsd: 0.02, actionsUsed: 1, durationMs: 15000 } },
  { type: 'assertion', assertion: { index: 1, phase: 'steps', text: '{"visible":"Welcome"}', source, status: 'failed', message: 'not visible', durationMs: 5 } },
  'not an object',
  { type: 'result', result: { testId: 'login', status: 'failed', message: `Screen says ${HOSTILE}`, durationMs: 42000 } },
];

export const RUN: ReportRun = {
  suiteName: 'smoke',
  startedAt: '2026-12-13T10:00:00.000Z',
  durationMs: 65_000,
  filePathPrefix: 'e2e/tests',
  tests: [
    {
      testId: 'login',
      status: 'failed',
      message: `Screen says ${HOSTILE}`,
      durationMs: 42_000,
      file: 'login.yaml',
      artifacts: ['artifacts/tests/login/events.jsonl', 'artifacts/tests/login/screenshot-0001.png', 'artifacts/tests/login/screenshot-0002.png'],
    },
    {
      testId: 'auth/signup[0]',
      status: 'passed',
      flaky: true,
      flakyFailures: ['first attempt failed'],
      message: 'ok',
      durationMs: 20_000,
      file: 'auth/signup.yaml',
      params: { plan: 'free' },
      artifacts: ['artifacts/tests/auth/signup[0]/events.jsonl', 'artifacts/attempts/2/auth/signup[0]/events.jsonl'],
    },
  ],
  notStarted: [{ testId: 'logout', notStarted: 'cancelled' }],
};

const jsonl = (records: unknown[]): string => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

/** Write the fixture run into `dir` (summary.json at the top, as `appolo run --artifacts dir` does). */
export async function writeRun(dir: string, run: ReportRun = RUN): Promise<void> {
  await mkdir(path.join(dir, 'tests', 'login'), { recursive: true });
  await mkdir(path.join(dir, 'attempts', '2', 'auth', 'signup[0]'), { recursive: true });
  await writeFile(path.join(dir, 'summary.json'), `${JSON.stringify(runSummaryJson(run), null, 2)}\n`);
  await writeFile(path.join(dir, 'tests', 'login', 'events.jsonl'), `${jsonl(LOGIN_EVENTS)}{broken\n`);
  await writeFile(path.join(dir, 'tests', 'login', 'screenshot-0001.png'), PNG);
  await writeFile(path.join(dir, 'tests', 'login', 'screenshot-0002.png'), PNG);
  await writeFile(path.join(dir, 'attempts', '2', 'auth', 'signup[0]', 'events.jsonl'), jsonl([
    { type: 'step-start', index: 0, kind: 'action', text: 'Sign up', source },
    { type: 'step-end', step: { index: 0, kind: 'action', text: 'Sign up', source, status: 'passed', message: 'ok', usage: {}, meteredCostUsd: 0, actionsUsed: 0, durationMs: 900 } },
  ]));
}
