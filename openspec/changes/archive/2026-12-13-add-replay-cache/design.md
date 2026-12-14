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
the executed sequence (setup, steps, expected) using the compiled step text, not the goal a profile
sends: `action:<step text>`, plus `\0expected:<expected>` for the step that carries the
expected-state check (in both profiles; flash appends the check to its goal, pro hands it to the
verifier), or `assert:<canonical JSON>` so an edited assertion also invalidates later steps. Flash
and pro therefore give the same keys. Keys are built
from the compiled step texts (env and params substituted, flows inlined), so editing a flow file
changes the keys of the steps it expands to; a recorder test proves it (tah.2). Step text still
holds `${secrets.x}` placeholders, never values. App version and platform are in the base: a new
build misses everywhere. Profile is not in the key (actions are device actions either way); it is
recorded as metadata. Unknown app version is the literal `unknown`; the cache is then not tied to
a build, and the store warns once unless the scope carries `appBinaryHash`. The CLI does not know
the app version, so it pins the build with `appBinaryHash`: the sha256 of the env file's
`app_file.<platform>`, streamed. That is an `.apk` or `.ipa` file, or an `.app` bundle directory
hashed file by file in sorted path order, refusing symlinks. The path is relative to the env file.
The hash is computed for each platform the run may use (`--platform`, else those the env names).
The CLI reads the cache only for a platform whose build was hashed (`requireAppBinaryHash`).
Without `app_file`, or with one it cannot read, it records but never reads. It prints one warning
naming the platforms and the `app_file.<platform>` key to set. `--help` says the same.

**Screen.** Selector-less actions (swipes, coordinate taps) replay at raw coordinates, so the
base key includes the logical screen size the driver reports with the observation
(`Observation.screen`, the gRPC `screenWidth`/`screenHeight`; width and height also fix
orientation), taken from the first observation of the test. Never a size guessed from the
hierarchy: when the driver reports none, nothing is recorded (one warning per store). The replayer
uses the same source (the reported `Observation.screen` of its first observation) to build the
scope, so a guess on either side can never produce a matching key. The driver reports no density, font scale or locale today (`DeviceInfo` has id,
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

**Steps not cached.** Every cacheable step of a green test goes to `put`, so a step that is not
stored also loses its old entry under the same key (a stale entry must never be replayed for a step
whose latest green run is not cached). `put` skips, and removes the key's entry for: a step with no
actions (`no-actions`: it only looked), a step marked `detoured`, a step with a `replayable: false`
action (`not-replayable`), a step with a secret value (`secret`), and an invalid one.

**Detours.** The runner marks a step `detoured` when its run went through a recovery that replay
should not repeat, from the agent's events: an `action-failed` whose `cause` says something may
have reached the device or the screen left the app (`driver`: refused, failed or timed out;
`foreground`: not performed because another app came in front), and a `launch_app` of a test app
while the last observed foreground app is outside the test's app ids after the step had been
inside them (a relaunch after leaving the app; a step that starts outside, e.g. after `kill_app`,
and launches the app is its own path and is stored). An `action-failed` for an action that never
reached the device (`grounding`, `validation`: the target could not be verified, `policy`: its
text could not be resolved) is not a detour: the actions that did run are the step's path. With a
vault, the foreground app in the events is scrubbed, so the app ids are scrubbed the same way
before they are compared. Nothing is recorded when the budget's `dispose()` throws. There
is no signal for an action that succeeded but landed somewhere unexpected and was corrected by later
actions (a wrong tap followed by `back`): such a step's full path is stored and replayed, and the
replayer's selector re-find (a re-found target or a miss and self-heal) guards each action.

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
fsync the dir (same as `writeAtomic` in reports). A failed write removes the temp file; a temp
file a crashed writer left behind (`.<name>.<pid>.<hex>.tmp`) is swept on the store's first write
to the directory when its pid is not this process and is not alive or the file is over 10 minutes
old (regular files matching the pattern only, never through a link). Readers
see the old file or the new one. `put` and `invalidateFrom` never throw on a filesystem error:
they warn once per file and report it (`written: false`, steps skipped as `write-failed`). A bad
cache never fails a test.

**Concurrency.** Shards run different tests, so they write different files. Within a process,
writes to one file are serialised by a per-file queue (read-modify-write). Two processes writing
the same test is last-writer-wins on whole files; never a torn file.

**Flags.** default: read and write. `--no-cache`: no reads, no writes. `--update-cache`: no reads;
every step runs live and, on a green test, its entries are rewritten and entries past the last
step dropped (`invalidateFrom`).

**Use.** Recorder (1.2): on a passed test, `put` every action step in one batch, after the result
went to `sink.finish` and the budget was released; the write is bounded (`writeTimeoutMs`, 5 s by
default: past it the test goes on and the write may still land). A slow or failed write never
changes or delays the reported result.
Replayer (1.3): in default mode only, for each setup or step action step *i*, `get(scope, k[i])`
with the recorder's scope. The scope's screen is an earlier step's reported screen, else a stable
observation at step *i*'s start, taken with the step's `stable` options. That extra observation
happens only when no earlier step reported a screen, so normally only for the test's first action
step. This is an extra observation (screenshot and hierarchy) that a run without the cache would
not take. On a hit it is the replay's first observation (emitted, not taken again). When there is
no entry, the live loop takes its own first observation afterwards, so that step observes twice.

Before each action the replayer checks four things:

- *Strict cached actions.* The action must be one the live planner could emit. That means a known
  type, values inside the intents' ranges (`repeat` 1-10, `wait` up to 30 s, `long_press` up to
  10 s, `erase_text` up to 500, valid coordinates) and no fields no intent sets (`launch_app`
  `permissions` or `args`, a swipe or drag duration). The live policy applies as well (other apps,
  `clearState`, deep links, `set_permissions`, leaving the app, device settings). The cache file is
  untrusted input driving a real device, so anything else is a miss before it is sent.
- *Outside-app rule.* The live agent's rule applies: while a non-test app is in front, only
  `launch_app` of a test app may follow.
- *Settled screen.* An observation the driver reports as unsettled (`stable: false`) before an
  action aimed at a point is not a miss by itself (a spinner never settles): the replayer observes
  once more and the re-found node's bounds must be unchanged between the two observations; a
  target that moved or disappeared misses. A selector-less action has nothing to compare, so its
  second observation must have settled.
- *Re-find.* Only nodes the live agent could act on are candidates: `actionable`, the
  validator's filter, which the grounder applies to its answer too (`visibleToUser` not false, at
  least `MIN_TARGET_SIZE` = 4x4 screen units (px on Android, pt on iOS) of it on the screen). The
  minimum is a fixed size, not a share of the node: a tall row mostly scrolled away still shows a
  good strip to tap, while a 1-3 unit sliver at a list's edge is one unit of scroll or rounding
  away from its neighbour. A sliver is a
  grounding error live and a miss on replay. A swipe container may run past the screen edge. A
  hidden or off-screen duplicate is never tapped, and when the visible target is gone the action
  misses. Every stored id, text and
  label must match, so a renamed element misses. Index, then the recorded point (scaled to the
  live screen), break ties. A disabled or ambiguous match misses. A single match needs context:
  for a selector with no text and no label (an id alone, which list rows share) the match must
  contain the recorded point. A tap, long press, drag source or pinch then acts on the centre
  of the node's bounds clipped to the screen (`visibleCentre`, as the live grounder taps; the
  middle rounded down, so it always lies inside the clipped part, even one 1 px wide), and
  every point it sends lies on the live screen.

The cached `before` value is a hash of the screenshot bytes. It changes with every clock tick and
cursor blink, and `screenFingerprint` keeps texts, so neither can serve as a pre-action check
without false misses. No screen-level structural check is made; the point-containment rule above
is the context check. Selector-less taps, long presses, drags and pinches need the stored `screen`
to equal the live one; swipes scale by it. `input_text` resolves `${secrets.x}` through the vault
only for the driver. Events are tagged `source: 'cache'`, scrubbed like live ones. Any miss stops
the replay and the step runs live from the current screen with the rest of its action cap (the
planner sees that screen, not the replayed actions); its result holds both parts. A driver failure
marks the step detoured. The step carrying the expected-state check replays its actions, then runs
the check live (check-only goal; pro adds the verifier); if the check acts, it is not recorded.
When a check fails after a hit, the failure message says the step's actions were replayed from the
cache and suggests `--update-cache`. Replayed actions count toward action budgets.
`TestResult.cache` counts hits, and misses including steps aborted during the lookup or replay.
Events: a `replay` `attempt` event before an entry's replayed actions, then exactly one result
(`hit` or `miss`) per looked-up step, before any live events of that step. Every reason, miss
reason and message a replay produces is scrubbed with the vault.

Self-heal (1.4): per step, not per test. A step whose entry was found but missed (at its first
action or part-way) and that then passed live is queued to replace that one entry, under the same
scope and chained key the lookup used (`healEntry`). Its actions are the step's whole result, the
replayed part then the live part, so a partial replay heals to the combined path. Later keys are
unaffected because keys chain step text, not actions. Queued heals are written after the test, in
the recorder's place: after `budget.dispose` and `sink.finish`, in one `put` together with a green
run's recorder entries (`writeTestCache`), bounded by the same `writeTimeoutMs`. Decisions:

- *Decide at step pass, write after the test.* The spec's "replace only if the step passes" is
  about the step: a later failing step must not throw the heal away, or a test with a broken later
  step would pay a replay attempt plus a live run on the healed step every time. So the heal is
  queued when the step's verdict is `passed` (and the budget signal has not fired: a cancel,
  timeout or cost stop mid-step queues nothing), and written whatever the test's outcome (a test
  that later times out or reaches a cost limit still writes it; a run cancel is the exception,
  below). It is not written inside the step loop: that write would run on the test's clock, so a
  slow disk could turn a passing test into a timeout. After the test the clock is stopped and the
  result is reported, so a slow or failed write changes nothing the test reports. On a green test
  the heals repeat the recorder's entries for those steps under the same keys (both scopes take the
  first screen the driver reported), so the one `put` stores each once.
- *What stops the write.* Nothing is written when `budget.dispose()` threw (the run is in doubt,
  as for the recorder) or the sink's `finish` threw (runTest rejects before writing, as for the
  recorder). A test during which the run was cancelled at any point writes no heal: the run is
  shutting down, and the next run heals again. The check is teardown's (`budget.reason ===
  'cancelled'` or the run signal fired), made just before the write, so it also catches a cancel
  that came after the test's own verdict (during teardown or `finish`). A test that passed before
  such a cancel is still recorded as a green run; its healed steps are then stored by the recorder
  but not counted as healed. A write that passes `writeTimeoutMs` is not waited for: it is not
  counted as healed, but it keeps running and may still land later.
- *The expected-state step waits for its asserts.* The step carrying the expected-state check is
  queued only once every `expected_state` assert after it passed: those asserts judge that step's
  outcome, and a live run that passed its own check but fails them (the model tapped the wrong
  thing) must not replace a good entry.
- *Same rules as the store, checked before the write.* Only a step the store would keep heals: it
  acted, took no detour, every action replayable, a valid entry with no string the run's vault
  scrub would change (`toCachedStep` with the vault's scrub). Otherwise nothing is queued: a heal
  never sends a step the store would refuse, since `put` removes the old entry of a refused step.
  In a test that does not pass the old entry therefore stays. In a test that passes, the green
  run's recorder still sends every action step to `put` ("Steps not cached" above), so a step
  that missed and then passed live with a detour or a secret value loses its old entry, like any
  step of a green run the store does not keep. The CLI gives the store the vault's scrub as
  its redactor, so this check is the store's. A store wired with a different redactor may still
  refuse a queued heal; it then removes that key's old entry, as it does for the recorder.
- *Failure keeps the old entry.* A step that misses and then fails (or errors) live writes
  nothing. A stale entry costs a replay attempt per run, but a step that fails live too most
  likely means the app or test is broken, and the last good path is the better thing to keep. The
  next green run (or `--update-cache`) replaces it.
- *Only steps with an entry heal.* A step with no entry (new or edited) is stored only by a green
  run, as before; self-heal is the narrow exception to "a failing test stores nothing".
- *No live retry of a failed check.* When the live expected-state check after a replay hit fails,
  the step fails with the `--update-cache` hint; re-running the step from a screen the replayed
  actions already changed is not safe.

Reporting: what is known before `sink.finish` goes to the sink, the write's outcome only to the
caller. A `replay` event with status `heal-queued` when a heal is queued (after the step's
`step-end`; for the expected-state step, after the last expected assert), and
`TestResult.cache.healQueued`. `TestResult.cache.healed` (how many the write stored; 0 after a
cancel or a failed or timed-out write) is set only on the result runTest returns, a copy: the
object the sink got is never changed after `finish`, and a `StepRecord` never after its
`step-end`. runSuite's reports and the budget summary (`N healed` next to the replayed and live
counts) use the returned result; for a retried test, runSuite sums `hits`, `misses`, `healQueued`
and `healed` over every attempt that ran, as it does for the attempts' spend and actions.
`--update-cache` and `--no-cache` never read, so never heal.
Writes go through the store's per-file queue; shards run different tests, so different files.

## Risks / Trade-offs

- Alternating app versions rewrite the file each time. Acceptable; per-version files would grow without bound.
- Replaying a stale but matching entry can act on the wrong element; the validator re-check and
  self-heal on miss limit this, and assertions still decide the verdict.
- A heal does not wait for the test's verdict: a step that passed live on a screen a later step
  shows to be wrong keeps its healed entry (except the expected-state step, which waits for the
  expected_state asserts). Assertions still decide every later run, and `--update-cache` rewrites it.
- A heal write that times out is reported as not healed but may still land later.
