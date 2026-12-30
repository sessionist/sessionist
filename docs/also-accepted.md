# Also accepted

Sessionist reads the OpenTelemetry GenAI semantic conventions at one pinned version, currently **v0.1.0**. Everything that version defines is read as it defines it.

This page lists the shapes Sessionist also reads that the pinned version does not define. Each entry is a shape on the wire, never a framework. Each carries an id, the reason it is read, and the condition under which it will stop being read. Anything not defined by the pinned version and not listed here is kept verbatim as a plain step and never interpreted.

## `json-string-content`

**What is accepted.** A content attribute sent as a JSON string holding an object or an array, where v0.1.0 requires a structured value ("MUST be recorded as an AnyValue"). The attributes: `gen_ai.input.messages`, `gen_ai.output.messages`, `gen_ai.system_instructions`, `gen_ai.tool.definitions`, `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result` and `gen_ai.retrieval.documents`, on a span or on a `gen_ai.client.inference.operation.details` log record.

**How it is read.** The string is parsed and the content is read exactly as the structured form is: the same payload, the same step. A string that does not parse is kept verbatim as the payload and the step carries `sessionist.payload_parse_error`.

**How a session shows it.** Each step read this way carries `sessionist.also_accepted: ["json-string-content"]`. The content of such a step is complete; the attribute records how it arrived.

**Why.** The convention allowed this encoding on spans before v0.1.0, and frameworks in current release still send it (verified 2026-12-06). Without this entry their runs would be recorded with the prompts and tool results left in attributes as text.

**Exit condition.** At a re-pin, every framework with a page on the Sessionist site sends the structured form in its current release. The entry is then removed in the next minor release, and the changelog says so.

## How entries change

An entry is added or removed in a release, with a changelog line. Each time the pinned version moves, every entry is reviewed against its exit condition.
