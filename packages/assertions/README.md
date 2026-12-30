# @apollo-run/assertions

Deterministic `assert:` steps. A selector engine finds nodes in the live UI hierarchy and
evaluators decide pass or fail from an `Observation` alone. Nothing here takes a model client,
so an assertion never makes a model call. Requirements:
`openspec/specs/assertions/`.

```ts
import { waitForAssertion } from '@apollo-run/assertions';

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
| `id:login` | resource id (Android) or accessibility identifier (iOS) equal to `login`; `id:com.app:id/login` is the same as `id:login`, since the parsed hierarchy keeps only the short name |
| `role:button` | nodes whose role is `button` (case-insensitive; see [Roles](#roles)) |
| `role:button "Sign in"` | role `button` and plain-text match on `Sign in` |

`Total: 5` is plain text because `Total` is not a prefix. To match text that starts with a
prefix, use `text:`, as in `text:id:x`. Empty values and `role:` without a role are
`SelectorSyntaxError`s.

Code can pass a structured `Selector` (`{ id, text, contains, plain, role }`) to `findNodes`;
every field set must match.

Text comparisons trim and NFC-normalize both sides, so `Café` matches whether the app composes
the accent or not.

Only on-screen nodes match: not reported invisible by the driver (`is_visible_to_user: false`:
on Android a covered view, on iOS an element under the keyboard), bounds with non-zero width and height and, when the observation carries a screen size
with both sides above zero, bounds that overlap the screen. Enabled or disabled does not matter.
Several matches are not an error for `findNodes`, `visible` or `not_visible`.

## Roles

A role is what kind of control a node is. iOS gives its element type (`button`, `switch`,
`text_field`, `secure_text_field`, `text`, `cell`, ...). Android gives the class name the app
reports to accessibility, in snake_case (`button`, `switch`, `check_box`, `recycler_view`, or the
name of a custom view), and `text_field` for any field that can be edited.

These names find the same kind of control on both platforms, in either spelling:

| Written | or | Android | iOS |
| --- | --- | --- | --- |
| `checkbox` | `check_box` | `check_box` | `checkbox` |
| `radio` | `radio_button` | `radio_button` | `radio` |
| `image` | `image_view` | `image_view` | `image` |
| `slider` | `seek_bar` | `seek_bar` | `slider` |
| `progress` | `progress_bar` | `progress_bar` | `progress` |
| `text_field` | `edit_text` | `text_field`, `edit_text` | `text_field` |
| `toggle` | `toggle_button` | `toggle_button` | `toggle` |

`role:button` also finds an Android `image_button`; `role:image_button` finds only that.
`role:text` finds a label on both platforms (and an Android `text_view`). `role:text_view` is
narrower: an Android `TextView`, or on iOS a multi-line input or text area, never a label. That
iOS element has no edit flag, so `role:text_field` does not find it.
`button`, `switch` and `cell` are spelled the same, but not every list row is a `cell` on Android,
and a password field is a `secure_text_field` on iOS. An Android password field keeps the role
`text_field` and is also found by `role:secure_text_field`. Where a role differs, use `id:`, or
limit the step with `platform:`.

A role no element has matches nothing, so `not_visible: role:...` passes on it. Loading a test
fails on a name one typo from a known role (`role:checkbx`); any other unknown name is accepted,
since it may be a custom Android view. Under `not_visible`, loading warns about a name no platform
is known to have, and about a role one of the test's platforms does not have
(`role:image_button` in a test that also runs on iOS).

## Assertions

| Assertion | Passes when |
| --- | --- |
| `visible: <selector>` | at least one node matches |
| `not_visible: <selector>` | no node matches |
| `text_equals: {target, value}` | exactly one node matches `target` and its text or its label equals `value` (an iOS switch labelled `Wi-Fi` with value `1` passes for both) |
| `app_in_foreground: <app id>` or `{android, ios}` | the foreground app id is exactly that (the device platform's, for the pair) |
| `checked: <selector>` | exactly one node matches and it has `checked: true` |
| `unchecked: <selector>` | exactly one node matches and it has `checked: false`; a node with no checked state fails |
| `enabled: <selector>` | exactly one node matches and neither it nor a node above it is disabled |
| `disabled: <selector>` | exactly one node matches and it or a node above it is disabled |

`text_equals` and the state checks read one node, so a selector matching several fails with
`ambiguous selector (N matches)` and lists up to three; narrow it with `id:` or `role:`. Every
assertion except `app_in_foreground` fails with `hierarchy empty` on an observation whose
hierarchy is empty: that is no reading, not an empty screen. On a screen read only in part
(`hierarchyTruncated`), a missing element, `remember`'s too, is reported as not found in the part that
was read, and `not_visible` gives no verdict.

`evaluateAssertion(assertion, observation)` checks one observation.
`waitForAssertion(driver, assertion, { timeoutMs = 5000, pollMs = 300, finalReadingMs = 1000, signal })`
observes, evaluates and polls until the assertion passes or the timeout runs out; the last poll
lands on the deadline. The per-platform form of `app_in_foreground` needs
`opts.platform`. It uses only `driver.observe`, and each observe is told the time left before
the deadline (a second `budgetMs` argument) but gets a signal that aborts only after
`max(time left, finalReadingMs)`: the poll on the deadline has about 0 ms left, and a real capture
needs time, so that last observe may end up to `finalReadingMs` past the timeout and a failing
assertion still ends on a reading. On a screen that reads slowly this floor rises to 1.5 times the
slowest earlier reading of the same wait, up to 15 s. An observe that has not returned by then fails
the wait with `observe timed out`. (Starting the last poll `finalReadingMs` early instead would miss a screen
that settles just before the deadline.) A failing observe is
retried until the deadline (its error becomes the reason). `not_visible` passes only after two
consecutive non-empty readings at least `pollMs` apart both lack the element, so a screen that has
not rendered yet does not pass it; a pass on a frame with `stable: false` needs the next reading to
pass too. While a pass waits for confirmation the sleep is not shortened, so the wait may run up to
one `pollMs` past the timeout (plus `finalReadingMs` for that observe); a pass still unconfirmed then returns `passed: false` with
`unconfirmed: true` (no verdict). A malformed selector, a `timeoutMs` that is not a finite number
> 0 or a `pollMs` or `finalReadingMs` that is not a finite number >= 0 (`RangeError`), throws before the device is
touched; abort rejects with the signal's reason.

Making a failed assertion fail the test whatever the model says is the runner's job.
