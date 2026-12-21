No bead ids: this checkout has no beads database.

## 1. Spec scenarios
- [x] 1.1 `ci-reporting` "Retry ends in an infra error" and "No device left": exit code 3; the Purpose's exit codes
- [x] 1.2 `network-capture` "Capture incomplete": exit code 3; `run-budgets` "Run limit from the CLI": exit 4
- [x] 1.3 `test-dsl` "Tags that match no test" (an error, nothing written) and "iOS-only test with no iOS device" (exit 3)
- [x] 1.4 `mcp-server` "Idle session": every call that uses the device starts the time again
- [x] 1.5 Tests: `host.test.ts` gets a test that calls other than observe_device and act_on_device keep a session; the map in `mcp-spec.test.ts` names it; three `run-suite.test.ts` titles that said exit 2 say what they assert

## 2. Setup commands load only what they use
- [x] 2.1 `packages/runner/src/user-config-path.ts` and the subpath `@apollo-run/runner/user-config-path`; `init` imports it
- [x] 2.2 `@apollo-run/mcp`: `exports` with `./install` and `./tool-groups`; `mcp install` and `uninstall` import them
- [x] 2.3 Test: `help.test.ts` records the modules `init`, `mcp install`, `mcp uninstall` and `mcp serve` load
- [x] 2.4 Measure before and after, from the workspace build and the packed package; `npm run pack:npm` and `npm run test:npm-package` pass
