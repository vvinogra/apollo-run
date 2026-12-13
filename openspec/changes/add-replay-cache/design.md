## Context

Every run re-plans every step with the model. `StepResult.actions` already holds what a step did
(`ResolvedAction`: device action, the `Selector` that found its target, screenshot hashes, and
`replayable: false` when the stored text is not what was typed). This change stores those actions
after a green run and replays them without the model. `@appolo/replay` owns the store; the runner
wires recorder, replayer and self-heal.

## Goals / Non-Goals

Goals: no model calls for unchanged steps; editing step *i* invalidates *i* and later; a bad cache
never fails a test or leaks a secret. Non-goals: sharing caches across machines (files can be
committed), caching assertions (they never call the planner), cross-platform reuse.

## Decisions

**Location.** `<workspace>/.appolo/cache/`, one file per test and platform:
`<safe-id>-<sha256(testId)[0..12]>.<platform>.json`. `safe-id` is the test id with every char
outside `[A-Za-z0-9_-]` replaced by `_` (so `../x`, `a/b`, `login[2]` stay one segment), capped at
80 chars; the hash keeps distinct ids distinct. Files are pretty-printed JSON with stable key
order, so they diff well; the repo ignores `.appolo/cache/` by default, and a team may commit it.
The store is built with the workspace as root and the path parts `.appolo`, `cache`, `<name>`. It
walks (and creates) the directories one level at a time with `lstat`; a symlink or non-directory
at `.appolo` or `.appolo/cache` disables the cache for the store: one warning, every read a miss,
every `put`/`invalidateFrom` a no-op that reports it. The cache file is opened with `O_NOFOLLOW`,
and temp file, rename and remove use the same checked directory. A link swapped in between the
check and the open (TOCTOU) is not caught; the workspace is the user's.

**Keys.** `base = sha256(JSON[schema, testId, platform, appVersion, appBinaryHash?, [width, height]?])`;
`k[0] = sha256(base ‖ 0 ‖ step0)`, `k[i] = sha256(k[i-1] ‖ 0 ‖ step_i)`. A step's key covers every
earlier step, so editing step *i* changes `k[i..]` and nothing before it. The recorder chains over
the executed sequence (setup, steps, expected) using the goal it actually sends (`action:<goal>`,
or `assert:<canonical JSON>` so an edited assertion also invalidates later steps). Keys are built
from the compiled step texts (env and params substituted, flows inlined), so editing a flow file
changes the keys of the steps it expands to; a recorder test proves it (tah.2). Step text still
holds `${secrets.x}` placeholders, never values. App version and platform are in the base: a new
build misses everywhere. Profile is not in the key (actions are device actions either way); it is
recorded as metadata. Unknown app version is the literal `unknown`; the cache is then not tied to
a build, and the store warns once unless the scope carries `appBinaryHash` (sha256 of the
installed binary; the CLI does not pass it yet).

**Screen.** Selector-less actions (swipes, coordinate taps) replay at raw coordinates, so the
base key includes the logical screen size from `Observation.screen` (width and height, which also
fix orientation). The driver reports no density, font scale or locale today (`DeviceInfo` has id,
platform, kind, name, osVersion); they join the base key, with a schema bump, once it does. The
replayer also treats any selector-less coordinate action as a miss when the entry's stored
`screen` differs from the live one (or either is unknown).

**Entry format.** `{ schema: 1, testId, platform, appVersion, steps: [{ index, key, profile?,
screen?, actions: [{ action, selector?, before, after }] }] }`. Selector keeps what re-find needs:
`id` (resource-id / accessibility id), `text`, `label` (content-desc), `role` (class), `index`,
and `bounds`. Entries are stored by key, so variants of one step (env files, devices, screens)
coexist: up to 4 per index, in put order; a `put` of an existing key replaces it and moves it to
the end, and the oldest variant past the cap is evicted (reads never write). `invalidateFrom(i)`
drops every variant at *i* and later. A file whose `appVersion` differs is discarded on the next
`put`.

**Secrets.** A step with any `replayable: false` action is not cached and its old entry is
removed, so it runs live. The file store requires the run's redactor: an entry whose JSON the
redactor would change is refused the same way. Selectors already drop scrubbed text
(`selectorOf`). Only placeholders reach disk.

**Reads.** Parsed with zod. Invalid JSON, schema mismatch, unknown `schema` version, a file for
another test id/platform, or a file over 8 MiB → treated as a miss for the whole file plus one
warning; the next `put` overwrites it. Never an error. The parsed file is kept in memory per
name and re-read only when its stamp (inode, size, mtime, ctime) changes; `put` and
`invalidateFrom` drop it.

**Writes.** Temp file in the cache dir (`O_EXCL|O_NOFOLLOW`), fsync, rename over the target,
fsync the dir (same as `writeAtomic` in reports). A failed write removes the temp file. Readers
see the old file or the new one. `put` and `invalidateFrom` never throw on a filesystem error:
they warn once per file and report it (`written: false`, steps skipped as `write-failed`). A bad
cache never fails a test.

**Concurrency.** Shards run different tests, so they write different files. Within a process,
writes to one file are serialised by a per-file queue (read-modify-write). Two processes writing
the same test is last-writer-wins on whole files; never a torn file.

**Flags.** default: read and write. `--no-cache`: no reads, no writes. `--update-cache`: no reads;
every step runs live and, on a green test, its entries are rewritten and entries past the last
step dropped (`invalidateFrom`).

**Use.** Recorder (1.2): on a passed test, `put` every action step's actions in one batch.
Replayer (1.3): for step *i*, `get(scope, k[i])`; re-find each selector in the live hierarchy
(id, then text/label+role, bounds as tie-break), tap the re-found centre; swipes scale by stored
`screen`. Self-heal (1.4): on a selector miss, run that step live and `put` only that index if the
step passes; later keys are unaffected because keys chain step text, not actions.

## Risks / Trade-offs

- Alternating app versions rewrite the file each time. Acceptable; per-version files would grow without bound.
- Replaying a stale but matching entry can act on the wrong element; the validator re-check and
  self-heal on miss limit this, and assertions still decide the verdict.
