---
'apollo-run': patch
---

The bundled skills, `run --help` and the MCP server instructions now match the code: the `--allow` opt-ins, `--record-video` and `--capture-network` are listed, `run --help` says a `limits:` section in the user config caps `--max-cost-usd`, `--timeout-s`, `--max-actions` and `--max-run-cost-usd`, `act_on_device` is described as taking a short list of actions, and `expected_state` text is judged by the planner in `flash` and by a verifier model in `pro`.
