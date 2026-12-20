# distribution Specification

## Purpose

How apollo-run is packaged and released: the one npm package `apollo-run`, its bundled workspace code and runtime assets, and releases from a release PR or a version tag.

## Requirements

### Requirement: One published npm package
The project SHALL publish exactly one npm package, `apollo-run`, whose only bin, `apollo-run`, runs the CLI (the MCP server included, as `apollo-run mcp serve`). The package SHALL NOT depend on any `@apollo-run/*` package: the workspace packages SHALL stay private and be bundled into the package's own code, and its third-party dependencies SHALL be those the bundle imports, at the versions the lockfile installed.

#### Scenario: Installing the package
- **WHEN** a user runs `npm install apollo-run` in an empty project
- **THEN** no `@apollo-run/*` package is installed, and `apollo-run --help` and `apollo-run --version` work

#### Scenario: A workspace import left in the bundle
- **WHEN** the assembled bundle still imports an `@apollo-run/*` package
- **THEN** packing fails

### Requirement: Packaged runtime assets
The package SHALL ship the agent prompts, the report viewer's page and browser modules, the driver protocol, the agent skills and, in a release, the Android driver APKs and the iOS simulator runner (arm64 and x86_64) with their checksum manifests, at paths the bundled code finds relative to itself; the code SHALL keep finding them in a checkout.

#### Scenario: Skills from the installed package
- **WHEN** `apollo-run mcp install --client claude-code --with-skills` runs from an installed package
- **THEN** it copies the skills shipped in the package, and the entry points at the installed `dist/bin.js`

#### Scenario: iOS simulator runner from the package
- **WHEN** a released package runs on an iOS simulator with no `APOLLO_IOS_RUNNER_APP` set
- **THEN** it installs the runner shipped in the package, checked against the compiled-in checksum

#### Scenario: Android driver from the package
- **WHEN** a released package runs on Android with no `APOLLO_ANDROID_DRIVER_APK` set
- **THEN** it installs the driver APKs shipped in the package, checked against the compiled-in checksums

### Requirement: Shipped drivers are verified
A release SHALL compile the shipped drivers' checksums into the bundle, and packing SHALL fail when the tarball would leave out a file of a shipped driver. The runner for real iOS devices SHALL NOT be shipped, since it must be signed with the user's own Apple team.

#### Scenario: A driver file npm would skip
- **WHEN** a shipped driver contains a file that `npm pack` leaves out
- **THEN** packing fails, instead of publishing a driver that fails its checksum on install

### Requirement: Releases from version tags
A pushed tag `v<semver>` SHALL publish that version with npm provenance, under the `latest` dist-tag, or `next` for a prerelease, after the tests pass. A manual run SHALL do everything except the upload.

#### Scenario: Prerelease tag
- **WHEN** `v0.2.0-rc.1` is pushed
- **THEN** `apollo-run@0.2.0-rc.1` is published under the `next` dist-tag

### Requirement: Releases from a release PR
Every push to main SHALL keep a release PR up to date with the next version, derived from the Conventional Commit titles merged since the last release, and its CHANGELOG.md section. Merging that PR SHALL tag the version, create the GitHub release and publish the version from the same workflow run, after the tests pass. Pushes that hold no releasable change SHALL publish nothing.

#### Scenario: Merging the release PR
- **WHEN** a `feat:` PR has merged since 0.1.0 and the release PR is merged
- **THEN** `v0.2.0` is tagged and `apollo-run@0.2.0` is published under the `latest` dist-tag

#### Scenario: Docs-only push
- **WHEN** only `docs:` commits merged since the last release
- **THEN** no release PR proposes a version and nothing is published
