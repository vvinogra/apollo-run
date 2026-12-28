# How apollo-run compares

**Short answer:** Appium and Maestro run steps you script against selectors. Mobilerun (Droidrun)
lets an LLM agent control a phone. apollo-run is a test runner built around an LLM agent: plain
English steps, deterministic asserts that overrule the model, a replay cache so reruns rarely call
the model, and CI output.

| | apollo-run | [Maestro](https://maestro.dev) | [Appium](https://appium.io) | [Mobilerun (Droidrun)](https://github.com/droidrun/mobilerun) |
| --- | --- | --- | --- | --- |
| How you write a test | YAML: plain-English steps plus `assert:` and `device:` steps | YAML flows of commands that target elements by text or id | Code (Java, Python, JS and more) with element locators | Natural-language goals, from a CLI or Python |
| Who finds the elements | An LLM agent, every step | Your selectors | Your locators | An LLM agent |
| Model use | Every step on the first run; passing steps replay with no model call, a written check still looked at once | Optional, experimental `assertWithAI` | None | Every step |
| What decides pass or fail | Deterministic asserts first; the model only where you wrote no assert | Your asserts | Your asserts | The agent |
| CI output | JUnit, summary files, exit codes, retries, shards, cost caps | Yes | Through your test framework | Not a focus |
| Platforms | Android, iOS simulators, iPhones and iPads on iOS 18+ | Android, iOS | Android, iOS and more | Android, iOS |
| Inside a coding agent | MCP server: run tests or drive the phone | [Maestro MCP](https://docs.maestro.dev/get-started/maestro-mcp) | [appium-mcp](https://github.com/appium/appium-mcp) | Python API and CLI |
| License | Apache-2.0 | Apache-2.0 (CLI) | Apache-2.0 | MIT |

## When to pick something else

- **Your selector-based suite is stable and fast.** Keep it. apollo-run's first run of a step calls
  a model and is slower than a scripted tap.
- **You need pixel-exact or timing-exact checks.** Script them; an agent is not the right tool.
- **You want a general phone agent, not tests.** Mobilerun is built for that.

## Where apollo-run fits

- Flows that change often, where selectors break every release.
- Teams with no time to write and keep page objects.
- Coding agents that should check the mobile app they just changed, before a human looks.

## Projects apollo-run builds on

Two Apache-2.0 projects came first. apollo-run reuses code from finalrun-agent, changed for
apollo-run, and takes ideas but no code from Artemis.

| | apollo-run | [finalrun-agent](https://github.com/final-run/finalrun-agent) | [Artemis](https://github.com/google/artemis) |
| --- | --- | --- | --- |
| How you write a test | YAML: plain-English steps plus `assert:` and `device:` steps | YAML: plain-English steps | Free-text goals |
| Platforms | Android, iOS simulators, iPhones and iPads on iOS 18+ | Android, iOS simulators | Android |
| Inside a coding agent | MCP server and skills | Skills | MCP server |

Each tool moves quickly: check their docs for the current state. Facts here were checked in
December 2026 against each project's own documentation and README.
