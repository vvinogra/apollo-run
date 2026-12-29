# Releasing to npm

apollo-run is published to npm as one package, [`apollo-run`](https://www.npmjs.com/package/apollo-run). Users run `npx apollo-run` or `npm install -g apollo-run`, which gives the `apollo-run` command.

## What gets published

The workspace packages (`@apollo-run/cli`, `@apollo-run/runner`, ...) stay `"private": true` and are never published: the `@apollo-run` scope on npm is not owned by this project , so the published package must never make npm fetch `@apollo-run/*` from the registry. [`scripts/pack-npm.mjs`](../scripts/pack-npm.mjs) instead bundles the CLI and every workspace package it uses with esbuild and assembles the package in `.npm-package/`:

| Path | What |
| --- | --- |
| `dist/bin.js`, `dist/<name>-<hash>.js` | the CLI with all workspace code: the entry and the chunks it loads; third-party packages stay external and are pinned in `dependencies` to the exact versions `package-lock.json` installed (their own dependencies follow their ranges) |
| `dist/app/`, `static/` | the report viewer's browser modules, page and CSS |
| `prompts/` | the agent prompts |
| `proto/apollo/driver.proto` | the gRPC protocol of the on-device drivers |
| `skills/` | the agent skills that `apollo-run mcp install --with-skills` copies |
| `drivers/android/` | the Android driver APKs and `apollo-checksums.json` (release builds only) |
| `drivers/ios/` | the iOS simulator runner (`apollo-ios-test-Runner.app`, arm64 and x86_64) and `apollo-checksums.json` (release builds only) |
| `NOTICE`, `LICENSE` | plus the headers of the files marked "Modified by apollo-run", which the bundler drops from the code in `dist/` |

The bundle is split at every dynamic `import()`: a command loads its own chunks and the dependencies they import, and what `dist/bin.js` loads before it runs is only Node's own modules, so `--version`, `--help` and a usage error start as fast as Node does. `pack-npm.mjs` fails, naming the chain of imports, when the entry would load a third-party package at start; the fix is an `import()` in the command that needs it, as in `packages/cli/src/main.ts`. A chunk is named after what it holds (`run-command`, `mcp`, `devices`, `runner`), with a hash of its content.

The code finds each asset relative to its own file, so these paths are part of the contract, and every chunk sits in `dist/` itself, next to `bin.js`. `packages/agent` (prompts) and `packages/report-web` (viewer) find theirs at the same relative path in both layouts; `packages/devices` (proto, Android APKs, iOS simulator runner) and `packages/mcp` (skills) look in the package layout first and the checkout layout second. The runner for real iOS devices is not shipped: it must be signed with the user's own Apple team, so it is built on their Mac and found through `APOLLO_IOS_DEVICE_XCTESTRUN`. `pack-npm.mjs` fails if `npm pack` would leave out any file of a shipped driver, since the compiled-in checksum covers every file.

`npm run test:npm-package` (CI runs it on every PR) packs the package, installs the tarball into an empty project, checks that no `@apollo-run/*` package was installed and the assets are in place, and runs `--version`, `--help`, `mcp install --with-skills`, `list` and `doctor --json` from the installed bin. It then runs `--version`, `--help` and two usage errors from a copy of the package that has no dependency installed, which proves the start loads none.

## Cutting a release

A release happens when a commit on `main` changes the version in the root `package.json` to one that has no `v` tag yet. Any other push to `main` publishes nothing.

1. In a PR, bump the version (this also updates `package-lock.json`):

   ```bash
   npm version 0.2.0 --no-git-tag-version
   ```

   `1.2.3` publishes under the `latest` dist-tag; a prerelease such as `1.2.3-rc.1` under `next`. `npm version` also runs `npm run plugin:sync`, which moves the [plugin](#claude-code-cursor-and-codex-plugin) to the new version; commit those files too. CI fails (`npm run check:plugin`) if they are out of step.
2. Merge the PR. The [release workflow](../.github/workflows/release.yml) then publishes `apollo-run@0.2.0` to npm, tags `v0.2.0` on that commit and creates the [GitHub release](https://github.com/vvinogra/apollo-run/releases), with notes generated from the PRs merged since the last release and the npm tarball attached.

The workflow builds the Android driver APKs (Linux) and the universal iOS simulator runner (macOS, `scripts/build-drivers-ios.sh --universal`), compiles their SHA-256 into the bundle (`scripts/pin-helper-checksums.mjs`) and packs the package with that version, in a job that runs no tests. The tests run in jobs of their own, and nothing is published unless they pass. None of these jobs has secrets. The `npm` environment job only runs `npm publish --provenance` on that tarball. A last job tags the commit and creates the GitHub release. If a release fails partway, re-run its failed jobs: the version stays untagged until the GitHub release exists.

Each release builds the driver with a new debug signing key. When a device still has a driver from another release or a local build, apollo uninstalls the old helper packages (`app.apollo.android` and `app.apollo.android.test`, which hold no user data) and installs the new ones; the compiled-in SHA-256, not the signing key, is what apollo trusts. The root `package.json` holds the released version; the workspace packages' `version` fields stay `0.0.0`.

Run the workflow by hand (Actions, release, Run workflow, with a version) for a dry run: it builds, tests and packs, and runs `npm publish --dry-run`, with no secrets.

## npm credentials (one-time setup)

The workflow publishes only with npm trusted publishing (OIDC): no npm token is stored in GitHub. npm no longer lets a token publish without two-factor authentication, and trusted publishing can only be set up for a package that already exists, so the first version is published by hand.

**First release (once):**

1. In GitHub: the repository's Settings, Environments, New environment `npm`. Under Deployment branches and tags choose Selected branches and tags and add the branch rule `main`, so only the release workflow on `main` can use it.
2. Bump the version on `main`. The workflow builds and packs the package; its publish job fails because no trusted publisher exists yet.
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

Every later release publishes from the workflow, with provenance.

For a second pair of eyes, add yourself as a required reviewer on the `npm` environment: each publish then waits for your approval.

## Claude Code, Cursor and Codex plugin

`plugins/apollo-run/` is one plugin folder for Claude Code (`.claude-plugin/plugin.json`, `.mcp.json`), Cursor (`.cursor-plugin/plugin.json`, `mcp.json`) and Codex (`.codex-plugin/plugin.json`, `.mcp.json`). The repository root lists it in `.claude-plugin/marketplace.json` and `.cursor-plugin/marketplace.json`, so `/plugin install apollo-run --marketplace vvinogra/apollo-run` works without any directory listing. Codex reads the same `.claude-plugin/marketplace.json`.

`scripts/sync-plugin.mjs` generates its copy of `skills/` and `LICENSE`, and pins the MCP entries to `npx -y apollo-run@<root package.json version>`: Claude's directory refuses an unpinned launcher. Edit the skills in `skills/`, never in the plugin folder, then run `npm run plugin:sync`.

The directories pick up a merge to `main` by themselves once the plugin is listed. A merged version bump points the plugin at a version that npm gets a few minutes later, when the release workflow publishes it.

**The ZIP for OpenAI's plugin directory.** That directory wants a plugin that holds its MCP server and every dependency. `scripts/pack-plugin.mjs` builds it from the npm package that `scripts/pack-npm.mjs` assembled: the same Codex manifest and skills, the server in `server/` with its npm dependencies bundled into it and their licenses in `server/THIRD_PARTY_LICENSES`, and a `.mcp.json` that runs it with the user's own `node`. It fails when the ZIP breaks one of the directory's limits. Codex starts such a server in the plugin's folder, so the entry passes `--choose-workspace` and the agent names the project with `set_workspace`.

Each release attaches it to the GitHub release as `apollo-run-codex-plugin-<version>.zip`. Upload that file in OpenAI's plugin portal; every new version is a new upload.

Listing it (once, by the repository owner):

- **Claude**: at [claude.ai/directory/manage](https://claude.ai/directory/manage), Submit new, Plugin bundle, repository `vvinogra/apollo-run`, plugin path `plugins/apollo-run`, branch `main`. It needs a paid Claude plan and GitHub connected on claude.ai.
- **Cursor**: at [cursor.com/marketplace/publish](https://cursor.com/marketplace/publish), with the repository URL. Cursor reviews every plugin and every update by hand.
- **Codex**: OpenAI must first [approve the organization for local MCP servers](https://developers.openai.com/plugins/deploy/desktop-only). Then, in the plugin portal, Create plugin, Skills only, Upload ZIP, with the ZIP of the latest release.

## MCP registry

Each release is also listed in the [official MCP registry](https://registry.modelcontextprotocol.io) as `io.github.vvinogra/apollo-run`, from [server.json](../server.json). After the npm publish, the `mcp-registry` job sets the release's version in `server.json`, signs in with GitHub OIDC (no secret: a workflow token from a vvinogra repository may publish under `io.github.vvinogra/`) and runs `mcp-publisher publish`. The registry only accepts the listing when the npm package's `package.json` has `mcpName` equal to `server.json`'s `name`; `scripts/pack-npm.mjs` copies it there. npm can take a few minutes to serve a new version, so the job retries for up to 10 minutes.

To change the listing (description, environment variables), edit `server.json` and check it with `mcp-publisher validate server.json`. The change goes out with the next release. If the job fails, re-run it: publishing a version that is already listed fails, and the rest of the release is not affected.
