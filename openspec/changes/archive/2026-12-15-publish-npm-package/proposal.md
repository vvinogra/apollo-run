## Why
appolo-run could only be used from a checkout: clone, `npm ci`, build, build the Android driver. Every workspace package is private and named `@appolo/*`, and the `@appolo` scope on npm belongs to an unrelated project, so the packages cannot be published as they are. Users should be able to run `npx appolo-run` or `npm install -g appolo-run`.

## What Changes
- One npm package, `appolo-run` (the name was free), with bins `appolo-run` and `appolo`. `scripts/pack-npm.mjs` bundles the CLI and every workspace package it uses into `dist/bin.js` with esbuild; third-party packages stay external dependencies at the lockfile's versions. Runtime assets (prompts, report viewer, proto, skills, Android driver APKs, the universal iOS simulator runner) sit next to `dist/`, and the code looks for them in that layout as well as in a checkout.
- The workspace packages stay private; the package never depends on `@appolo/*`.
- `appolo --version`.
- A tag-triggered release workflow builds the Android driver, pins its checksums, runs the tests and publishes with provenance (trusted publishing, or the `NPM_TOKEN` secret until that is set up).
- A CI smoke test packs and installs the package and runs its bins.

## Impact
- `packages/devices` (proto and APK lookup), `packages/mcp` (skills lookup), `packages/cli` (`--version`, package README).
- `scripts/pack-npm.mjs`, `scripts/e2e/npm-package.test.mjs`, `.github/workflows/release.yml`, `.github/workflows/ci.yml`, docs.
- Spec: new `distribution` capability.
