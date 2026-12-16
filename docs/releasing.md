# Releasing to npm

apollo-run is published to npm as one package, [`apollo-run`](https://www.npmjs.com/package/apollo-run). Users run `npx apollo-run` or `npm install -g apollo-run`, which gives the `apollo-run` and `apollo` commands.

## What gets published

The workspace packages (`@apollo-run/cli`, `@apollo-run/runner`, ...) stay `"private": true` and are never published: the `@apollo-run` scope on npm is not owned by this project , so the published package must never make npm fetch `@apollo-run/*` from the registry. [`scripts/pack-npm.mjs`](../scripts/pack-npm.mjs) instead bundles the CLI and every workspace package it uses into one file with esbuild and assembles the package in `.npm-package/`:

| Path | What |
| --- | --- |
| `dist/bin.js` | the CLI with all workspace code; third-party packages stay external and are pinned in `dependencies` to the exact versions `package-lock.json` installed (their own dependencies follow their ranges) |
| `dist/app/`, `static/` | the report viewer's browser modules, page and CSS |
| `prompts/` | the agent prompts |
| `proto/apollo/driver.proto` | the gRPC protocol of the on-device drivers |
| `skills/` | the agent skills that `apollo mcp install --with-skills` copies |
| `drivers/android/` | the Android driver APKs and `apollo-checksums.json` (release builds only) |
| `drivers/ios/` | the iOS simulator runner (`apollo-ios-test-Runner.app`, arm64 and x86_64) and `apollo-checksums.json` (release builds only) |
| `NOTICE`, `LICENSE` | plus the original headers of the files ported from finalrun-agent, which the bundler drops from `dist/bin.js` |

The code finds each asset relative to its own file, so these paths are part of the contract. `packages/agent` (prompts) and `packages/report-web` (viewer) find theirs at the same relative path in both layouts; `packages/devices` (proto, Android APKs, iOS simulator runner) and `packages/mcp` (skills) look in the package layout first and the checkout layout second. The runner for real iOS devices is not shipped: it must be signed with the user's own Apple team, so it is built on their Mac and found through `APOLLO_IOS_DEVICE_XCTESTRUN`. `pack-npm.mjs` fails if `npm pack` would leave out any file of a shipped driver, since the compiled-in checksum covers every file.

`npm run test:npm-package` (CI runs it on every PR) packs the package, installs the tarball into an empty project, checks that no `@apollo-run/*` package was installed and the assets are in place, and runs `--version`, `--help` and `mcp install --with-skills` from the installed bins.

## Cutting a release

1. Make sure `main` is green.
2. Tag the commit and push the tag:

   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```

   `v1.2.3` publishes under the `latest` dist-tag; a prerelease such as `v1.2.3-rc.1` under `next`.

The [release workflow](../.github/workflows/release.yml) then checks that the tag points at a commit on `main`, builds the Android driver APKs (Linux) and the universal iOS simulator runner (macOS, `scripts/build-drivers-ios.sh --universal`), compiles their SHA-256 into the bundle (`scripts/pin-helper-checksums.mjs`), runs `npm test` and packs the package with the tag's version. Those jobs have no secrets. A second job, in the `npm` environment, only runs `npm publish --provenance` on that tarball.

Each release builds the driver with a new debug signing key. When a device still has a driver from another release or a local build, apollo uninstalls the old helper packages (`app.apollo.android` and `app.apollo.android.test`, which hold no user data) and installs the new ones; the compiled-in SHA-256, not the signing key, is what apollo trusts. The version lives in the tag only; the `version` fields in the repository's `package.json` files stay `0.0.0`.

Run the workflow by hand (Actions, release, Run workflow, with a version) for a dry run: it builds, tests and packs, and runs `npm publish --dry-run`, with no secrets.

## npm credentials (one-time setup)

The workflow publishes with npm trusted publishing (OIDC) when it is configured, and otherwise with the `NPM_TOKEN` secret.

**First release, with a token:**

1. On [npmjs.com](https://www.npmjs.com), sign in (or create an account) and turn on two-factor authentication.
2. Avatar menu, Access Tokens, Generate New Token, Granular Access Token. Give it a name, an expiration, Packages and scopes: Read and write, and All packages (the package does not exist yet, so it cannot be selected).
3. In GitHub: the repository's Settings, Environments, New environment `npm`. Under Deployment branches and tags choose Selected branches and tags and add the tag rule `v*`, so only release tags can use it. Add the token as an environment secret `NPM_TOKEN` there, not as a repository secret (every workflow can read those).
4. Push the tag.

**After the first release, switch to trusted publishing (recommended):**

1. On npmjs.com, open the `apollo-run` package, Settings, Trusted Publisher, GitHub Actions: owner `vvinogra`, repository `apollo-run`, workflow file `release.yml`, environment `npm`.
2. In the same settings, set Publishing access to require two-factor authentication and disallow tokens.
3. Delete the `NPM_TOKEN` secret in GitHub and revoke the token on npmjs.com.

For a second pair of eyes, add yourself as a required reviewer on the `npm` environment: each publish then waits for your approval.
