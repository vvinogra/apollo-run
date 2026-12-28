# Running apollo in CI

[`github-actions-android.yml`](github-actions-android.yml) runs `apollo-run run` on an Android
emulator in GitHub Actions, uploads the reports and fails the job on a failed test. Copy it to
`.github/workflows/` in your app's repository and adjust the lines marked "adjust" (the APK path,
the API level). Every action in it is pinned to a full commit SHA; `npm run check:actions` checks
that in this repository.

## Installing the CLI

The example runs the CLI from a checkout of apollo-run, which also builds the Android driver from
source. `npm install -g apollo-run@<exact version>` works as well (the npm package ships the driver
APKs with their checksums compiled in); pin an exact version and bump it deliberately. The
example checks out `vvinogra/apollo-run` into `./apollo`
(`actions/checkout` with `repository:`, `ref: main`, `path: apollo` and
`persist-credentials: false`), runs `npm ci && npm run build` there, and then runs
`node apollo/packages/cli/dist/bin.js run ...` from your repository's root, where your apollo
workspace is. Pin `ref:` to a commit you have reviewed and bump it deliberately. Do not install
`@apollo-run/cli` (or any `@apollo-run/*` package) from npm: the `@apollo-run` scope on the registry
is not owned by this project , so whatever is published there is not apollo-run.

The job also builds apollo's Android driver (`scripts/build-drivers-android.sh`, with JDK 17).
apollo installs it on the emulator only when its SHA-256 matches the checksum manifest the build
writes. Without the build, every test fails with `install_failed` (exit 3).

## Installing the app

The example installs the APK itself (`adb install -r` in the emulator script) and passes
`--no-install`. Without that flag, when the env file names the build for a platform
(`app_file.android` / `app_file.ios`, see [Replay cache](#replay-cache)) and the device's driver can
install apps (Android emulators and devices, iOS simulators and devices), `apollo-run run` installs it once on each device it
leases (every role's device in a multi-device test), before that device's first test and outside
the test's time and cost limits. "Once" assumes nothing else reinstalls or removes the app on that
device while the run is going: another `apollo-run run` on this host sharing the device, another job or
a person breaks it, and apollo does not check again. The build is refused before any device
command when it does not fit the device (a device build on a simulator, a minimum OS above the
device's) or, when the env file sets `app.<platform>`, its app id is not that one. A failed install
makes the tests leased on that device infrastructure errors (exit 3), with one warning per device.
The device stays in the pool, so a later test that leases it fails right after the driver starts,
without a second install; tests on other devices still run. With `--no-install`, apollo expects
the app to be installed already, as the example does.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Every test passed (flaky tests count as passed unless `--strict` is set). |
| 1 | A test failed: a step verdict, a failed assertion, a stuck agent, or the test's own time, cost or action limit. With `--strict`, a flaky test. |
| 2 | Usage or config error: a bad flag, a test, env, suite or models file that does not load, or a selection that leaves no test. Fix the repository or the command. |
| 3 | A test errored outside its verdict: no device, a device or driver failure, a failed app install, a refused action, a report or artifact that could not be written, or, with `--fail-on-no-device`, a test skipped for lack of a connected device. Usually the CI machine, not the app. |
| 4 | Stopped: the run's cost limit (`--max-run-cost-usd`, default $20) was reached, or the run was cancelled (the first SIGINT or SIGTERM). |
| 130 | Interrupted: a second SIGINT or SIGTERM arrived while apollo was cancelling, so it exited at once without finishing the reports. The first signal (a cancelled job, or a newer push to the pull request) cancels the run gracefully, writes the reports and exits 4. |

When several apply, the run exits with the first of 2, 4, 3, 1. `summary.json` has the same as
`outcome` (`passed`, `failed`, `config_error`, `infra_error`, `stopped`) and `exitCode`. The example records the code and fails the job in its
last step, after the reports are summarised and uploaded, with a message that says which kind of
failure it was.

## The result as JSON

The example passes `--json`, so the step's stdout is exactly one JSON document, the run's result,
which it writes to `apollo-result.json`; the progress lines and everything else a person reads stay
in the step's log (stderr). The result has the `outcome` and `exitCode`, the totals, each test that
did not pass (its id, file, status, a one-line message, how many attempts, the device and the
directory of its artifacts), and each problem outside a test with a stable `code`, a `hint` and
whether it is `retryable`:

```json
{
  "schemaVersion": 1,
  "outcome": "failed",
  "exitCode": 1,
  "totals": { "tests": 12, "passed": 11, "flaky": 0, "failed": 1, "errors": 0, "skipped": 0, "platformSkipped": 0 },
  "notPassed": [
    { "id": "cart/add", "file": ".apollo/tests/cart/add.yaml", "status": "failed", "type": "assertion", "message": "expected \"2 items\", got \"1 item\"", "attempts": 2, "artifactsDir": "artifacts/attempts/2/cart/add" }
  ],
  "problems": []
}
```

(Shortened: [docs/machine-readable-output.md](../../docs/machine-readable-output.md) has every
field, the JSON Schema and the table of error codes.) The last step turns it into annotations: one
per test that did not pass, on the test's file, and one per problem with its code and hint. The
exit code still decides whether the job fails.

Two things to know when you script on it:

- A mistyped flag, or `--last-failed` with no summary to read, prints the error document
  (`{ "schemaVersion": 1, "exitCode": 2, "error": { "code", "message", "hint", "retryable" } }`)
  instead of a result. Check for `.error` first.
- `retryable: true` on every problem (a device that dropped, a cancelled run) means the same
  command may pass if the job runs it again. A failed test is not a problem: rerun those with
  `--last-failed`.

To check a selection without a device or a model call, for example in a lint job on every pull
request, use a dry run. It exits 2 on anything a run would refuse before its first test:

```bash
apollo-run run --suite smoke --platform android --dry-run
```

## Artifacts

`--artifacts <dir>` (default `artifacts`) receives:

- `junit.xml`: one testcase per test and per params row, with the failure reason and artifact paths
  (for test-report actions or your CI's JUnit view);
- `summary.md`: a Markdown table of results and budgets (the example appends it to the job summary);
- `summary.json`: the same run as data;
- `tests/<id>/`: per-test `events.jsonl` and screenshots; `attempts/<n>/<id>/` for retries.

`junit.xml` and `summary.md` are written when the run ends. `summary.json` is there from the moment
the run starts its tests and is rewritten after every test, with `"state": "running"` until the run
ends (then `"done"`). So a job that is killed outright (a runner that disappears, a hard timeout)
still uploads a `summary.json` that says which tests had finished and how, and no `junit.xml` or
`summary.md`. A step that reads `summary.json` should check `state` before `outcome`.

A run that exits 2 because its configuration failed (a test, env, suite or models file that does
not load, no test matched) writes none of these and does not create the directory: the error is in
the step's log and in the result's `problems`. The example's job summary step runs only when `summary.md` exists, and its upload
step warns instead of failing when there is nothing to upload. `summary.json` is described field
by field, with its JSON Schema, in [docs/summary-json.md](../../docs/summary-json.md).

Known secret values are replaced with `***` in these files, and screenshots taken after a secret
was used are not written. The example uploads the directory with `if: always()`, so failed and
cancelled runs keep their reports.

## The job log

While the tests run, the step's log gets one line when each test starts, is retried and finishes,
so a long job shows where it is:

```text
running 12 tests
[1/12] auth/login: started on emulator-5554 (android)
[1/12] auth/login: passed in 42s, $0.01 on emulator-5554 (android)
[2/12] cart/add: started on emulator-5554 (android)
[2/12] cart/add: failed (assertion) in 12s, $0.01 on emulator-5554 (android): expected "2 items", got "1 item"
```

These go to stderr as plain text (no colour or cursor movement in a CI log). Without `--json` the
totals and the report paths are on stdout; with it they are on stderr too, and stdout is the
result. An error is `apollo-run run: <message>` on stderr with a hint on the next line, and after a
run that did not pass the log ends with where the summary is and how to rerun what did not pass.
The exit code is not printed: read `$?`. `--quiet` leaves the progress lines and the next steps out.
When a job fails in its setup and the log does not say why, add `--debug` (or set `APOLLO_DEBUG=1`
on the step): it logs which workspace, env file and models config were loaded, the devices and
each lease, every step and model call. It never prints a prompt, a screenshot or a secret.

## Rerunning failures

`apollo-run run --last-failed` runs only the tests that did not pass in the previous run. It reads
`summary.json` from the artifacts directory, so on a developer machine it works after any run, and
in CI after you download the earlier job's artifacts into `artifacts/`:

```bash
gh run download <run id> --name apollo-artifacts --dir artifacts
apollo-run run --last-failed --artifacts artifacts
```

It reruns the failed and errored tests, and the ones a killed or stopped run never got to (add
`--strict` to include the flaky ones). When nothing is left to rerun it says so and exits 0.

## Replay cache

The cache is read by default. A passing test's steps are recorded under `.apollo/cache/` in the
workspace, and the next run replays them on the device with no model call (a step that asks to check something is still looked at once). A replayed step whose
element is gone, renamed, hidden or ambiguous, or whose screen differs, runs live instead.
Assertions still decide the verdict.

Replay needs the app build. The cache is read only when the env file names the build under
test (`app_file.android` / `app_file.ios`: the `.apk`, `.ipa` or `.app`, relative to the env file).
Its sha256 goes into every key, so a new build never replays steps recorded on another one.
Without it, apollo prints one warning and only records. For example, in `.apollo/env/ci.yaml`:

```yaml
app:
  android: com.example.app
app_file:
  android: ../../app/build/outputs/apk/debug/app-debug.apk
```

On a fresh CI checkout the cache is empty unless you commit `.apollo/cache/` or restore it with a
cache action, so a fresh checkout records but does not replay. Pass `--cache off` to neither read
nor write it. Pass `--cache update` to run every step live and rewrite the entries of passing
tests, for example after a deliberate UI change or when a failure message says the step was
replayed from the cache.

## Cost and time

`--max-cost-usd`, `--timeout-s` and `--max-actions` cap each test's model spend, time and device
actions (a cap only tightens a test's own `max_cost_usd`, `timeout_s` and `max_actions`). A test
that hits its own limit fails (exit 1). Set the job's `timeout-minutes` above the sum you expect.

The whole run also has a cost limit: $20 by default, set with `--max-run-cost-usd <usd>` (the
example uses 5). When the run's spend reaches it, the tests still running stop and no new test
starts; the run exits 4. Set it to what you are willing to spend on one CI run.

## Flaky tests and `--strict`

`--retries N` (0 to 10) reruns a failed test up to N times with a fresh budget and device lease;
without it each test uses its own `retries`. A test that fails and then passes is reported as
flaky: it passes the run, and `junit.xml` lists the earlier attempts as flaky failures. Add
`--strict` to make a flaky test fail the run (exit 1). Errors that are not test failures (no
device, a cancel, the run's cost limit) are not retried.

## Sharding

`--shards N` (1 to 32) runs up to N tests at once, each on its own leased device, and writes one
merged report in suite order. With fewer devices than shards, shards wait for a free device, so
`--shards 2` on a single emulator still runs every test, one at a time. To shard on GitHub
Actions, start several emulators in the job (or attach devices from a device farm) and pass
`--device`/`--platform` filters as needed.

## Secrets and pull requests

The model key reaches only the step that runs apollo, through `env:`. Pull requests from forks get
no secrets, so their runs could not call the model; the job's `if:` skips them (it runs on pushes,
manual runs and pull requests from branches of the same repository). Do not switch to `pull_request_target`: test specs and the
workspace `apollo.config.yaml` come from the pull request and would run with your secrets. The
workspace config is untrusted anyway (see [SECURITY.md](../../SECURITY.md), "LLM credentials").
