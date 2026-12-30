// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// OpenTelemetry GenAI semantic-conventions dialect: event type from gen_ai.operation.name, content
// relocated (never duplicated) from gen_ai.* attrs into the payload, with sessionist.payload_source set.

import type { AttrValue, RawLogRecord, RawSpan } from "../receiver/raw-span.js";
import { nanoToIso } from "../receiver/raw-span.js";
import type { EventPayload, SessionEventType } from "../model/session-event.js";
import type { Dialect, GroupingHints, NormalizedEvent } from "./types.js";
import {
  baseAttrsFromSpan,
  groupingFromSpan,
  parseMaybeJson,
  spanEventsToAttr,
  statusFromSpan,
} from "./shared.js";

const LLM_OPS = new Set(["chat", "text_completion", "generate_content", "embeddings", "fetch_response", "realtime_inference"]);
// Named values only: invoke_{framework_entrypoint} is open-ended, and a prefix match would guess.
const BRACKET_OPS = new Set(["invoke_agent", "invoke_workflow", "invoke_runner"]);

/** The general exception log record and the per-operation ones. */
const EXCEPTION_EVENTS = new Set([
  "gen_ai.client.operation.exception",
  "gen_ai.client.inference.exception",
  "gen_ai.client.embeddings.exception",
  "gen_ai.client.fetch_response.exception",
  "gen_ai.client.invoke_agent.exception",
  "gen_ai.invoke_agent.exception",
  "gen_ai.execute_tool.exception",
]);

/** Also-accepted register id (docs/also-accepted.md): a content attribute sent as a JSON string
 *  where the pinned convention requires a structured value. */
const JSON_STRING_CONTENT = "json-string-content";

/** True when a content attribute arrived as a string and was read as the JSON it holds. */
function readFromJsonString(raw: AttrValue, parsed: { value: unknown; parseError: boolean }): boolean {
  return typeof raw === "string" && !parsed.parseError && typeof parsed.value !== "string";
}

/** Content-by-reference attributes: a URI stands in for the content. */
const REF_ATTRS = [
  "gen_ai.input.messages_ref",
  "gen_ai.output.messages_ref",
  "gen_ai.system_instructions_ref",
  "gen_ai.tool.definitions_ref",
];

function hasGenAiAttrs(attrs: Record<string, AttrValue>): boolean {
  for (const key of Object.keys(attrs)) {
    if (key.startsWith("gen_ai.")) return true;
  }
  return false;
}

interface ExtractedPayload {
  payload?: EventPayload;
  source?: string;
  parseError: boolean;
  /** Attr keys relocated into the payload (removed from stored attrs). */
  consumedAttrKeys: string[];
  /** Reference attributes present when no inline content was. Preserved in
   *  attrs; listed so the viewer can say where the content lives. */
  refs: string[];
  /** A content attribute was read out of a JSON string. */
  jsonString: boolean;
}

function extractContent(span: RawSpan, op: unknown): ExtractedPayload {
  const out: ExtractedPayload = { parseError: false, consumedAttrKeys: [], refs: [], jsonString: false };
  const a = span.attributes;

  const take = (key: string): unknown => {
    const raw = a[key];
    if (raw === undefined) return undefined;
    const parsed = parseMaybeJson(raw);
    if (parsed.parseError) out.parseError = true;
    if (readFromJsonString(raw, parsed)) out.jsonString = true;
    out.consumedAttrKeys.push(key);
    return parsed.value;
  };

  let input: unknown;
  let output: unknown;

  if (op === "retrieval") {
    input = take("gen_ai.retrieval.query.text");
    output = take("gen_ai.retrieval.documents");
    if (input !== undefined || output !== undefined) out.source = "gen_ai.retrieval";
  } else {
    // Message content on span attributes (inference and agent operations).
    const messages = take("gen_ai.input.messages");
    output = take("gen_ai.output.messages");
    const systemInstructions = take("gen_ai.system_instructions");
    const toolDefinitions = take("gen_ai.tool.definitions");
    if (messages !== undefined || output !== undefined || systemInstructions !== undefined || toolDefinitions !== undefined) {
      out.source = "gen_ai.input.messages";
      if (systemInstructions === undefined && toolDefinitions === undefined) {
        input = messages;
      } else {
        const shaped: Record<string, unknown> = {};
        if (systemInstructions !== undefined) shaped["system_instructions"] = systemInstructions;
        if (toolDefinitions !== undefined) shaped["tool_definitions"] = toolDefinitions;
        if (messages !== undefined) shaped["messages"] = messages;
        input = shaped;
      }
    }

    // Tool IO attrs (execute_tool, including MCP tool calls).
    if (input === undefined && output === undefined) {
      input = take("gen_ai.tool.call.arguments");
      output = take("gen_ai.tool.call.result");
      if (input !== undefined || output !== undefined) out.source = "gen_ai.tool.call";
    }

    // Content by reference: record the attribute; nothing is fetched.
    if (input === undefined && output === undefined) {
      for (const key of REF_ATTRS) if (a[key] !== undefined) out.refs.push(key);
      if (out.refs.length > 0) out.source = "reference";
    }
  }

  if (input !== undefined || output !== undefined) {
    const payload: EventPayload = {};
    if (input !== undefined) payload.input = input;
    if (output !== undefined) payload.output = output;
    out.payload = payload;
  }
  return out;
}

function buildAttrs(span: RawSpan, extracted: ExtractedPayload): Record<string, unknown> {
  const attrs = baseAttrsFromSpan(span);
  for (const key of extracted.consumedAttrKeys) delete attrs[key];
  const remaining = span.events.filter((ev) => ev.name !== "exception");
  const serialized = spanEventsToAttr(remaining);
  if (serialized !== undefined) attrs["otel.events"] = serialized;
  if (extracted.source !== undefined) attrs["sessionist.payload_source"] = extracted.source;
  if (extracted.consumedAttrKeys.length > 0) attrs["sessionist.relocated_attrs"] = [...extracted.consumedAttrKeys];
  if (extracted.refs.length > 0) attrs["sessionist.payload_refs"] = extracted.refs;
  if (extracted.parseError) attrs["sessionist.payload_parse_error"] = true;
  if (extracted.jsonString) attrs["sessionist.also_accepted"] = [JSON_STRING_CONTENT];
  return attrs;
}

/** Exception span events become their own error events. */
function exceptionEvents(span: RawSpan, grouping: GroupingHints): NormalizedEvent[] {
  const out: NormalizedEvent[] = [];
  for (const ev of span.events) {
    if (ev.name !== "exception") continue;
    const type = ev.attributes["exception.type"];
    out.push({
      ts: ev.timeUnixNano > 0n ? nanoToIso(ev.timeUnixNano) : nanoToIso(span.endTimeUnixNano),
      type: "error",
      name: typeof type === "string" ? type : "exception",
      status: "error",
      attrs: { ...ev.attributes, "sessionist.derived": "span_event" },
      provenance: { traceId: span.traceId, spanId: span.spanId, dialect: "otel-genai", captureMode: "otlp" },
      grouping,
    });
  }
  return out;
}

export const otelGenai: Dialect = {
  name: "otel-genai",

  matches(span: RawSpan): boolean {
    return hasGenAiAttrs(span.attributes);
  },

  normalize(span: RawSpan): NormalizedEvent[] {
    const op = span.attributes["gen_ai.operation.name"];
    const grouping = groupingFromSpan(span);
    const extracted = extractContent(span, op);
    const attrs = buildAttrs(span, extracted);
    const status = statusFromSpan(span);
    const startTs = nanoToIso(span.startTimeUnixNano);
    const durationMs =
      span.endTimeUnixNano > 0n && span.startTimeUnixNano > 0n
        ? Number(span.endTimeUnixNano - span.startTimeUnixNano) / 1e6
        : undefined;
    const provenance = {
      traceId: span.traceId,
      spanId: span.spanId,
      dialect: "otel-genai",
      captureMode: "otlp" as const,
    };

    const pick = (key: string): string | undefined => {
      const v = span.attributes[key];
      return typeof v === "string" && v !== "" ? v : undefined;
    };

    let events: NormalizedEvent[];

    if (typeof op === "string" && BRACKET_OPS.has(op)) {
      // Project the span as start/end point events; the shared provenance.spanId lets the
      // player render them as one bracket.
      // An agent, a workflow and a framework entrypoint are all named by gen_ai.agent.name.
      const name = pick("gen_ai.agent.name") ?? span.name;
      const start: NormalizedEvent = {
        ts: startTs,
        type: "agent_start",
        name,
        status: "unset", // the outcome is not knowable at the start instant
        attrs: { ...attrs, "sessionist.derived": "span_boundary", "sessionist.boundary": "start" },
        provenance,
        grouping,
      };
      if (extracted.payload?.input !== undefined) start.payload = { input: extracted.payload.input };
      const end: NormalizedEvent = {
        ts: nanoToIso(span.endTimeUnixNano),
        type: "agent_end",
        name,
        status,
        attrs: { ...attrs, "sessionist.derived": "span_boundary", "sessionist.boundary": "end" },
        provenance,
        grouping,
      };
      if (durationMs !== undefined) end.durationMs = durationMs;
      if (extracted.payload?.output !== undefined) end.payload = { output: extracted.payload.output };
      events = [start, end];
    } else {
      let type: SessionEventType;
      let name: string;
      if (typeof op === "string" && LLM_OPS.has(op)) {
        type = "llm_call";
        name = pick("gen_ai.request.model") ?? pick("gen_ai.response.model") ?? span.name;
      } else if (op === "execute_tool") {
        const target = pick("gen_ai.transfer.target.name");
        if (target !== undefined || pick("gen_ai.transfer.mode") !== undefined) {
          // gen_ai.transfer.*: a tool call that hands control to another agent.
          type = "handoff";
          name = target ?? pick("gen_ai.tool.name") ?? span.name;
        } else {
          type = "tool_call";
          name = pick("gen_ai.tool.name") ?? span.name;
        }
      } else if (op === "retrieval") {
        type = "retrieval";
        name = pick("gen_ai.data_source.id") ?? span.name;
      } else {
        // Other operation names (plan, create_agent, memory ops, user_speech, unknown) stay a plain span.
        type = "span";
        name = span.name;
      }
      const event: NormalizedEvent = { ts: startTs, type, name, status, attrs, provenance, grouping };
      if (durationMs !== undefined) event.durationMs = durationMs;
      if (extracted.payload !== undefined) event.payload = extracted.payload;
      events = [event];
    }

    return [...events, ...exceptionEvents(span, grouping)];
  },

  matchesLog(log: RawLogRecord): boolean {
    const eventName = log.eventName ?? (typeof log.attributes["event.name"] === "string" ? (log.attributes["event.name"] as string) : undefined);
    return (eventName !== undefined && eventName.startsWith("gen_ai.")) || hasGenAiAttrs(log.attributes);
  },

  /** gen_ai log records: inference.operation.details content relocates into the payload, the
   *  exception records become error events, anything else is a plain event. A record's body is
   *  its payload, or is kept as `otel.body` beside a payload made from its attributes. */
  normalizeLog(log: RawLogRecord): NormalizedEvent[] {
    const eventName =
      log.eventName ?? (typeof log.attributes["event.name"] === "string" ? (log.attributes["event.name"] as string) : "log");
    const tsNano = log.timeUnixNano && log.timeUnixNano > 0n ? log.timeUnixNano : log.observedTimeUnixNano;
    if (tsNano === undefined || tsNano === 0n) return []; // a record with no time cannot be placed on a timeline

    const attrs: Record<string, unknown> = { ...log.attributes };
    for (const [k, v] of Object.entries(log.resource.attributes)) attrs[`resource.${k}`] = v;
    if (log.scope?.name !== undefined) attrs["otel.scope.name"] = log.scope.name;
    if (log.severityText !== undefined) attrs["otel.severity_text"] = log.severityText;
    if (log.severityNumber !== undefined) attrs["otel.severity_number"] = log.severityNumber;
    attrs["sessionist.signal"] = "logs";

    let type: SessionEventType = "span";
    let name = eventName;
    let status: NormalizedEvent["status"] = "unset";
    let payload: EventPayload | undefined;
    if (eventName === "gen_ai.client.inference.operation.details") {
      const p: EventPayload = {};
      const relocated: string[] = [];
      let jsonString = false;
      const takeLog = (key: string): unknown => {
        const raw = attrs[key] as AttrValue | undefined;
        if (raw === undefined) return undefined;
        delete attrs[key];
        relocated.push(key);
        const parsed = parseMaybeJson(raw);
        if (readFromJsonString(raw, parsed)) jsonString = true;
        return parsed.value;
      };
      const messages = takeLog("gen_ai.input.messages");
      const output = takeLog("gen_ai.output.messages");
      const systemInstructions = takeLog("gen_ai.system_instructions");
      const toolDefinitions = takeLog("gen_ai.tool.definitions");
      if (systemInstructions === undefined && toolDefinitions === undefined) {
        if (messages !== undefined) p.input = messages;
      } else {
        const shaped: Record<string, unknown> = {};
        if (systemInstructions !== undefined) shaped["system_instructions"] = systemInstructions;
        if (toolDefinitions !== undefined) shaped["tool_definitions"] = toolDefinitions;
        if (messages !== undefined) shaped["messages"] = messages;
        p.input = shaped;
      }
      if (output !== undefined) p.output = output;
      if (p.input !== undefined || p.output !== undefined) {
        payload = p;
        attrs["sessionist.payload_source"] = "log_attributes";
        attrs["sessionist.relocated_attrs"] = relocated;
        if (jsonString) attrs["sessionist.also_accepted"] = [JSON_STRING_CONTENT];
      }
    } else if (EXCEPTION_EVENTS.has(eventName)) {
      type = "error";
      status = "error";
      const exceptionType = log.attributes["exception.type"];
      if (typeof exceptionType === "string" && exceptionType !== "") name = exceptionType;
      attrs["sessionist.derived"] = "log_event";
    }
    // A record's body is never dropped. It is the payload when the record's attributes made
    // none, and it is kept beside a payload that they did make.
    if (log.body !== undefined) {
      if (payload === undefined) payload = { input: log.body };
      else attrs["otel.body"] = log.body;
    }

    const grouping: GroupingHints = { startNano: tsNano };
    const svc = log.resource.attributes["service.name"];
    if (typeof svc === "string" && svc !== "") grouping.serviceName = svc;
    const conv = log.attributes["gen_ai.conversation.id"];
    if (typeof conv === "string" && conv !== "") grouping.conversationId = conv;
    const sess = log.attributes["session.id"];
    if (typeof sess === "string" && sess !== "") grouping.explicitSessionId = sess;

    const event: NormalizedEvent = {
      ts: nanoToIso(tsNano),
      type,
      name,
      status,
      attrs,
      provenance: {
        traceId: log.traceId ?? "",
        spanId: log.spanId ?? "",
        dialect: "otel-genai",
        captureMode: "otlp",
      },
      grouping,
    };
    if (payload !== undefined) event.payload = payload;
    return [event];
  },
};
