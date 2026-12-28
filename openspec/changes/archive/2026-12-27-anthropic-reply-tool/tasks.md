## 1. Providers
- [x] 1.1 Capability `jsonTool` (Anthropic, native output off, `json_tool` not false)
- [x] 1.2 `reply` tool with auto choice, instruction in place of the schema text, read the tool input, repair asks for the tool
- [x] 1.3 Tests (adapters, client, fake tool calls)

## 2. Measure
- [x] 2.1 A/B on an AndroidWorld emulator: invalid first replies and planning time per turn, with and without batching (round 4: 162 replies, 0 invalid)
