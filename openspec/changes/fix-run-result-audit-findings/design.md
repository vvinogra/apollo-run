## Context

The findings, with file and line evidence, are in bead `appolo-n2y.1`.

## Decisions

**App id per lease.** A device lease carries its own app ids, taken from `app.<platform>` of the
leased device (after ids are read from builds). A platform without an id gets none, so a push fails
and says which key to set; it never borrows the other platform's.

**No-device skips.** `summary.json` keeps `type: platform` and adds `noDevice: true`. A new `type`
value would move these tests out of `totals.platformSkipped` for every reader. `--last-failed`
selects them as well as the other tests that did not pass.

**A rerun that cannot run a failure.** Listing alone leaves `run || run --last-failed` green when a
failed iOS test is skipped beside a passing Android one. So under `--last-failed`, a test that is in
the list for any other reason than a missing device is not skipped for one: it asks for a device
and ends as `not run: no device` (exit 3), through the path every lease failure already takes.

**Params rows by value.** Rows are matched to the previous entry by their values among the rows of
the same test; the same index wins when several rows are equal. When no row has the values, the
rows the previous run did not list run instead (an edited row), with a warning; with none, the row
is reported as gone. This can run more than the failed row, never less.

**Teardown.** A failed step does not stop teardown; a stop of teardown's own signal (cancel, time,
cost) and a step still running on the device do. The status is `error` if any step errored, which
keeps the device reset. The report is a warning of kind `teardown` (code `teardown_failed`), so
`junit.xml`, `summary.json`, `--json` and stderr carry it without a schema change.

**Expected state.** A check-only step already existed for tests with no action step; it now also
covers tests whose last step is not an action. The alternative, moving the check to the end only
when a `device:` step trails, would leave `assert:` waits and `remember` steps running after the
verdict, against what the docs promise.

**Device steps in the cache key.** The key text is the compiled step as canonical JSON, with an
image named by the path the test writes, so two checkouts share keys.

**Dry run.** It reads the build of each platform a selected test could lease, through the readers
the install uses, and checks that the nearest existing path of the artifacts directory is a
writable directory. It writes nothing. Whether a build fits a device is still only known by
installing it.

## Risks / Trade-offs

- A test that ends in `assert:` with `expected_state` text makes one more model call on a live run.
- After a green run on a host with no iOS device, `--last-failed` there now exits 3 ("no usable ios
  device") where it said there was nothing to run.
- Cached entries after device steps are recorded again once.
