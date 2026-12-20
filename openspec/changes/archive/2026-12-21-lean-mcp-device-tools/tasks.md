No bead ids: this checkout has no beads database.

## 1. Flat `act`
- [x] 1.1 `host-action.ts`: the flat action schema (`HostActionArg`) generated from `ACTION_VARIANTS`, the host overrides and `HOST_ACTION_DESCRIPTIONS`; the per-type rule (`HostAction`) kept as it was
- [x] 1.2 `hostAction`: the per-type check after the flat parse, with `invalid:` messages that name the action, the field and a valid example; it reads no session and no device
- [x] 1.3 `act`'s `action` is `HostActionArg`; both pieces are exported from `host.ts` for a tool that takes several actions
- [x] 1.4 Tests: no union keyword in the schema; every action type and field is in it; each example is valid; the invalid messages; `null` is left out; a list of actions parsed and checked with the two pieces

## 2. Shorter tool text
- [x] 2.1 Descriptions of the host tools, `inspect_trace`, `list_tests`, `version` and `diagnose` keep what is needed to choose and call the tool
- [x] 2.2 Refusals say what was refused, why and what to do next, naming the opt-in and the user-level config
- [x] 2.3 Tests: the byte budget for all tools and for `act`; no description in an output schema; no description says where an opt-in is set

## 3. Screenshots
- [x] 3.1 `image-size.ts`: PNG and JPEG (baseline, progressive) size from the header, and the scale to `screen` units; tests with real images
- [x] 3.2 `width`, `height`, `scale` and `quality` with every screenshot of `observe`, `act` and `wait_for`; `width`, `height` and `scale` in `inspect_trace`
- [x] 3.3 `Driver.observeAtQuality` (TypeScript only); a screenshot over the limit is taken again at quality 40
- [x] 3.4 `observe` decides about the screenshot when `includeScreenshot` is left out; tests for each branch

## 4. Interface
- [x] 4.1 `apiVersion` 3
- [x] 4.2 Docs, the READMEs and the skills
