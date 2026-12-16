## Why
In the AndroidWorld benchmark run, 5 of 116 tasks ended on one slow or empty model reply: a planner call that timed out, or a reply with no text, ended the step as error although the next try would most likely have worked. Transient HTTP errors were already retried; timeouts and empty replies were not.

## What Changes
- A call that times out gets one more try with a fresh timeout (not more: each try can take the whole timeout), when `retry.maxAttempts` allows a second try. A call the test aborted is never retried.
- A reply with no text, not cut off by the token limit or a content filter, is asked again within `retry.maxAttempts`; the empty reply is paid for and recorded. Structured output's single repair retry stays for replies that are wrong, not empty.
- Each new try reserves its estimated cost again, so a retry respects the budget.

## Impact
- `packages/providers` (`LlmClient.request`) and tests; runner tests of hung providers.
- Spec: `model-routing`, requirement "Bounded calls".
