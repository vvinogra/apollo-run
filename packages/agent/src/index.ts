import type { Driver, DriverAction, Observation } from '@appolo/devices';

/** flash: one reactive loop, fast. pro: planner, validator and verifier, thorough. */
export type Profile = 'flash' | 'pro';

export interface StepResult {
  status: 'passed' | 'failed' | 'inconclusive';
  actions: ResolvedAction[];
  reason: string;
  usage: { inputTokens: number; outputTokens: number; costUsd: number };
}

/** An action plus the selector that found its target, so replay can re-find it. */
export interface ResolvedAction {
  action: DriverAction;
  selector?: { id?: string; text?: string; label?: string; role?: string; index?: number };
  before: string; // screenshot hash
  after: string;
}

/** Independent of the planner: never the same call that chose the action. */
export interface Verifier {
  judge(goal: string, before: Observation, after: Observation, signal?: AbortSignal): Promise<{ verdict: 'pass' | 'fail' | 'unsure'; reason: string }>;
}

export interface Agent {
  runStep(goal: string, driver: Driver, opts: { profile: Profile; signal: AbortSignal; maxActions: number }): Promise<StepResult>;
}
