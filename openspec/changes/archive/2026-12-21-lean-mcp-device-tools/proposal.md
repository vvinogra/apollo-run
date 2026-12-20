## Why
The device tools are what a host agent calls most, and they cost more to load and are harder to aim with than they need to be:

- `act`'s input schema is a union of 22 action variants (one `oneOf`, ten `anyOf`, 22 `const`): 11 KB of the 49 KB a host loads for the 23 tools. Some hosts and models handle a union poorly, and `target` is spelled out once per action that takes one.
- Descriptions repeat policy (which opt-in lifts what, where the user sets it, that host mode needs no model) that an agent needs only when a call is refused, and the refusal can say it then.
- A screenshot is smaller than the screen it shows (iOS points against pixels, a scaled-down image), and nothing says by how much: an agent that reads a position off the image taps the wrong place.
- A screenshot over 1.5 MiB is withheld, although the drivers can take it at a lower JPEG quality.
- `observe` sends the screenshot on every call by default (about 1,500 tokens each), though the element list is what the agent acts on.

## What Changes
- **`act`'s `action` is one flat object.** A valid call keeps its shape: `act { session, action: { type: "tap", target: { index: 12 } } }`. The schema of `action` is no longer a union of 22 variants: `type` is an enum whose description holds one line per action, every other field is defined once and optional, with the actions that use it, and `target` and `to` are one object with optional `index`, `x` and `y`. It holds no `oneOf`, `anyOf`, `allOf`, `const` or `$ref`, and is generated from the planner's `ACTION_VARIANTS`, the host overrides and `HOST_ACTION_DESCRIPTIONS`, as the per-type rules are. A `null` in an optional field counts as left out.
- **Invalid `act` calls say how to fix them.** After the flat parse the action is checked against its type's own rule, as strictly as before. A field the type does not use, a missing field or a bad target fails with `invalid:`, naming the action and the field, with a one-line example of a valid call.
- **Shorter tool text, policy in refusals.** Descriptions keep what an agent needs to choose and call the tool. A refusal says what was refused, why and what to do next; one an opt-in would lift names that opt-in and where the user sets it. A test keeps the tools within a byte budget.
- **Screenshots say their size.** A screenshot comes with its pixel `width` and `height` (read from the PNG or JPEG header) and `scale`, the factor that turns image pixels into `screen` units, in `observe`, `act`, `wait_for` and `inspect_trace`.
- **A smaller screenshot instead of none.** One over the limit is taken once more at JPEG quality 40 (`Driver.observeAtQuality`, a TypeScript-only addition over the existing RPC) and the result says so.
- **`observe` sends the image when it helps (breaking default).** With `includeScreenshot` left out it sends the screenshot on the session's first one, when the foreground app changed and when the element list is sparse; otherwise the element list alone, saying how to get the image. `true` always sends it, `false` never.
- **`apiVersion` 3.**

## Decisions
- **A flat `action` object, not fields at the top level of `act`.** Hoisting the fields next to `session` would save one level per call, but the action would stop being a thing of its own. Kept as one object, a tool can take a list of them: a later change adds `actions`, an array of the same object, beside `action`. So the schema (`HostActionArg`) and the per-type check (`hostAction`, which looks at no session and no device) are each one exported piece. Valid calls keep their shape, and recording does not change: the server still builds the per-type action (`HostAction`) from the call, and `save_as_test` reads that.
- **"Changed since the last screenshot", not "since the last observation".** `act` and `wait_for` observe too. Had the rule compared with the previous observation, an `act` between two `observe` calls would use the change up and the agent would never see the new app. The session remembers the foreground app of the last screenshot it sent, whichever tool sent it.
- **Sparse means few elements that say something.** The element list keeps every on-screen node that has a text, a label, a hint, an id or looks interactive. Android framework containers all have ids, and System UI and the keyboard add labelled nodes of their own, so a count of listed elements says little. The rule counts listed elements with a text, a label or a hint in the foreground app's own window, and under 5 is sparse: a canvas, a game, a map, a WebView or Flutter screen without semantics.

## Out of scope
- Tool groups and renaming tools.
- The planner's own schema and prompt text (`packages/agent`), `proto/` and the native drivers.
- `run_tests`, `get_run` and `stop_run` (another change edits them).

## Impact
- Code: `packages/mcp` (the host tools, `host-action.ts`, `image-size.ts`, the trace reader, the server instructions); `packages/devices` gains the optional `Driver.observeAtQuality`.
- Specs: `mcp-server`.
- Clients: `observe` no longer sends an image on every call, so `apiVersion` is 3. A valid `act` call keeps its shape; an invalid one gets a different error text.
- Docs: `docs/mcp.md`, the MCP README, the README's MCP section and the skills.
