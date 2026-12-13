# finalrun-agent vs artemis: comparison and plan input

Written 2026-12-13 from `finalrun-agent-analysis.md` and `artemis-analysis.md` (same folder). Both sources were reviewed with all their upstream issues and PRs.

## 1. One-paragraph verdict

**finalrun-agent** is a QA *test runner*: YAML tests, Android and iOS native drivers over gRPC, a report web app with video, and skills for coding agents. Its agent is simple (planner then grounder), and pass or fail is whatever the planner says. **artemis** is a mobile *agent*: a much richer reasoning stack (Flash and Pro profiles, a validator, context compression, an MCP server, an accessibility helper APK), but Android only, no test format, broken CI exit codes, open security holes, and an upstream that has stopped merging. Neither has deterministic assertions, replay/caching, cost budgets, or proper CI output. The best base is finalrun's runner, drivers and test format, with artemis's agent ideas re-implemented on top, plus the gaps both share fixed from day one.

## 2. Side by side

| Area | finalrun-agent | artemis |
|---|---|---|
| Language / stack | TypeScript, Node 20, npm workspaces, Bun binary | Python 3.12, uv, LangGraph + LangChain |
| License | Apache-2.0, no NOTICE file | Apache-2.0, no NOTICE file; vendors Minitap mobile-use (Apache-2.0, has its own NOTICE) |
| Upstream health | Active, 155 of 171 PRs merged | Stalled, 8 of 164 PRs merged, none since 2026-09-29 |
| Platforms | Android (emulator + device), iOS simulator | Android only (iOS/web declared in types, no driver) |
| Device control | Own gRPC drivers: Kotlin instrumentation, Swift XCUITest | adbutils + uiautomator2 + own Accessibility Helper APK (HTTP) |
| Test format | YAML: name, setup, steps, expected_state; suites by glob; env files with variables and `${ENV}` secrets | None. Free-text goals; `batch` takes lines or a JSON list |
| Agent loop | Planner then grounder (index first, visual x/y fallback), specialised grounders, 110-iteration cap | Flash: single reactive loop (3-5 s/step). Pro: LangGraph Planner, Perception, Operator, Validator, Summarizer, Checker (15-40 s/step) |
| Verification | Planner's own `status` | Flash: model's own report. Pro: separate Checker LLM, plus pre-action XML and pixel-diff validator |
| Context handling | History string grows each turn, 2 images per call | Transcript ledger, screenshot summaries, history compression, 80k token budget, recall tools |
| LLM providers | Vercel AI SDK v6: Google, OpenAI, Anthropic; per-feature model and effort. No custom base URL (#147 open) | Many providers in theory, but ~15 issues where Gemini is hardcoded somewhere |
| Agent integration | Skills only (generate, use-cli, test-and-fix). No MCP | MCP server with 5 tools, rules installer for ~8 IDEs, SDK and HTTP client |
| Reports | `run.json`, per-step screenshots, video synced to steps, device logs, React report app | `status.json`, plan, screenshots, video, `run_outcome.json`, web console with live mirroring |
| CI output | No JUnit/SARIF; CI only via paid Cloud; no sharding | No JUnit; `batch` exits 0 even on failed verdicts |
| Parallelism | One device, one test at a time | Device pool + cross-process queue, per-device locks |
| Cost control | Tokens collected then dropped; no timeouts on LLM calls | Tokens tracked, no $; Flash unlimited turns by default |
| Security | Path traversal + XSS open (#129); secrets scrubbed from prompts and artifacts | No auth on HTTP API, shell injection (adb, ScriptNotifier, desktop notifier), unrestricted `adb shell`, auto-installed debug-signed APK, uninstalls Maestro |
| Repo tests | ~460 unit tests run on every PR; drivers only compile-checked | ~2,000 unit tests but only on manual dispatch; CI red on main |
| Spec tooling | Fab Kit (replaced OpenSpec) | none |

## 3. What each lacks that the other has

**finalrun lacks (artemis has):** a separate verdict model and pre/post-action validation; context compression and history recall; an MCP server; device pool and parallel runs; an Android helper APK for fast hierarchy reads; self-diagnosis (`mobile_diagnose`); a fast vs thorough agent profile; live progress streaming.

**artemis lacks (finalrun has):** iOS; a declarative test format with env files and secrets; secret scrubbing; native gRPC drivers; a video-synced report; correct exit codes and CI unit tests; a single binary install; per-feature model config; skills for test generation and test-and-fix.

## 4. What both lack (fix in the new repo)

1. **Deterministic assertions** (element visible, text equals, app in foreground) alongside an independent LLM verifier. Both currently trust the model.
2. **Record, cache and replay.** Store resolved actions and selectors on a green run; replay without the LLM next time; only call the LLM on a cache miss to self-heal. Biggest cost and flakiness win (finalrun gap #2, artemis #26/#154).
3. **Hard budgets**: per-call timeout and abort, per-test wall clock, max steps, max $ per test and per run, with tokens and cost in the report.
4. **CI-grade output**: JUnit XML, correct exit codes, retries with flake tagging, sharding across devices.
5. **iOS real devices** (finalrun is simulator-only; artemis has none). Unmerged artemis #175 (WebDriverAgent/devicectl) is a reference.
6. **Richer actions and environment**: pinch, drag, multi-touch (artemis #163), copy/paste, permissions, biometrics, push, deep links, locale, dark mode, network shaping, OTP helpers.
7. **Richer test DSL**: tags, reusable sub-flows, params / data-driven, hooks, per-test timeouts, platform filters.
8. **Multi-device flows** (finalrun #137, #90/#128 never merged).
9. **Provider neutrality**: OpenAI-compatible base URL (finalrun #147), Azure, Ollama, Bedrock, OpenRouter, local models; one routing layer, no hardcoded vendor.
10. **Host-agent mode**: let the IDE agent drive through MCP `observe`/`act` with no API key (artemis #114).
11. **Security by default**: no shell string building, allowlisted device commands, auth on any HTTP surface, path and HTML sanitising, screenshot redaction for secrets, opt-in helper installs.
12. **On-device tests in CI** (emulator job) and tests for the native drivers.

## 5. Unmerged upstream fixes worth porting as ideas

- finalrun: #129 security hardening, #147 OpenAI-compatible gateways, #75 network capture (HAR), #90/#128 multi-device, #106 live SSE progress, #107 video seek black frame, #103/#112 APK/IPA metadata validation.
- artemis: #56/#71/#81 adb injection, #100/#123/#144 and #149/#58 notifier injection, #119 helper APK SHA-256 check, #259 locked app + no raw adb shell, #175 iOS, #114 host-agent mode, #163 gestures, #217/#226 infinite loop on no-tool turns, #221 stale checker verdict, #227/#228 Vertex auth, #218 OpenAI Responses API.

## 6. Reuse and licensing

Both repos are Apache-2.0, so code can be copied into a new repo under any compatible license, as long as we: ship the Apache-2.0 license text, keep their copyright headers, mark modified files as changed, and add a NOTICE crediting both projects. artemis's `third_party/mobile_use` has its own NOTICE and disputed attribution (#40, #61, #73, #79), so do **not** copy from it. Recommended licence for the new repo: Apache-2.0, which keeps this simple.

## 7. Recommended direction

- **Base on TypeScript** (finalrun's stack). Its native drivers, gRPC protocol, YAML format, report app and binary packaging are the hardest parts to rebuild, and they already cover iOS. artemis's value is mostly design ideas, which port cleanly.
- **From finalrun, reuse code**: proto + Android/iOS drivers, device discovery and recording, YAML loader and env/secrets, report web app, skills.
- **From artemis, reuse designs**: Flash/Pro profiles, validator (pre-action target check + pixel diff), Checker verdict, context compression, MCP tool set and IDE rules installer, device pool, `diagnose`, helper-APK-style fast hierarchy.
- **New on day one**: assertions, replay cache, budgets, JUnit, MCP host-agent mode, provider-neutral model routing, security defaults.
