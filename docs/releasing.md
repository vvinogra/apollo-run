# Releasing to npm

appolo-run is published to npm as one package, [`appolo-run`](https://www.npmjs.com/package/appolo-run). Users run `npx appolo-run` or `npm install -g appolo-run`, which gives the `appolo-run` and `appolo` commands.

## What gets published

The workspace packages (`@appolo/cli`, `@appolo/runner`, ...) stay `"private": true` and are never published: the `@appolo` scope on npm belongs to an unrelated project, so the published package must never make npm fetch `@appolo/*` from the registry. [`scripts/pack-npm.mjs`](../scripts/pack-npm.mjs) instead bundles the CLI and every workspace package it uses into one file with esbuild and assembles the package in `.npm-package/`:

| Path | What |
| --- | --- |
| `dist/bin.js` | the CLI with all workspace code; third-party packages stay external and are listed in `dependencies` at the versions `package-lock.json` installed |
| `dist/app/`, `static/` | the report viewer's browser modules, page and CSS |
| `prompts/` | the agent prompts |
| `proto/appolo/driver.proto` | the gRPC protocol of the on-device drivers |
| `skills/` | the agent skills that `appolo mcp install --with-skills` copies |
| `drivers/android/` | the Android driver APKs and `appolo-checksums.json` (release builds only) |
| `NOTICE`, `LICENSE` | plus the original headers of the files ported from finalrun-agent, which the bundler drops from `dist/bin.js` |

The code finds each asset relative to its own file, so these paths are part of the contract. `packages/agent` (prompts) and `packages/report-web` (viewer) find theirs at the same relative path in both layouts; `packages/devices` (proto, Android APKs) and `packages/mcp` (skills) look in the package layout first and the checkout layout second. The iOS runner is not shipped: it is built on the user's Mac and found through `APPOLO_IOS_RUNNER_APP` or `APPOLO_IOS_DEVICE_XCTESTRUN`.

`npm run test:npm-package` (CI runs it on every PR) packs the package, installs the tarball into an empty project, checks that no `@appolo/*` package was installed and the assets are in place, and runs `--version`, `--help` and `mcp install --with-skills` from the installed bins.

## Cutting a release

1. Make sure `main` is green.
2. Tag the commit and push the tag:

   ```bash
   git tag v0.1.0
   git push origin v0.1.0
   ```

   `v1.2.3` publishes under the `latest` dist-tag; a prerelease such as `v1.2.3-rc.1` under `next`.

The [release workflow](../.github/workflows/release.yml) then builds the Android driver APKs, compiles their SHA-256 into the bundle (`scripts/pin-helper-checksums.mjs`), runs `npm test`, assembles the package with the tag's version and runs `npm publish --provenance`. The version lives in the tag only; the `version` fields in the repository's `package.json` files stay `0.0.0`.

Run the workflow by hand (Actions, release, Run workflow, with a version) for a dry run: it does everything except the upload.

## npm credentials (one-time setup)

The workflow publishes with npm trusted publishing (OIDC) when it is configured, and otherwise with the `NPM_TOKEN` secret.

**First release, with a token:**

1. On [npmjs.com](https://www.npmjs.com), sign in (or create an account) and turn on two-factor authentication.
2. Avatar menu, Access Tokens, Generate New Token, Granular Access Token. Give it a name, an expiration, Packages and scopes: Read and write, and All packages (the package does not exist yet, so it cannot be selected).
3. In GitHub: the repository's Settings, Environments. The workflow runs in the `npm` environment, which GitHub creates on the first run, or you can create it first. Add the token there as the secret `NPM_TOKEN` (or as a repository secret under Secrets and variables, Actions).
4. Push the tag.

**After the first release, switch to trusted publishing (recommended):**

1. On npmjs.com, open the `appolo-run` package, Settings, Trusted Publisher, GitHub Actions: owner `vvinogra`, repository `appolo-run`, workflow file `release.yml`, environment `npm`.
2. In the same settings, set Publishing access to require two-factor authentication and disallow tokens.
3. Delete the `NPM_TOKEN` secret in GitHub and revoke the token on npmjs.com.

Optionally add a protection rule to the `npm` environment (required reviewers, or only the `v*` tags) so that no other workflow run can publish.
