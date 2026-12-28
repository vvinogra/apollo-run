## Why

Two gaps are left in `apollo-run list` when folders are shared: it names flows, tests and unrelated YAML files as suites, and it does not check a broken unused flow in a subfolder of a flows folder shared with suites or env files. Separately, the report viewer's browser tests are skipped everywhere, CI included, so a broken viewer merges with green checks.

## What Changes

- In a shared suites folder, `list` names as suites only the files with a `tests:` key.
- In a flows folder shared only with suites or env files, `list` checks the flows in its subfolders, which can be nothing else.
- The CI workflow installs a pinned Playwright, its Chromium and ffmpeg, and the browser tests fail there instead of being skipped.

## Impact

- `packages/spec` (listing), `scripts/e2e/report-web.test.mjs`, `.github/workflows/ci.yml`, root `devDependencies`.
