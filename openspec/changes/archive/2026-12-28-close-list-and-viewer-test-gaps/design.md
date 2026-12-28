## Decisions

- A folder shared just with suites or env files is listed without its subfolders for those two, but `--suite <path>` and `--env <path>` can still read a file there. So below the top only a file with a `steps:` key is judged as a flow.
- The browser tests fail, not skip, when `APOLLO_E2E_REQUIRE_BROWSER` is set. The CI workflow sets it; `CI` alone is not used, so the release workflow, which installs no browser, keeps skipping them.
- Playwright is an exact devDependency, so the browser it downloads is fixed too. ffmpeg comes from the runner's Ubuntu release, with the runner image and the major.minor version pinned; bundled npm builds are GPL, and Playwright's own ffmpeg has no H.264 encoder.
