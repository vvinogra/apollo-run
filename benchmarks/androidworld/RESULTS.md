# AndroidWorld results

apollo-run passed **69.4% of AndroidWorld's 116 tasks** (80.5 points; a few tasks give partial
credit) in its best full run, with one off-the-shelf model for every role and no prompts or tools
written for the benchmark. The run cost **$33.89** in model calls, about $0.29 a task, and took
2 hours 20 minutes on two emulators.

This is a general-purpose QA tool measured on a hard, public benchmark, not a leaderboard entry.
Agents built for AndroidWorld publish higher numbers (the best published at the time of writing is
above 90%). We publish the number, the harness and the failures so anyone can check them and rerun.

## Setup

| | |
| --- | --- |
| Benchmark | [AndroidWorld](https://github.com/google-research/android_world), 116 tasks in 20 apps, seed 30, one parameter set per task |
| Device | Android emulator, Pixel 6, API 33 (Google APIs), arm64, two shards |
| apollo-run | commit `8667375`, `--profile flash` (the default: the planner's own verdict ends a step, no separate verifier) |
| Model | `anthropic/claude-sonnet-5-5` for every role, 120 s timeout, 3 attempts per call |
| Action cap | task complexity x 10, AndroidWorld's own step budget |
| Cost cap | $0.05 per allowed action, at least $1 a task |
| Scoring | AndroidWorld's own checker; apollo-run's verdict is recorded but not used |

The harness is [`run_apollo.py`](run_apollo.py); [README.md](README.md) says how to run it.

## Results

| | Tasks | Success |
| --- | --- | --- |
| Action tasks | 91 | 73.1% |
| Information-retrieval tasks (typed answer) | 25 | 56.0% |
| **All** | **116** | **69.4%** |

An earlier run on an older commit scored 63.8% ($26.33). The fixes between the two runs came from
its failures: long text typed in one piece, a retry after a model timeout, the step cap following
the test's own action cap, and a cost cap sized to each task.

## Where it failed

| Cause | Tasks | What happened |
| --- | --- | --- |
| Ran out of actions | 27 | The task needed more taps than the cap allowed, usually after a detour or a repeated scroll |
| Agent mistake | 5 | A wrong field, a wrong date, or an answer read from the wrong place |
| apollo-run passed, AndroidWorld did not | 4 | BrowserMaze, ClockStopWatchPausedVerify, ClockTimerEntry and SystemBrightnessMax: the agent finished, and the checker disagreed |

Running out of actions is the main lever: the agent usually knows what to do but takes too many
steps to do it. Since this run, the planner keeps its notes and last plan between turns, sees long
text fields whole, and the harness repairs two gaps in AndroidWorld's own app data (OsmAnd's
offline map and the OpenTracks introduction). On the 16 tasks those changes target, a rerun passed
6 where the full run passed 1. A full run with those changes has not been done yet.

## Rerun it

```bash
benchmarks/androidworld/run-local.sh --max_total_cost_usd=60
```

Everything you need, including emulator setup, is in [README.md](README.md). Results go to
`~/androidworld-results`: `summary.md` has the rate and a row per task, and each episode keeps
apollo-run's own report, screenshots and event log.
