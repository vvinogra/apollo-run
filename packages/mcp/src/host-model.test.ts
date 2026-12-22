// What an answer that does not fit is told (host-model.ts), against the planner's real schema. The
// questions themselves are tested through the server: runs.test.ts and e2e.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlannerDecision } from '@apollo-run/agent';
import { answerProblems } from './host-model.js';

const problems = (decision: unknown): string[] => {
  const parsed = PlannerDecision.safeParse({ plan: '', think: '', decision });
  assert.equal(parsed.success, false);
  return answerProblems(parsed.error!.issues);
};

test('an answer that does not fit names the field of the variant it chose, not every variant', () => {
  assert.deepEqual(problems({ status: 'act', action: { type: 'launch_app' } }), ['decision.action.appId: Invalid input: expected string, received undefined']);
  assert.deepEqual(problems({ status: 'act' }), ['decision.action: Invalid input: expected object, received undefined']);
  assert.deepEqual(problems({ status: 'done' }), ['decision.reason: Invalid input: expected string, received undefined']);
});

test('an unknown status or action type gets the list of the known ones', () => {
  assert.deepEqual(problems({ status: 'finished' }), ['decision.status: must be one of act, done, failed']);
  assert.match(problems({ status: 'act', action: { type: 'tapp' } })[0]!, /^decision\.action\.type: must be one of tap, long_press, /);
});
