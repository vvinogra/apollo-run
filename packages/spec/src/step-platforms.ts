/** `platform:` on a step: which steps of a compiled test run on the devices it got. */
import type { CompiledTest, ResolvedStep } from './compile.js';
import type { Platform } from './schema.js';

/**
 * `test` as it runs on these devices: without the steps limited to another platform. `platformOf`
 * gives the platform of a role's device (undefined: the default device of a one-device test). The
 * same object when nothing is left out.
 */
export function testForPlatforms(test: CompiledTest, platformOf: (role: string | undefined) => Platform | undefined): CompiledTest {
  let dropped = false;
  const runs = (s: ResolvedStep): boolean => {
    if (s.platform === undefined) return true;
    const platform = platformOf(s.device ?? test.devices?.[0]?.role);
    // An unknown platform (a test double without a device) runs the step.
    if (platform === undefined || platform === s.platform) return true;
    dropped = true;
    return false;
  };
  // A test built in code with a list missing is left for the run to reject.
  const keep = (steps: ResolvedStep[]): ResolvedStep[] => (Array.isArray(steps) ? steps.filter(runs) : steps);
  const out = { ...test, setup: keep(test.setup), steps: keep(test.steps), expected_state: keep(test.expected_state), teardown: keep(test.teardown) };
  return dropped ? out : test;
}

/**
 * Why `planned` (testForPlatforms of `test`) must not run, if it must not: the devices it got leave
 * no step of `steps`, as when roles without `platform:` get devices every step is limited away from.
 */
export function noStepLeft(test: CompiledTest, planned: CompiledTest): string | undefined {
  if (!test.steps?.length || planned.steps?.length) return undefined;
  return 'no step is left to run on the devices it got, since every step is limited to another platform; give each role its platform: or pass --platform';
}
