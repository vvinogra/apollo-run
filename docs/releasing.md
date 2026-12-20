# Releasing to npm

apollo-run is published to npm as one package, [`apollo-run`](https://www.npmjs.com/package/apollo-run). Users run `npx apollo-run` or `npm install -g apollo-run`, which gives the `apollo-run` command.

## What gets published

The workspace packages (`@apollo-run/cli`, `@apollo-run/runner`, ...) stay `"private": true` and are never published: the `@apollo-run` scope on npm is not owned by this project , so the published package must never make npm fetch `@apollo-run/*` from the registry. [`scripts/pack-npm.mjs`](../scripts/pack-npm.mjs) instead bundles the CLI and every workspace package it uses into one file with esbuild and assembles the package in `.npm-package/`:

| Path | What |
| --- | --- |
| `dist/bin.js` | the CLI with all workspace code; third-party packages stay external and are pinned in `dependencies` to the exact versions `package-lock.json` installed (their own dependencies follow their ranges) |
| `dist/app/`, `static/` | the report viewer's browser modules, page and CSS |
| `prompts/` | the agent prompts |
| `proto/apollo/driver.proto` | the gRPC protocol of the on-device drivers |
| `skills/` | the agent skills that `apollo-run mcp install --with-skills` copies |
| `drivers/android/` | the Android driver APKs and `apollo-checksums.json` (release builds only) |
| `drivers/ios/` | the iOS simulator runner (`apollo-ios-test-Runner.app`, arm64 and x86_64) and `apollo-checksums.json` (release builds only) |
| `NOTICE`, `LICENSE` | plus the original headers of the files ported from finalrun-agent, which the bundler drops from `dist/bin.js` |

The code finds each asset relative to its own file, so these paths are part of the contract. `packages/agent` (prompts) and `packages/report-web` (viewer) find theirs at the same relative path in both layouts; `packages/devices` (proto, Android APKs, iOS simulator runner) and `packages/mcp` (skills) look in the package layout first and the checkout layout second. The runner for real iOS devices is not shipped: it must be signed with the user's own Apple team, so it is built on their Mac and found through `APOLLO_IOS_DEVICE_XCTESTRUN`. `pack-npm.mjs` fails if `npm pack` would leave out any file of a shipped driver, since the compiled-in checksum covers every file.

`npm run test:npm-package` (CI runs it on every PR) packs the package, installs the tarball into an empty project, checks that no `@apollo-run/*` package was installed and the assets are in place, and runs `--version`, `--help` and `mcp install --with-skills` from the installed bins.

## Cutting a release

Releases are automatic, through a release PR ([release-please](https://github.com/googleapis/release-please)):

1. Title every PR as a [Conventional Commit](https://www.conventionalcommits.org): `feat: ...` for a new feature, `fix: ...` for a bug fix, `feat!: ...` for a breaking change, and `docs:`, `ci:`, `chore:`, `test:` or `refactor:` for changes users don't see. Squash merges use the PR title as the commit message.
2. On each push to `main`, the [release workflow](../.github/workflows/release.yml) opens or updates the PR **chore: release X.Y.Z**. That PR bumps the version in `package.json` and `.release-please-manifest.json` and adds the new section to `CHANGELOG.md`. Below 1.0, `feat` and breaking changes bump the minor version and `fix` the patch version. `docs`/`ci`/`chore` alone make no release.
3. Merge the release PR when you want to ship. release-please then tags `vX.Y.Z` and creates the GitHub release, and the same workflow run builds and publishes that version to npm.

The release PR is opened with the workflow's `GITHUB_TOKEN`, so CI does not run on it. It only changes the version and the changelog, and the release run itself runs the full test suite before it publishes.

A tag pushed by hand still publishes, as a fallback (`git tag v1.2.3 && git push origin v1.2.3`). `v1.2.3` publishes under the `latest` dist-tag, and a prerelease such as `v1.2.3-rc.1` under `next`.

Either way, the workflow checks that the commit is on `main`, builds the Android driver APKs (Linux) and the universal iOS simulator runner (macOS, `scripts/build-drivers-ios.sh --universal`), compiles their SHA-256 into the bundle (`scripts/pin-helper-checksums.mjs`), runs `npm test` and packs the package with the release's version. Those jobs have no secrets. A last job, in the `npm` environment, only runs `npm publish --provenance` on that tarball.

Each release builds the driver with a new debug signing key. When a device still has a driver from another release or a local build, apollo uninstalls the old helper packages (`app.apollo.android` and `app.apollo.android.test`, which hold no user data) and installs the new ones; the compiled-in SHA-256, not the signing key, is what apollo trusts. The published version comes from the release (or tag). release-please keeps the root `package.json` version in step with it; the workspace packages' `version` fields stay `0.0.0`.

Run the workflow by hand (Actions, release, Run workflow, with a version) for a dry run: it builds, tests and packs, and runs `npm publish --dry-run`, with no secrets.

## npm credentials (one-time setup)

The workflow publishes only with npm trusted publishing (OIDC): no npm token is stored in GitHub. npm no longer lets a token publish without two-factor authentication, and trusted publishing can only be set up for a package that already exists, so the first version is published by hand.

**First release (once):**

1. In GitHub: the repository's Settings, Environments, New environment `npm`. Under Deployment branches and tags choose Selected branches and tags and add the branch rule `main` and the tag rule `v*`, so only releases can use it.
2. Push the tag. The workflow builds and packs the package; its publish job fails because no trusted publisher exists yet.
3. Download the `npm-package` artifact of that run and publish it from your machine, with two-factor authentication:

   ```sh
   cd "$(mktemp -d)"
   gh run download <run-id> -R vvinogra/apollo-run -n npm-package
   npm login
   npm publish ./apollo-run-<version>.tgz --access public
   ```

4. Add the trusted publisher (npm 11.15 or later), or do the same on npmjs.com under the package's Settings, Trusted Publisher:

   ```sh
   npm trust github apollo-run --file release.yml --repo vvinogra/apollo-run --env npm --allow-publish
   ```

5. On npmjs.com, in the package's Settings, set Publishing access to require two-factor authentication and disallow tokens.

6. In GitHub: Settings, Actions, General, Workflow permissions: tick **Allow GitHub Actions to create and approve pull requests**, so release-please can open the release PR.

Every later release publishes from the workflow, with provenance.

For a second pair of eyes, add yourself as a required reviewer on the `npm` environment: each publish then waits for your approval.
