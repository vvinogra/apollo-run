No bead ids: this checkout has no beads database.

## 1. `act` action descriptions
- [x] 1.1 `HOST_ACTION_DESCRIPTIONS` in `packages/mcp/src/host.ts`, one per planner action, used by `hostVariant`
- [x] 1.2 Test: every action has a host description; none says to use a placeholder or mentions "the goal"; the planner's catalog is unchanged

## 2. Untrusted content
- [x] 2.1 One sentence in the server instructions; a clause in the nine tools that return app content
- [x] 2.2 Test: the instructions and each of those descriptions say it

## 3. Cut results say what to do next
- [x] 3.1 Host element list: the cut note names `ui_tree` and scrolling (host side only)
- [x] 3.2 `ui_tree`: the cut note names `limit` and its maximum, or the character cap
- [x] 3.3 `logs`, `network`, `app_state`, `list_tests`: `warnings` say what was left out and which parameters get it
- [x] 3.4 Tests for each

## 4. Annotations
- [x] 4.1 Audit every tool's four hints; fix `acquire_device`, `install_app`, `network_fault`, `observe`; state the rule in the README
- [x] 4.2 Test: a table of the expected hints of every tool of this area, with why

## 5. Stale text
- [x] 5.1 `skills/apollo-use-cli`: commands that exist, one exit-code list, one run tool
- [x] 5.2 Sweep the other skills, `docs/mcp.md`, the MCP README and the tool text
- [x] 5.3 Test: the installer tests still pass with the edited skills (unedited copies are told by comparing content, so there is no hash to update)
