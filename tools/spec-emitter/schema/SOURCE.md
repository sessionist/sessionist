# Vendored from the OpenTelemetry GenAI semantic conventions

Source repository: https://github.com/open-telemetry/semantic-conventions-genai
Pinned version: `v0.1.0`, commit `d0e74ba6c48bcc4ded473b1828a8212f06b23753` (2026-11-21)

- `gen-ai-*.json` — `model/gen-ai/*.json`, the JSON schemas for the content
  attributes (`gen_ai.input.messages`, `gen_ai.output.messages`,
  `gen_ai.system_instructions`, `gen_ai.tool.call.arguments`,
  `gen_ai.tool.call.result`, `gen_ai.tool.definitions`,
  `gen_ai.memory.records`, `gen_ai.retrieval.documents`,
  `gen_ai.prompt.variables`).
- `cases/*.yaml` — `docs/gen-ai/non-normative/tests/cases/*.yaml`, the spec's
  own sample documents with the validation errors each schema reports.

Re-pinning is a deliberate change in its own commit, never automatic: pin a
tagged release, update the version and commit here and in `../emit.ts`,
re-download both sets, regenerate the corpus (`npm run fixtures`), run the
suite, and re-check the scenario list in `tools/spec-emitter/scenarios.ts`
against the span tables, the event list and the `gen_ai.operation.name` enum.
Then re-run the framework examples and review each entry of
`docs/also-accepted.md` against its exit condition.

These files are the specification's and carry its license (Apache-2.0).
