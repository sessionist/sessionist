// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// Each spec fixture exercises one feature of the GenAI semantic conventions
// (tools/spec-emitter/scenarios.ts); these tests state what the reader must make of it.

import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runPipeline, type PipelineResult } from "./helpers/replay.js";

const SPEC_DIR = join(import.meta.dirname, "..", "fixtures", "spec");

type Ev = PipelineResult["timelines"][string][number];

function events(r: PipelineResult): Ev[] {
  return Object.values(r.timelines).flat();
}

function byTs(r: PipelineResult): Ev[] {
  return events(r).sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.seq - b.seq));
}

function types(r: PipelineResult): string[] {
  return byTs(r).map((e) => e.type);
}

function rule(r: PipelineResult): unknown {
  const meta = r.sessions[0]!.meta["sessionist"] as Record<string, unknown>;
  return meta["grouping_rule"];
}

function load(name: string): PipelineResult {
  return runPipeline(join(SPEC_DIR, name));
}

function inputMessages(e: Ev): unknown[] {
  const input = (e.payload as { input?: unknown } | undefined)?.input;
  if (Array.isArray(input)) return input;
  const shaped = input as { messages?: unknown[] } | undefined;
  return shaped?.messages ?? [];
}

describe("agent-tool-loop", () => {
  const r = load("agent-tool-loop");
  it("is one session grouped by gen_ai.conversation.id", () => {
    expect(r.sessions).toHaveLength(1);
    expect(rule(r)).toBe("conversation_id");
    expect(r.sessions[0]!.service).toBe("spec-emitter");
  });
  it("reads the bracket, two model calls, and the tool call in time order", () => {
    expect(types(r)).toEqual(["agent_start", "llm_call", "tool_call", "llm_call", "agent_end"]);
  });
  it("relocates message content into payloads with the source recorded and the keys named", () => {
    const calls = byTs(r).filter((e) => e.type === "llm_call");
    for (const c of calls) {
      expect(c.attrs["sessionist.payload_source"]).toBe("gen_ai.input.messages");
      expect(c.attrs["gen_ai.input.messages"]).toBeUndefined(); // relocated, not duplicated
      const relocated = c.attrs["sessionist.relocated_attrs"] as string[];
      expect(relocated).toEqual(expect.arrayContaining(["gen_ai.input.messages", "gen_ai.system_instructions"]));
      for (const key of relocated) expect(c.attrs[key]).toBeUndefined();
      const input = (c.payload as { input: { system_instructions: unknown; messages: unknown[] } }).input;
      expect(Array.isArray(input.system_instructions)).toBe(true);
      expect(input.messages.length).toBeGreaterThan(0);
    }
    expect(inputMessages(calls[1]!)).toHaveLength(3); // user, assistant tool_call, tool response
  });
  it("links the tool call to the model's tool_call part by id", () => {
    const tool = byTs(r).find((e) => e.type === "tool_call")!;
    expect(tool.name).toBe("get_weather");
    expect(tool.attrs["gen_ai.tool.call.id"]).toBe("call_0001");
    expect(tool.attrs["sessionist.payload_source"]).toBe("gen_ai.tool.call");
    expect(tool.attrs["sessionist.relocated_attrs"]).toEqual(["gen_ai.tool.call.arguments", "gen_ai.tool.call.result"]);
    const firstCall = byTs(r).find((e) => e.type === "llm_call")!;
    const output = (firstCall.payload as { output: { parts: { id?: string }[] }[] }).output;
    expect(output[0]!.parts[0]!.id).toBe("call_0001");
  });
  it("names the bracket from gen_ai.agent.name and keeps usage attributes", () => {
    const start = byTs(r)[0]!;
    expect(start.name).toBe("weather-agent");
    const call = byTs(r).find((e) => e.type === "llm_call")!;
    expect(call.attrs["gen_ai.usage.input_tokens"]).toBe(42);
    expect(call.attrs["gen_ai.response.finish_reasons"]).toEqual(["tool_call"]);
  });
  it("reads structured content as the convention defines it, with no exception recorded", () => {
    for (const e of events(r)) expect(e.attrs["sessionist.also_accepted"]).toBeUndefined();
  });
});

describe("json-string-content (also-accepted register)", () => {
  const r = load("json-string-content");
  const structured = load("agent-tool-loop");
  it("reads content sent as JSON strings into the same payloads as the structured form", () => {
    expect(types(r)).toEqual(types(structured));
    const payloads = (x: PipelineResult): unknown[] => byTs(x).map((e) => e.payload);
    expect(payloads(r)).toEqual(payloads(structured));
  });
  it("names the register entry on every step read that way, and on no other", () => {
    for (const e of events(r)) {
      if (e.hasPayload) expect(e.attrs["sessionist.also_accepted"]).toEqual(["json-string-content"]);
      else expect(e.attrs["sessionist.also_accepted"]).toBeUndefined();
    }
    expect(events(r).filter((e) => e.hasPayload).length).toBeGreaterThan(0);
  });
});

describe("content-as-log-record", () => {
  const r = load("content-as-log-record");
  it("keeps metadata-only spans as model calls without payloads", () => {
    const calls = events(r).filter((e) => e.type === "llm_call");
    expect(calls).toHaveLength(2);
    for (const c of calls) expect(c.hasPayload).toBe(false);
  });
  it("relocates the operation.details log record's content into a payload on the logs signal", () => {
    const details = events(r).filter((e) => e.name === "gen_ai.client.inference.operation.details");
    expect(details).toHaveLength(2);
    for (const d of details) {
      expect(d.attrs["sessionist.signal"]).toBe("logs");
      expect(d.attrs["sessionist.payload_source"]).toBe("log_attributes");
      expect(d.attrs["sessionist.relocated_attrs"]).toContain("gen_ai.input.messages");
      expect(d.attrs["gen_ai.input.messages"]).toBeUndefined();
      expect(d.hasPayload).toBe(true);
    }
    expect(r.sessions).toHaveLength(1); // the record's gen_ai.conversation.id groups it with the spans
  });
});

describe("error-path", () => {
  const r = load("error-path");
  it("carries error status on the tool call, the model call, and the bracket end", () => {
    const tool = events(r).find((e) => e.type === "tool_call")!;
    expect(tool.status).toBe("error");
    expect(tool.attrs["error.type"]).toBe("TimeoutError");
    expect(tool.attrs["otel.status_message"]).toBe("upstream timeout");
    const end = events(r).find((e) => e.type === "agent_end")!;
    expect(end.status).toBe("error");
    expect(r.sessions[0]!.status).toBe("error");
  });
  it("surfaces the exception span event as its own error event", () => {
    const err = events(r).find((e) => e.type === "error")!;
    expect(err.name).toBe("RateLimitError");
    expect(err.attrs["exception.message"]).toBe("429 Too Many Requests");
    expect(err.attrs["sessionist.derived"]).toBe("span_event");
  });
});

describe("no-conversation-id", () => {
  const r = load("no-conversation-id");
  it("falls to the same-service time window", () => {
    expect(["time_window", "new_session"]).toContain(rule(r));
    expect(r.sessions).toHaveLength(1);
    expect(events(r).filter((e) => e.type === "agent_start")).toHaveLength(2);
  });
});

describe("explicit-session-id", () => {
  const r = load("explicit-session-id");
  it("groups by session.id when there is no conversation id", () => {
    expect(rule(r)).toBe("session_id");
    const meta = r.sessions[0]!.meta["sessionist"] as Record<string, unknown>;
    expect(meta["group_key"]).toBe("sess:app-session-0042");
  });
});

describe("subagent", () => {
  const r = load("subagent");
  it("nests the child agent under the outer one by parent span id", () => {
    const starts = byTs(r).filter((e) => e.type === "agent_start");
    expect(starts.map((e) => e.name)).toEqual(["planner", "weather-agent"]);
    const outer = starts[0]!;
    const inner = starts[1]!;
    expect(inner.attrs["otel.parent_span_id"]).toBe(outer.provenance.spanId);
    const innerCalls = events(r).filter((e) => e.type === "llm_call" && e.attrs["otel.parent_span_id"] === inner.provenance.spanId);
    expect(innerCalls).toHaveLength(2);
  });
});

describe("other-operations", () => {
  const r = load("other-operations");
  it("maps every inference operation to a model call", () => {
    const calls = events(r).filter((e) => e.type === "llm_call");
    expect(calls.map((e) => e.attrs["gen_ai.operation.name"]).sort()).toEqual(["embeddings", "generate_content", "text_completion"]);
  });
  it("keeps create_agent, plan, and an unknown operation as plain spans with nothing guessed", () => {
    const plain = events(r).filter((e) => e.type === "span");
    expect(plain.map((e) => e.attrs["gen_ai.operation.name"]).sort()).toEqual(["create_agent", "plan", "summon_dragon"]);
    expect(plain.find((e) => e.name === "summon_dragon")!.hasPayload).toBe(false);
  });
});

describe("passthrough-mixed", () => {
  const r = load("passthrough-mixed");
  it("keeps the HTTP and database spans verbatim, nested under the tool call", () => {
    const tool = events(r).find((e) => e.type === "tool_call")!;
    const http = events(r).find((e) => e.name === "GET")!;
    const db = events(r).find((e) => e.name === "SELECT weather_cache")!;
    expect(http.type).toBe("span");
    expect(http.provenance.dialect).toBe("passthrough");
    expect(http.attrs["url.full"]).toBe("https://weather.example.test/v1/current?city=Paris");
    expect(http.attrs["otel.parent_span_id"]).toBe(tool.provenance.spanId);
    expect(db.attrs["db.query.text"]).toBe("SELECT payload FROM weather_cache WHERE city = ?");
    expect(r.sessions).toHaveLength(1);
  });
});

describe("large-payload", () => {
  const r = load("large-payload");
  it("round-trips a payload over the blob threshold intact", () => {
    const call = events(r).find((e) => e.type === "llm_call")!;
    const text = (inputMessages(call)[0] as { parts: { content: string }[] }).parts[0]!.content;
    expect(text.length).toBeGreaterThan(32 * 1024);
    expect(text.endsWith("afternoon. ")).toBe(true);
  });
});

describe("content-by-reference", () => {
  const r = load("content-by-reference");
  it("records the references as the payload source and fetches nothing", () => {
    const call = events(r).find((e) => e.type === "llm_call")!;
    expect(call.hasPayload).toBe(false);
    expect(call.attrs["sessionist.payload_source"]).toBe("reference");
    expect(call.attrs["sessionist.relocated_attrs"]).toBeUndefined(); // nothing moved
    expect(call.attrs["sessionist.payload_refs"]).toEqual([
      "gen_ai.input.messages_ref",
      "gen_ai.output.messages_ref",
      "gen_ai.system_instructions_ref",
    ]);
    expect(call.attrs["gen_ai.input.messages_ref"]).toBe("s3://spec-emitter/run-0001/chat-0001/input.json");
  });
});

describe("workflow-and-plan", () => {
  const r = load("workflow-and-plan");
  it("renders the workflow as a bracket named from gen_ai.agent.name, the plan as a plain span", () => {
    const starts = byTs(r).filter((e) => e.type === "agent_start");
    expect(starts.map((e) => e.name)).toEqual(["daily-report", "weather-agent"]);
    expect(starts[0]!.attrs["gen_ai.operation.name"]).toBe("invoke_workflow");
    const plan = events(r).find((e) => e.name === "plan daily-report")!;
    expect(plan.type).toBe("span");
    expect(plan.attrs["otel.parent_span_id"]).toBe(starts[0]!.provenance.spanId);
  });
});

describe("retrieval", () => {
  const r = load("retrieval");
  it("emits a retrieval event with the query and documents as payload", () => {
    const ret = events(r).find((e) => e.type === "retrieval")!;
    expect(ret.name).toBe("retrieval"); // the in-process span carries no data source id; the span name stands
    expect(ret.attrs["otel.span.kind"]).toBe(1); // INTERNAL
    expect(ret.attrs["sessionist.payload_source"]).toBe("gen_ai.retrieval");
    expect(ret.attrs["sessionist.relocated_attrs"]).toEqual(["gen_ai.retrieval.query.text", "gen_ai.retrieval.documents"]);
    expect(ret.attrs["gen_ai.retrieval.top_k"]).toBe(3);
    const p = ret.payload as { input: string; output: { id: string }[] };
    expect(p.input).toBe("rain policy");
    expect(p.output.map((d) => d.id)).toEqual(["doc_123", "doc_456", "doc_789"]);
  });
});

describe("mcp-tool-call", () => {
  const r = load("mcp-tool-call");
  it("renders both MCP spans as tool calls, server nested under client, never deduplicated", () => {
    const tools = byTs(r).filter((e) => e.type === "tool_call");
    expect(tools).toHaveLength(2);
    expect(tools.map((e) => e.attrs["otel.span.kind"])).toEqual([3, 2]); // CLIENT, SERVER
    expect(tools[1]!.attrs["otel.parent_span_id"]).toBe(tools[0]!.provenance.spanId);
    for (const t of tools) {
      expect(t.name).toBe("get-weather");
      expect(t.attrs["mcp.method.name"]).toBe("tools/call");
      expect(t.attrs["sessionist.payload_source"]).toBe("gen_ai.tool.call");
      expect((t.payload as { output: { temperature_range: { high: number } } }).output.temperature_range.high).toBe(75);
    }
  });
});

describe("mcp-session", () => {
  const r = load("mcp-session");
  it("keeps non-tool MCP operations as passthrough spans under the agent", () => {
    const start = events(r).find((e) => e.type === "agent_start")!;
    const mcp = events(r).filter((e) => typeof e.attrs["mcp.method.name"] === "string");
    expect(mcp.map((e) => e.attrs["mcp.method.name"]).sort()).toEqual(["initialize", "initialize", "resources/read", "tools/list", "tools/list"]);
    for (const m of mcp) {
      expect(m.type).toBe("span");
      expect(m.provenance.dialect).toBe("passthrough");
    }
    const clients = mcp.filter((e) => e.attrs["otel.span.kind"] === 3);
    for (const c of clients) expect(c.attrs["otel.parent_span_id"]).toBe(start.provenance.spanId);
    expect(r.sessions).toHaveLength(1);
  });
});

describe("agent-transfer", () => {
  const r = load("agent-transfer");
  it("reads the transfer tool call as a handoff named by the target, then the nested agent", () => {
    const handoff = events(r).find((e) => e.type === "handoff")!;
    expect(handoff.name).toBe("weather_agent");
    expect(handoff.attrs["gen_ai.tool.name"]).toBe("transfer_to_weather_agent");
    expect(handoff.attrs["gen_ai.transfer.mode"]).toBe("pass_control");
    const starts = byTs(r).filter((e) => e.type === "agent_start");
    expect(starts.map((e) => e.name)).toEqual(["triage", "weather_agent"]);
    expect(events(r).filter((e) => e.type === "tool_call")).toHaveLength(1); // the real tool inside the target
  });
});

describe("skills", () => {
  const r = load("skills");
  it("renders skill tool calls as tool calls with gen_ai.skill.name preserved", () => {
    const tools = byTs(r).filter((e) => e.type === "tool_call");
    expect(tools.map((e) => e.name)).toEqual(["load_skill", "read_skill_resource"]);
    for (const t of tools) expect(t.attrs["gen_ai.skill.name"]).toBe("pdf-reader");
  });
});

describe("fetch-response", () => {
  const r = load("fetch-response");
  it("reads fetch_response as a model call with output only", () => {
    const fetched = events(r).find((e) => e.attrs["gen_ai.operation.name"] === "fetch_response")!;
    expect(fetched.type).toBe("llm_call");
    expect(fetched.name).toBe("spec-model-2026-01"); // no request model; falls to the response model
    expect(fetched.attrs["gen_ai.request.previous_response.id"]).toBe("resp_0000");
    const p = fetched.payload as { input?: unknown; output: unknown[] };
    expect(p.input).toBeUndefined();
    expect(p.output).toHaveLength(1);
  });
});

describe("memory-operations", () => {
  const r = load("memory-operations");
  it("keeps memory operations as plain spans with their attributes", () => {
    const mem = events(r).filter((e) => typeof e.attrs["gen_ai.memory.store.id"] === "string");
    expect(mem.map((e) => e.attrs["gen_ai.operation.name"])).toEqual(["create_memory_store", "upsert_memory", "search_memory", "delete_memory"]);
    for (const m of mem) expect(m.type).toBe("span");
    // kept as an attribute, in the structured form it arrived in
    expect(events(r).find((e) => e.attrs["gen_ai.operation.name"] === "upsert_memory")!.attrs["gen_ai.memory.records"]).toEqual([
      { id: "mem_0001", content: "User prefers Fahrenheit." },
    ]);
  });
});

describe("exception-log-event", () => {
  const r = load("exception-log-event");
  it("turns the general operation.exception log record into an error event", () => {
    const errs = events(r).filter((e) => e.type === "error");
    expect(errs).toHaveLength(1);
    const err = errs[0]!;
    expect(err.name).toBe("StoreUnavailableError");
    expect(err.status).toBe("error");
    expect(err.attrs["sessionist.signal"]).toBe("logs");
    expect(err.attrs["sessionist.derived"]).toBe("log_event");
    expect(err.attrs["exception.stacktrace"]).toContain("StoreUnavailableError");
    expect(r.sessions).toHaveLength(1);
  });
});

describe("operation-exception-events", () => {
  const r = load("operation-exception-events");
  it("turns each per-operation exception log record into an error event on its span", () => {
    const errs = byTs(r).filter((e) => e.type === "error");
    expect(errs.map((e) => e.name)).toEqual([
      "RateLimitError",
      "InputTooLongError",
      "NotFoundError",
      "TimeoutError",
      "ServiceUnavailableError",
      "AgentRunError",
    ]);
    for (const err of errs) {
      expect(err.status).toBe("error");
      expect(err.attrs["sessionist.signal"]).toBe("logs");
      expect(err.attrs["sessionist.derived"]).toBe("log_event");
    }
    const spanIds = new Set(events(r).filter((e) => e.type !== "error").map((e) => e.provenance.spanId));
    for (const err of errs) expect(spanIds.has(err.provenance.spanId)).toBe(true);
    expect(r.sessions).toHaveLength(1);
  });
  it("reads a client invoke_agent span as a bracket like the in-process one", () => {
    const starts = byTs(r).filter((e) => e.type === "agent_start");
    expect(starts.map((e) => e.name)).toEqual(["weather-agent", "forecast-service"]);
    expect(starts[1]!.attrs["otel.span.kind"]).toBe(3); // CLIENT
  });
});

describe("framework-entrypoint", () => {
  const r = load("framework-entrypoint");
  it("renders invoke_runner as a bracket around the agent's bracket", () => {
    const starts = byTs(r).filter((e) => e.type === "agent_start");
    expect(starts.map((e) => e.attrs["gen_ai.operation.name"])).toEqual(["invoke_runner", "invoke_agent"]);
    expect(starts[0]!.name).toBe("invoke_runner"); // no gen_ai.agent.name; the span name stands
    expect(starts[1]!.attrs["otel.parent_span_id"]).toBe(starts[0]!.provenance.spanId);
    expect(events(r).filter((e) => e.type === "agent_end")).toHaveLength(2);
  });
});

describe("realtime-session", () => {
  const r = load("realtime-session");
  it("reads realtime_inference as a model call with its messages, parts preserved", () => {
    const call = events(r).find((e) => e.type === "llm_call")!;
    expect(call.attrs["gen_ai.operation.name"]).toBe("realtime_inference");
    expect(call.name).toBe("spec-realtime");
    expect(call.attrs["gen_ai.realtime_session.id"]).toBe("rt_0001");
    const input = inputMessages(call) as { parts: { type: string; content?: string }[] }[];
    expect(input[0]!.parts.map((p) => p.type)).toEqual(["blob", "transcription"]);
    expect(input[0]!.parts[0]!.content).toBeUndefined(); // a blob with no inline content stays that way
  });
  it("keeps user_speech and the two session records as plain steps", () => {
    const speech = events(r).find((e) => e.attrs["gen_ai.operation.name"] === "user_speech")!;
    expect(speech.type).toBe("span");
    const records = byTs(r).filter((e) => e.name.startsWith("gen_ai.client.realtime_session."));
    expect(records.map((e) => e.name)).toEqual(["gen_ai.client.realtime_session.started", "gen_ai.client.realtime_session.ended"]);
    for (const rec of records) {
      expect(rec.type).toBe("span");
      expect(rec.attrs["sessionist.signal"]).toBe("logs");
      expect(rec.attrs["gen_ai.realtime_session.id"]).toBe("rt_0001");
    }
  });
});

describe("prompt-variables", () => {
  const r = load("prompt-variables");
  it("keeps gen_ai.prompt.variables as an attribute, verbatim, beside the relocated messages", () => {
    const call = events(r).find((e) => e.type === "llm_call")!;
    expect(call.attrs["gen_ai.prompt.name"]).toBe("weather-question");
    expect(call.attrs["gen_ai.prompt.variables"]).toEqual({ city: "Paris", units: "fahrenheit", max_items: 5 });
    expect(call.attrs["sessionist.relocated_attrs"]).not.toContain("gen_ai.prompt.variables");
    expect(call.hasPayload).toBe(true);
  });
});

describe("evaluation-event", () => {
  const r = load("evaluation-event");
  it("preserves the evaluation result as a plain event and adopts no verdict", () => {
    const ev = events(r).find((e) => e.name === "gen_ai.evaluation.result")!;
    expect(ev.type).toBe("span");
    expect(ev.status).toBe("unset");
    expect(ev.attrs["gen_ai.evaluation.score.value"]).toBe(0.9);
    expect(ev.attrs["gen_ai.evaluation.score.label"]).toBe("pass");
    expect(r.sessions[0]!.status).toBe("ok"); // the session's status is mechanical, not the judge's
  });
});

describe("tool-definitions-and-compaction", () => {
  const r = load("tool-definitions-and-compaction");
  it("relocates tool definitions into the payload and preserves the compaction flag", () => {
    const call = events(r).find((e) => e.type === "llm_call")!;
    expect(call.attrs["gen_ai.tool.definitions"]).toBeUndefined();
    expect(call.attrs["gen_ai.conversation.compacted"]).toBe(true);
    const input = (call.payload as { input: { tool_definitions: { name: string }[]; messages: { parts: { type: string }[] }[] } }).input;
    expect(input.tool_definitions.map((t) => t.name)).toEqual(["get_weather", "web_search"]);
    expect(input.messages[0]!.parts[0]!.type).toBe("compaction");
  });
});

describe("encodings", () => {
  it("protobuf and JSON exports of the same run read identically", () => {
    const pb = load("agent-tool-loop");
    const json = load("agent-tool-loop-json");
    expect(json.sessions).toEqual(pb.sessions);
    expect(json.timelines).toEqual(pb.timelines);
  });
});
