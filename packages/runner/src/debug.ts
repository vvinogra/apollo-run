import path from 'node:path';
import type { FlashEvent } from '@apollo-run/agent';
import type { Runner } from '@apollo-run/devices';
import type { CallRecord } from '@apollo-run/providers';
import type { CompiledTest } from '@apollo-run/spec';
import { formatDuration, formatUsd } from './budget-report.js';
import { oneLine } from './progress.js';
import type { StepPhase, TestEvent } from './run-test.js';

/**
 * Debug lines (`apollo-run run --debug`, `APOLLO_DEBUG=1`; openspec/specs/cli-setup, "Debug output
 * of a run"): what a run loaded and did, for the person who has to find out why it did something
 * else than expected.
 *
 * A `DebugLog` gets one line's text; the CLI prefixes it (`debug: +12.345s `) and writes it to
 * stderr. It is optional everywhere it is passed: without it nothing is built (call sites use
 * `debug?.(...)`, so the message is not even formatted) and no listener is attached.
 *
 * What a line may hold is fixed here and at the call sites: paths, names, counts, durations, an
 * action's type and where it points, a step's text as the test file has it (a secret is a
 * `${secrets.x}` placeholder there), a verdict and its message (scrubbed by runTest). Never a
 * prompt, a model's reasoning (`plan`, `think`, `notes`, a grounder's or verifier's reason), an
 * observation, a screenshot or the text an action types. runFromOptions also passes every line
 * through the run's scrubber, and `debugLine` makes it one line with no control character or
 * escape sequence.
 */
export type DebugLog = (message: string) => void;

/** Longest debug line (code units; a cut one ends in `…`). */
export const MAX_DEBUG_LINE = 500;
/** Longest quoted text (a step's text, a target's description, a message) inside a debug line. */
export const MAX_DEBUG_TEXT = 160;

/** `text` as one printable debug line. */
export const debugLine = (text: string): string => oneLine(text, MAX_DEBUG_LINE);

const quote = (text: string): string => JSON.stringify(oneLine(text, MAX_DEBUG_TEXT));
const point = (p: { x: number; y: number } | undefined): string => (p ? `(${Math.round(p.x)}, ${Math.round(p.y)})` : '');

/** The phase a step of `test` with this position in the executed sequence belongs to (see StepRecord.index). */
export function stepPhase(test: Pick<CompiledTest, 'setup' | 'steps' | 'expected_state' | 'teardown'>, index: number): StepPhase | 'after' {
  if (index < test.setup.length) return 'setup';
  if (index < test.setup.length + test.steps.length) return 'steps';
  // After the steps, as runTest plans them: a check-only step when expected_state has text and no
  // step is an action, the expected_state asserts, then teardown.
  const asserts = test.expected_state.filter((s) => s.kind === 'assert').length;
  const past = index - test.setup.length - test.steps.length;
  const hasText = test.expected_state.some((s) => s.kind === 'action');
  const hasActionStep = test.steps.some((s) => s.kind === 'action');
  const check = hasText && !hasActionStep ? 1 : 0;
  if (past < check) return 'check';
  if (past < check + asserts) return 'expected';
  return past < check + asserts + test.teardown.length ? 'teardown' : 'after';
}

/** What an action does, without what it types: its type and where it points or what it names. */
function describeAction(action: { type: string } & Record<string, unknown>): string {
  const p = (key: string): string => point(action[key] as { x: number; y: number } | undefined);
  switch (action.type) {
    case 'tap':
    case 'long_press':
      return `${action.type} ${p('target')}`;
    case 'swipe':
    case 'drag':
      return `${action.type} ${p('from')} to ${p('to')}`;
    case 'pinch':
      return `pinch ${p('center')}`;
    case 'input_text':
      return `input_text (${typeof action.text === 'string' ? action.text.length : 0} characters)`;
    case 'press_key':
      return `press_key ${String(action.key)}`;
    case 'launch_app':
    case 'kill_app':
    case 'set_permissions':
      return `${action.type} ${String(action.appId)}`;
    case 'rotate':
      return `rotate ${String(action.orientation)}`;
    case 'wait':
      return `wait ${typeof action.ms === 'number' ? `${action.ms}ms` : ''}`.trim();
    default:
      // A deep link's url, a locale, a location, an image path: named by type only.
      return action.type;
  }
}

/** One agent event as a debug line, or undefined for what a debug log has no use for. */
function agentLine(event: FlashEvent): string | undefined {
  switch (event.type) {
    case 'observe':
      return `observe: screen ${event.hash.slice(0, 12)}`;
    case 'plan': {
      const d = event.decision.decision;
      if (d.status !== 'act') return `plan (${event.modelId}): ${d.status}`;
      const target = 'target' in d.action && d.action.target ? ` ${quote(d.action.target.description)}` : '';
      return `plan (${event.modelId}): ${d.action.type}${target}`;
    }
    case 'ground':
      return `ground ${quote(event.target.description)}: ${event.grounding.kind}${'point' in event.grounding ? ` ${point(event.grounding.point)}` : ''}`;
    case 'validate':
      return `validate ${quote(event.target.description)}: ${event.outcome}`;
    case 'act':
      return `act: ${describeAction(event.action)}`;
    case 'action-failed':
      return `action failed (${event.cause}): ${event.intent.type}: ${quote(event.error)}`;
    case 'policy-violation':
      return `policy violation: ${quote(event.violation)}`;
    case 'stuck':
      return `stuck: ${event.noChange} observations without change, ${event.repeats} repeated actions`;
    case 'verify':
      return `verify (${event.modelId}): ${event.verdict}`;
    case 'secret-literal':
      return `secret typed as a literal: ${event.secret}`;
    case 'secret-too-short':
      return `secret too short to redact: ${event.secret ?? `${event.length} characters`}`;
    case 'context':
      return `context (${event.role}): prompt reduced to about ${event.tokens} tokens (budget ${event.budget})`;
    default:
      return undefined;
  }
}

/**
 * The debug line of one test event (without the `test <id>:` it is printed under), or undefined.
 * `test` gives a step's phase.
 */
export function debugEventLine(test: CompiledTest, event: TestEvent): string | undefined {
  switch (event.type) {
    case 'step-start':
      return `step ${event.index + 1} (${stepPhase(test, event.index)}) ${event.kind}${event.device ? ` on ${event.device}` : ''}: ${quote(event.text)}`;
    case 'agent': {
      const line = agentLine(event.event);
      return line === undefined ? undefined : `step ${event.index + 1}${event.source === 'cache' ? ' (replayed)' : ''} ${line}`;
    }
    case 'replay':
      if (event.status === 'attempt') return `step ${event.index + 1} replay cache: entry found, replaying`;
      if (event.status === 'heal-queued') return `step ${event.index + 1} replay cache: heal queued (${event.actions} actions)`;
      return `step ${event.index + 1} replay cache: ${event.status} (${event.actions} actions replayed)${event.reason ? `: ${quote(event.reason)}` : ''}`;
    case 'step-end': {
      const s = event.step;
      return `step ${s.index + 1} ended: ${s.status} in ${formatDuration(s.durationMs)}, ${s.actionsUsed} action${s.actionsUsed === 1 ? '' : 's'}, ${formatUsd(s.meteredCostUsd)}: ${quote(s.message)}`;
    }
    case 'assertion': {
      const a = event.assertion;
      return `step ${a.index + 1} assert (${a.phase}): ${a.status} in ${formatDuration(a.durationMs)}: ${quote(a.message)}`;
    }
    case 'recording':
      return `recording: ${quote(event.message)}`;
    case 'video':
      return `video kept: ${event.file}`;
    default:
      return undefined;
  }
}

/** One model call as the run's meter recorded it: role, model, time, tokens, cost, never the prompt or the reply. */
export function debugCallLine(r: CallRecord): string {
  const where = [r.testId !== undefined ? `test ${r.testId}` : '', r.step !== undefined ? r.step : ''].filter(Boolean).join(', ');
  return `model call: ${r.role} ${r.modelId} ${formatDuration(r.durationMs)}, ${r.usage.inputTokens} in / ${r.usage.outputTokens} out, ${formatUsd(r.usage.costUsd)}`
    + `${r.priceSource === 'unknown' ? ' (no price known)' : ''}${r.attempt > 1 ? `, repair try ${r.attempt}` : ''}${r.outcome && r.outcome !== 'ok' ? `, ${r.outcome}` : ''}${where ? ` (${where})` : ''}`;
}

/**
 * `run` with a debug line for each command it ran: the program's name and its arguments, how it
 * ended and how long it took, never its output. For the commands that only read (the doctor's
 * version and list calls, the device listing): a run's own host commands are not traced, since
 * their arguments can carry what a test types.
 */
export function tracedRunner(run: Runner, debug: DebugLog, label = 'ran'): Runner {
  return async (file, args, opts) => {
    const command = oneLine([path.basename(file), ...args].join(' '), MAX_DEBUG_TEXT);
    const started = performance.now();
    const took = (): string => `${Math.round(performance.now() - started)}ms`;
    try {
      const result = await run(file, args, opts);
      debug(`${label}: ${command}: exit ${result.code}${result.timedOut ? ' (timed out)' : ''} in ${took()}`);
      return result;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      debug(`${label}: ${command}: ${code === 'ENOENT' ? 'not found' : `failed (${oneLine(err instanceof Error ? err.message : String(err), MAX_DEBUG_TEXT)})`} in ${took()}`);
      throw err;
    }
  };
}
