# AndroidWorld with apollo-run

[AndroidWorld](https://github.com/google-research/android_world) (Google Research, Apache-2.0) is a
benchmark of 116 tasks in 20 real apps on an Android 13 (API 33) emulator. Each task is set up with
random parameters, and AndroidWorld checks the device state afterwards to decide whether it was done.

`run_apollo.py` plugs apollo-run in as the agent. For each task it:

1. asks AndroidWorld to set the task up on the emulator;
2. writes a one-step apollo test whose step is the task's goal, with an action cap of
   `complexity x 10` (AndroidWorld's own step budget; apollo counts tapping a field and typing into
   it as one action, as AndroidWorld's agents count typing into an element as one step);
3. runs `apollo-run run` on that emulator (apollo's own agent, `--profile flash` by default);
4. asks AndroidWorld whether the task succeeded (apollo's own verdict is recorded but not used).

Information-retrieval tasks (25 of the 116) expect a typed answer. The goal asks the agent to end
its `done` reason with `ANSWER: <answer>`; the harness reads that line from the run's artifacts and
gives it to AndroidWorld, the way AndroidWorld's own agents use their `answer` action.

The agent may go home, move between apps and answer permission prompts. The harness allows
`leave-app` and `set-permissions`. An `apollo-run run` may leave the app without `leave-app`, which
only the `claude_mcp` agent needs. `launch_app` stays limited to a test's own app, and these tests
have none, so the agent opens apps from the launcher, as a person would.

## Run it on your machine

Your API key stays in your shell: the scripts read it from the environment and never write it.

1. **Create the emulator** (once). In Android Studio's Device Manager create an AVD with hardware
   **Pixel 6**, system image **Tiramisu, API 33, Google APIs** (not "Google Play": AndroidWorld
   needs `adb root`), named **AndroidWorldAvd**. On Apple Silicon pick the `arm64-v8a` image; on
   Intel/AMD the `x86_64` one.
2. **Start it from a terminal** with the gRPC port AndroidWorld uses:

   ```bash
   ~/Library/Android/sdk/emulator/emulator -avd AndroidWorldAvd -no-snapshot -grpc 8554   # macOS
   ~/Android/Sdk/emulator/emulator -avd AndroidWorldAvd -no-snapshot -grpc 8554           # Linux
   ```

3. **Export your key** in the shell you run from, for the model you use:

   ```bash
   export ANTHROPIC_API_KEY=...        # or OPENAI_API_KEY / GEMINI_API_KEY
   ```

4. **Try a few tasks first:**

   ```bash
   benchmarks/androidworld/run-local.sh \
     --tasks=ContactsAddContact,ClockStopWatchRunning,SystemWifiTurnOff,SimpleCalendarEventsOnDate
   ```

   The first run builds apollo and its Android driver (needs JDK 17 and the Android SDK), creates a
   Python 3.11 venv with AndroidWorld in `~/.cache/apollo-androidworld`, and installs AndroidWorld's
   apps on the emulator (several minutes, once per emulator).

5. **Run the whole suite** by leaving out `--tasks`:

   ```bash
   benchmarks/androidworld/run-local.sh --max_total_cost_usd=60
   ```

   It takes several hours (each task is a few minutes). Stop it any time with Ctrl-C: the next run
   with the same `--output_dir` skips the tasks already scored and runs again the ones that ended in
   a harness error. An unsuccessful task that apollo ended in an error with no verdict (the model
   API unreachable or still failing after its retries, the device lost; not a budget or timeout
   stop, a refused action or an over-long prompt) or without a result counts as a harness error too,
   since the agent never got a fair try. A network that hangs until the task's own time runs out is
   not caught: that task counts as a failure. If the emulator goes away for good, or three tasks in
   a row end in such an apollo error (network down, wrong key), the run stops; fix the cause and run
   the same command to carry on.

   AndroidWorld keeps each app's starting data in `/data/data/android_world/snapshots` on the
   emulator, and Android deletes that folder on a cold boot. The harness keeps a copy in
   `/data/local/tmp/apollo-androidworld-snapshots` (refreshed at the start of every run, so hand fixes
   are kept) and puts back the folder, or any app folder missing from it, from the copy. With
   neither, the run stops: redo the app setup with `AW_SETUP=1`.

   Two more gaps in AndroidWorld's own setup are patched by the harness. The many tasks that clear
   the device's storage (Browser, Markor, Recipe, Files, Retro, Vlc and others) also delete OsmAnd's
   offline map of Liechtenstein, so the map is copied back before every OsmAnd task. And when AndroidWorld's
   OpenTracks setup stops before the app's introduction is done, the saved OpenTracks data opens
   every SportsTracker task on that introduction, which hides the seeded activities; the harness
   marks the introduction done in the saved preferences at the start of a run.

   AndroidWorld reads the screen through its accessibility forwarder app. Android stops it while
   apollo's driver holds UiAutomation, and its process was seen crashing ("keeps stopping") after
   it had come back. Before each task is set up and before it is scored, the harness stops the
   forwarder (which also closes its own crash dialog, and no other), starts it again in a new
   process, and waits until it has sent the screen for a few seconds in a row. Only if two restarts
   fail does it fall back to android_env's full re-initialisation, and then it puts Wi-Fi and
   airplane mode back as they were. If a task scores below 1, its check read the screen, and the
   forwarder crashed or went silent by then, the harness restarts the forwarder (never the full
   re-initialisation here) and scores the task once more. `results.jsonl` keeps the first score as
   `first_success` and how the restart went as `a11y_rescored`; the first score stands if the
   forwarder does not come back (`gave_up`) or the second check fails with an error
   (`a11y_rescore_error`).

## Results

Everything goes to `~/androidworld-results` (change with `--output_dir`; keep it outside this
checkout, because apollo does not trust a models config inside its own checkout):

- `summary.md`: the success rate, split into action and information-retrieval tasks, and a row per task;
- `results.jsonl`: one line per episode (goal, success, apollo's status and message, cost, answer);
- `episodes/<task>-<n>/`: the generated apollo workspace, `apollo.log` and apollo's artifacts
  (reports, screenshots, `events.jsonl`) for that task.

## Options

| Flag | Default | |
|---|---|---|
| `--tasks` | all 116 | Comma-separated task names ([task list](https://google-research.github.io/android_world/task_list.html)) |
| `--model` | `anthropic/claude-sonnet-5-5` | apollo model for every role without its own |
| `--planner_model`, `--grounder_model`, `--verifier_model` | `--model` | apollo model for that role only |
| `--models_file` | | A full apollo models config instead (roles, providers, pricing); not with the per-role flags |
| `--allow_mixed_models` | off | Add to an `--output_dir` that holds results from other models |
| `--profile` | `flash` | apollo agent profile (`pro` adds the validator and verifier) |
| `--n_task_combinations` | 1 | Random parameter sets per task |
| `--seed` | 30 | Seed for task parameters, as AndroidWorld's `run.py --seed` uses it |
| `--step_factor` | 10 | Action cap = complexity x this |
| `--cost_per_action_usd` | 0.05 | The default cost cap per allowed action |
| `--max_cost_usd_per_task` | `--cost_per_action_usd` per allowed action, at least $1 | apollo cost cap per task (a 60-action task gets $3) |
| `--max_total_cost_usd` | 50 | Stop starting tasks past this total, counting what earlier runs into the same `--output_dir` spent |
| `--agent` | `apollo` | `claude_mcp`: headless Claude Code drives the device through apollo's MCP host tools instead (needs the `claude` CLI signed in) |
| `--claude_actions` | `any` | `claude_mcp` only: `one` asks for one action per `act_on_device` call, `batch` for a list of the actions on the current screen (a form's fields); results add `act_calls` and `act_actions` |
| `--num_shards`, `--shard_index` | 1, 0 | Split the task list over several emulators (`AW_SERIAL=emulator-5556 ... --grpc_port=8556`, each started with its own `-grpc` port) |

### A different planner model

The planner decides every action, so it is the role where a stronger model matters most; the grounder
(and the verifier, which only `--profile pro` calls) can stay on a cheaper one. For example, Opus 5.5 as the planner and Sonnet 5.5 for the rest:

```bash
benchmarks/androidworld/run-local.sh --planner_model anthropic/claude-opus-5-5 --cost_per_action_usd 0.10 \
  --output_dir ~/androidworld-results-opus-planner
```

With Sonnet 5.5 for every role a task spends about $0.03 an action, under the default cap of $0.05; a
pricier planner needs a higher `--cost_per_action_usd`, or tasks stop on the cost cap before their action
cap. The models a run used are in `summary.md` and on every line of `results.jsonl` (with `--models_file`,
a hash of it; the file itself is copied to `<output_dir>/models.yaml`). Use a new
`--output_dir` for each model setup: resuming skips tasks already scored, so the harness refuses to add a
run to results from other models unless you pass `--allow_mixed_models`. Results written before the
harness recorded models are kept and counted, but a run whose per-role flags change a model is refused
there too. With
`--models_file`, the label holds a hash of the file's content, so an edited file counts as another setup. Outside the
benchmark, apollo takes the same setting as `models.roles.planner.model` in `apollo.config.yaml`, or the
`APOLLO_MODEL_PLANNER` environment variable.

`run-local.sh` takes `AW_SERIAL` (default `emulator-5554`), `AW_HOME`, `AW_PYTHON`, `AW_SETUP=1`
(redo the app setup) and `AW_REBUILD=1` (rebuild apollo after a pull).
