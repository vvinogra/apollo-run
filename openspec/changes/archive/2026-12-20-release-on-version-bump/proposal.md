## Why

Releasing meant pushing a version tag by hand. The user wants a release only when the version on main changes, and wants each release on the repository's GitHub Releases page as well as on npm.

## What Changes

- The release workflow runs on pushes to main. It publishes when the root `package.json` version has no `v` tag yet, and does nothing otherwise.
- After the npm publish, the same run tags `vX.Y.Z` on that commit and creates the GitHub release, with generated notes and the npm tarball attached. A prerelease is marked as one.
- Version tags pushed by hand no longer trigger a release. The manual run is still a dry run.

## Impact

- `.github/workflows/release.yml`, root `package.json` version, and `docs/releasing.md`.
- One-time setting: the `npm` environment must allow `main`.
