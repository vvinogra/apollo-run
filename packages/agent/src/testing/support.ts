import { LlmClient, type CostMeter } from '@appolo/providers';
import { fakeFactory, type FakeStep } from '@appolo/providers/dist/test-support/fake.js';
import type { Observation, UiNode } from '@appolo/devices';

export const PLANNER_MODEL = 'anthropic/fake-planner';
export const GROUNDER_MODEL = 'google/fake-grounder';
export const VERIFIER_MODEL = 'anthropic/fake-verifier';

/**
 * A real LlmClient over the providers fake model: planner, grounder and verifier roles use different
 * models. A role with no script has no reply: calling it fails the test's step with an error.
 * `meter` charges the calls to a shared meter (a run's); `pricing` prices the fake models in USD
 * per million tokens (unpriced, every call costs $0).
 */
export function fakeLlm(
  script: { planner?: FakeStep[]; grounder?: FakeStep[]; verifier?: FakeStep[] },
  opts: { meter?: CostMeter; pricing?: Record<string, { input: number; output: number }> } = {},
) {
  const fake = fakeFactory({ [PLANNER_MODEL]: script.planner ?? [], [GROUNDER_MODEL]: script.grounder ?? [], [VERIFIER_MODEL]: script.verifier ?? [] });
  const llm = new LlmClient({
    config: {
      default: PLANNER_MODEL,
      roles: { grounder: { model: GROUNDER_MODEL }, verifier: { model: VERIFIER_MODEL } },
      ...(opts.pricing ? { pricing: opts.pricing } : {}),
    },
    env: {},
    ...(opts.meter ? { meter: opts.meter } : {}),
    modelFactory: fake.factory,
    runtime: { sleep: async () => {}, random: () => 0.5, warn: () => {} },
  });
  return { llm, calls: fake.calls };
}

export const reply = (value: unknown): FakeStep => ({ text: JSON.stringify(value) });

let next = 0;
export function node(partial: Partial<UiNode> & { bounds?: UiNode['bounds'] }): UiNode {
  return { index: next++, role: 'android.widget.TextView', bounds: { x: 0, y: 0, width: 100, height: 50 }, enabled: true, children: [], ...partial };
}

export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);

/** `null` screen: the driver reported no screen size. */
export function observation(hierarchy: UiNode[], screen: Observation['screen'] | null = { width: 1080, height: 2400 }): Observation {
  return { screenshot: PNG, hierarchy, foregroundApp: 'com.example.app', takenAt: 0, ...(screen ? { screen } : {}) };
}

export const signal = (): AbortSignal => new AbortController().signal;

/** All text the model saw in one request (system prompt and user parts). */
export function promptOf(call: { options: { prompt: unknown } }): string {
  return JSON.stringify(call.options.prompt);
}
