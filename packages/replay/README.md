# @apollo-run/replay

The replay cache: a passing test's resolved actions are stored per step, and later runs replay them
on the device with no model call (a step that asks to check something is still looked at once). Requirements: `openspec/specs/replay-cache/spec.md`. The runner
wires it in (`src/recorder.ts` and `src/replayer.ts` in `@apollo-run/runner`); this package holds the
keys, the file format, the store and the re-find logic.

## Keys

`stepKeys(scope, steps)` chains each step's text onto a base key (`baseKey`) that covers the test,
the platform, the app version, the sha256 of the app build (`appBinaryHash`, from the env file's
`app_file`), the logical screen size and `CACHE_SCHEMA_VERSION`. Because the keys chain, editing a
step changes its key and the keys of every step after it, so those steps run live again,
while the steps before it still replay. The runner reads the cache only when the build hash is
known (`isUnversioned` is false), so a cached step never replays on another build.

## Store

`.apollo/cache/` holds one JSON file per test and platform (`cacheFileName`), each entry a step's
key and its actions with their selectors (`src/schema.ts`). Files are written atomically and never
through a symlink at the file, `.apollo` or `.apollo/cache`. A missing, corrupt or older-version
file reads as a miss with one warning, and a failed write is a warning: the cache never changes a
test's result. `put` skips a step whose actions cannot be replayed, that took a detour, or that
holds a resolved secret value (`SkipReason`).

## Replay and self-heal

For each cached action, `refind(selector, hierarchy)` looks for the element on the live screen: it
must be visible, at least 4x4 screen units on the screen, and match every stored id, text, label and
hint (a target with no text or label must also hold the recorded point). The action must also pass
the live agent's action policy. A target that no element matches is looked for again for about
2.5 s, as a dialog can draw after the screen was judged settled. The first action that fails either
check ends the replay, and the step runs live from the current screen. If that live run passes, only that step's entry is
rewritten under the same key (a heal), after the test's result is reported, so a slow write never
changes the result or the time budget. A cancelled run writes no heal.

A step whose text also asks to check or wait for something is stored with `checks: now` when all of
it can be seen at the end of the step: a hit then replays the actions and asks the model to look,
acting on nothing but waits, and that answer is the step's verdict. When part of the check could
only be seen between two of its actions, the step is not stored (`mid-step-check`).

The cache is off for multi-device tests and for tests that use `remember` or `${memory.x}`.
`apollo-run run --cache off` neither reads nor writes it; `--cache update` runs every step live and
rewrites the entries of passing tests.
