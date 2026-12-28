## Why
On Anthropic the reply schema goes in the prompt (native structured output is off: the planner schema's grammar is too large). Measured on an AndroidWorld emulator, 26% to 41% of first planner replies came back as tool-call markup or prose instead of JSON, each costing a repair call and several seconds.

## What Changes
- Anthropic without native structured output asks for a structured reply as the input of one tool, `reply` (tool choice `auto`, with an instruction to call it), instead of the schema text in the system prompt. The tool's input is validated with the Zod schema as before; a plain JSON text reply is still accepted. The repair turn asks for the tool again.
- Provider setting `json_tool: false` turns it off.

## Impact
- `packages/providers` (`adapters.ts` capability `jsonTool`, `client.ts`, `config.ts`), tests.
- Spec: `model-routing`, new requirement "Structured replies as a tool call".
