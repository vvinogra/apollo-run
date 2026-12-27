# @apollo-run/agent

The agent loop: it runs one plain-language test step on a device. Requirements:
`openspec/specs/agent-loop/spec.md`. The runner calls `runFlashStep` for every action step of a
test (both profiles go through it), and the MCP server's host-agent `observe_device` and `act_on_device` tools reuse
its observation format, action schema and policy.

## The loop

1. **Observe.** `driver.waitForStable()` returns the screenshot, the UI hierarchy and the
   foreground app. `formatObservation` (`src/observation.ts`) turns the hierarchy into a compact,
   numbered element list: `[12] Button "Sign in" id="login" @(40,900,1000,120)`.
2. **Plan.** `plan` (`src/planner.ts`, role `planner`, prompt `prompts/planner.md`) gets the goal,
   the expected state, the element list, the screenshot and the compressed history, and returns
   one action from `ACTION_VARIANTS` (`src/intents.ts`) or a verdict (`done` or `failed`).
3. **Ground.** An action names its target by description and, when one element line clearly
   matches, by `[index]`. Without an index, `ground` (`src/grounder.ts`, role `grounder`) picks an
   element or a point on the screenshot.
4. **Act.** `intentToAction` turns the action into driver actions. The action policy
   (`flashPolicy`, `policyViolation`) refuses what needs an opt-in the run did not grant
   (clear-state, device-settings, biometrics, deep-links, set-permissions, leave-app) and anything
   outside the app under test except relaunching it. The runner grants leave-app to every test that
   does not set `stay_in_app: true`. Secret placeholders are resolved only for the
   driver (`src/secrets.ts`), and their values are redacted from every text the step keeps.

The loop ends on a verdict, on the step's action limit, or when the no-progress guard
(`src/progress.ts`) sees repeated actions that do not change the screen (cause `stuck`). In both
cases the planner first gets one verdict-only turn on the final screen.

## Profiles

| | flash (default) | pro |
| --- | --- | --- |
| Before each action | acts on the observation it planned on | `validateTarget` (`src/validator.ts`) checks the target on a fresh observation: in place or moved, it acts where the element is now; gone or ambiguous, it re-grounds once |
| Step verdict | the planner's `done` or `failed` | the planner's `failed`, or for `done`, `verify` (`src/verifier.ts`, role `verifier`): a separate call that did not choose the actions judges the final screen from the goal and a structured action history |

## Context

`src/context.ts` keeps every prompt under the configured token budget: older planner turns are
shortened, then folded into a deterministic summary (no model call, so a hostile screen cannot plant
instructions in it), and the planner, grounder and verifier prompts are each fitted before the call.
Every model call takes the step's `AbortSignal` and is charged to the test's budget through
`@apollo-run/providers`.

The planner also gets back, on each later turn of a step, its plan from the last turn and its `notes`:
what it chose to write down from earlier screens (values, names, text to type elsewhere). Blank notes, or
a "nothing new" placeholder such as "None", keep the earlier notes; other text replaces them. The plan
and the notes are scrubbed, then cut (2,000 and 4,000 characters), and each is shown as one JSON string
labelled as data, not instructions. Over the budget, the plan goes right after the history is
compacted; the notes are cut, then left out, only after every other reduction. Notes are model text
written from untrusted screens and do outlive them, unlike the history summary: the action policy still
applies, and the verifier never sees them.

## Events

`onEvent` reports each observation, plan, grounding, validation, action, verdict and model usage,
already scrubbed of secret values. The runner writes them to the test's `events.jsonl`, and the
report viewer and the MCP `inspect_trace` tool read them back.
