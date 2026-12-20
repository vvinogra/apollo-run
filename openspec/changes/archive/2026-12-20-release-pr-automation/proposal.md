## Why

Releasing meant pushing a version tag by hand. The user wants npm releases to come from CI: the version bump, changelog and tag should be automatic, and a human only decides when to ship.

## What Changes

- release-please runs in the release workflow on every push to main. It keeps a release PR up to date with the next version (from Conventional Commit PR titles) and CHANGELOG.md.
- Merging the release PR tags the version, creates the GitHub release, and publishes to npm in the same run. That run is the one npm's trusted publisher names, and a GITHUB_TOKEN tag would not start a new run anyway.
- A version tag pushed by hand still publishes, as a fallback.
- PR titles are Conventional Commits.

## Impact

- `.github/workflows/release.yml`, `release-please-config.json`, `.release-please-manifest.json`, root `package.json` version, `docs/releasing.md`, `CONTRIBUTING.md`.
- One-time repository settings: the `npm` environment must allow `main`, and Actions must be allowed to create pull requests.
