# The session file format (`sessionist/v1`)

*This specification is MIT-licensed like the rest of the repository (see the root
`LICENSE`), so that anyone may implement the format.*

`*.session.jsonl` is Sessionist's portable session artifact: one agent run,
self-contained, committable to a repo, attachable to a bug report. This
document is the format's public specification. **The format is a public
contract**: changes may only be additive; any rename, removal, or semantic
change requires a new format version string and a migration note here.

## Shape

UTF-8 text, LF line endings, one JSON object per line, no compression (gzip
externally if you like — the file stays valid after gunzip).

- **Line 1 — header:**

  ```json
  {"format": "sessionist/v1", "session": {"id": "…", "startedAt": "…", "endedAt": "…", "service": "…", "eventCount": 21, "status": "ok", "meta": {…}}}
  ```

  `session` fields mirror the Query API's session summary. Optional fields
  (`endedAt`, `service`, `label`) are absent when unknown — never null-padded.
  `meta.sessionist.*` holds assembly provenance (grouping rule, group key, gap
  window, close reason, and `export_range` when the file is a step clip).

- **Every following line — one `SessionEvent`, in `seq` order:**

  ```json
  {"sessionId": "…", "seq": 0, "ts": "2026-08-25T22:41:34.343610880Z", "durationMs": 2524.7, "type": "llm_call", "name": "gpt-4o", "status": "ok", "attrs": {…}, "payload": {"input": …, "output": …}, "provenance": {"traceId": "…", "spanId": "…", "dialect": "otel-genai", "captureMode": "otlp"}}
  ```

  Payloads are inlined in full — the file is self-contained; nothing
  references the exporting machine. A payload has `input`, `output`, or
  both; on a step that arrived sealed and was not opened it has `sealed`,
  the encrypted value as a string (added in 0.2.2; a reader that knows only
  `input` and `output` sees such a step as having neither).

## Field semantics

- `seq` — dense per-session **commit order** (arrival at the receiver), the
  event's identity within the session. It is not necessarily chronological:
  spans export when they end, so a parent often arrives after its children.
  Sort by (`ts`, `seq`) for the narrative order; `seq` order is the forensic
  record of what arrived when, and is the file's line order.
- `ts` — ISO 8601 UTC with 9 fractional digits (lossless OTLP nanoseconds).
  Fixed width: lexicographic order equals chronological order.
- `type` — `agent_start | agent_end | llm_call | tool_call | retrieval |
  handoff | error | user_message | assistant_message | span`. `span` is the
  passthrough type: telemetry no dialect recognized, preserved verbatim.
- `status` — mechanical only (`ok | error | unset`), from the source span
  status. Judgments are not in this file; they live in annotations.
- `attrs` — flat, namespaced. Source namespaces (`gen_ai.*`, `mcp.*`,
  `resource.*`, `otel.*`, anything else the emitter sent) are verbatim;
  everything Sessionist derived is under `sessionist.*` (e.g. `group_rule`,
  `late_arrival`, `payload_source`, `relocated_attrs`, `payload_refs`,
  `also_accepted`, `derived`). `sessionist.also_accepted` is a list of ids
  from [also-accepted.md](also-accepted.md), present on a step whose content
  was read from a shape the pinned convention does not define; the content of
  such a step is complete. Content recognized by a dialect is *relocated* from attrs into
  `payload` — never duplicated, never dropped. `sessionist.relocated_attrs`
  lists exactly which attribute keys moved, in the order they were taken;
  `sessionist.payload_source` is the coarser category of what moved, and the
  only marker on events recorded before `relocated_attrs` existed. Current
  `payload_source` values: `gen_ai.input.messages` (messages, system
  instructions, and tool definitions from span attributes; `payload.input` is
  the message array, or an object with `messages`, `system_instructions`,
  `tool_definitions` when the latter are present), `log_attributes` (the same
  from a `gen_ai.client.inference.operation.details` log record),
  `gen_ai.tool.call` (tool arguments and result), `gen_ai.retrieval` (query
  text and documents), `reference` (no inline content; the `gen_ai.*_ref`
  URIs stay in attrs, listed under `sessionist.payload_refs`, and are never
  fetched), and `sealed` (the step arrived sealed and was not opened; its
  encrypted value, the attribute `sessionist.sealed`, is in `payload.sealed`
  as a string, exactly as it arrived). New values may be added; readers must
  not assume the list is closed. A log record's body is the step's
  `payload.input`, or the attribute `otel.body` when the record's own
  attributes made the payload.
- `provenance` — the link back to the wire: trace/span ids, which dialect
  normalized it, and the capture mode (`otlp`; `proxy` marks partial captures
  written by versions that shipped the pass-through proxy, and still imports).

## Round-trip guarantee

`sessionist export` then `sessionist import` on a fresh machine, then
`sessionist export` again produces a **byte-identical** file (tested in
`tests/roundtrip.test.ts`). To keep this property:

- Field order in each line is canonical (the order shown above); `attrs`,
  `payload`, and `meta` preserve their own key order through parse/stringify.
- Import stores header values verbatim — counts and status are never
  recomputed from events.
- Sessions are immutable: importing an id that already exists is an error,
  never an overwrite.

## Importing a `*.session.html` from an earlier release

Releases up to 0.2.0 could wrap the session file in one HTML page that carried
the viewer. Nothing writes that container now, and `import` still reads it: the
`.session.jsonl` content sits in it as a gzip+base64 blob in
`<script id="sessionist-session" type="application/gzip+base64">`, and
`sessionist import file.session.html` unwraps that blob and imports exactly as
if given the `.jsonl`, byte-equal.

## Version history

- `sessionist/v1` — initial format (2026-08).
