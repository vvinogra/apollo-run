# @appolo/assertions

Deterministic `assert:` steps. A selector engine finds nodes in the live UI hierarchy and
evaluators decide pass or fail from an `Observation` alone. Nothing here takes a model client,
so an assertion never makes a model call. Requirements:
`openspec/changes/add-deterministic-assertions/`.

```ts
import { waitForAssertion } from '@appolo/assertions';

const r = await waitForAssertion(driver, { visible: 'role:button "Sign in"' }, { timeoutMs: 5000, signal });
// { passed, reason, attempts, elapsedMs }
```

## Selectors

A selector is a string from the test file. One without a known prefix is plain text.

| Form | Matches |
| --- | --- |
| `Home` | text or label equal to `Home` (both trimmed, case-sensitive); if nothing matches, the same compared case-insensitively |
| `text:Sign in` | text or label exactly `Sign in` (trimmed, case-sensitive, no fallback) |
| `contains:sign` | text or label containing `sign`, case-insensitive |
| `id:login` | resource id (Android) or accessibility identifier (iOS) equal to `login`; on Android `com.app:id/login` also matches `id:login` |
| `role:button` | nodes whose role is `button` (case-insensitive) |
| `role:button "Sign in"` | role `button` and plain-text match on `Sign in` |

`Total: 5` is plain text because `Total` is not a prefix. To match text that starts with a
prefix, use `text:`, as in `text:id:x`. Empty values and `role:` without a role are
`SelectorSyntaxError`s.

Code can pass a structured `Selector` (`{ id, text, contains, plain, role }`) to `findNodes`;
every field set must match.

Only on-screen nodes match: bounds with non-zero width and height that, when the observation
carries the screen size, overlap the screen. Enabled or disabled does not matter. Several matches
are not an error.

## Assertions

| Assertion | Passes when |
| --- | --- |
| `visible: <selector>` | at least one node matches |
| `not_visible: <selector>` | no node matches |
| `text_equals: {target, value}` | a node matching `target` has text (or, without text, label) equal to `value`, both trimmed |
| `app_in_foreground: <app id>` | the foreground app id is exactly that |
| `checked: <selector>` | a node matching it has `checked: true` |

`evaluateAssertion(assertion, observation)` checks one observation.
`waitForAssertion(driver, assertion, { timeoutMs = 5000, pollMs = 300, signal })` observes,
evaluates and polls until the assertion passes or the timeout runs out; the last poll lands on the
deadline. It uses only `driver.observe`. A malformed selector throws before the device is touched;
abort rejects with the signal's reason.

Making a failed assertion fail the test whatever the model says is the runner's job.
