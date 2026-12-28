## Why
Outside the app under test the runner allowed only relaunching it, unless the run had `--allow leave-app`. A system permission dialog ("Allow Shop to take pictures?") is another app, so a new user's first test could fail on it.

## What Changes
- A test may leave its app by default: act on a permission dialog, in Settings or on the home screen, and end there when its goal says so.
- `stay_in_app: true` in a test file restores the old rule for that test. `--allow leave-app` does not override it.
- The planner is told once when another app comes in front, and the rest of a batch is dropped. Its prompt says to allow a permission the goal needs, and that an app that closed by itself is a crash.
- A replay may answer such a dialog too, by selector only. A replay that ends outside the app is still a miss, so a crash to the home screen is judged by the live agent.
- When a replay stops part-way (the dialog did not appear this time), the live planner is told what the replay already did. Before, it started with an empty history and could tap the same button again.
- When a step opened a permission dialog and what the test does next, with no agent, would not hold on that screen, the planner is told to answer it before `done`. Without that, `Tap "Take photo"` followed by an `assert:` left the dialog open and the assert failed. The runner decides this itself: the model still never sees an `assert:`.
- Unchanged: `launch_app`, `kill_app` and `set_permissions` name only the test's apps; deep links, clearState, device settings, biometrics and `set_permissions` need their opt-in; the MCP host mode still needs `leave-app`.

## Impact
- A step that ends outside the app no longer fails by rule: the planner (and in `pro` the verifier) judges it. `assert: { app_in_foreground: ... }` checks it without a model.
- Text on a hostile screen could steer the agent into another app. The tests that matter can set `stay_in_app`.
- Specs: `agent-loop`, `test-dsl`, `replay-cache`, `ci-reporting`.
