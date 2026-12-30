// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// MCP server: the Query API over stdio, read-only by construction (every tool calls api/query.ts).

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Db } from "../store/db.js";
import {
  getEventPayload,
  getFullEvents,
  getSession,
  listEvents,
  listSessions,
  readsSummary,
  recentReaders,
  searchSessions,
  storeInfo,
  storeSummary,
} from "../api/query.js";
import { recordRead } from "../store/reads.js";
import { sessionFile } from "../exporters/session-file.js";
import type { SessionEvent } from "../model/session-event.js";
import { DEFAULTS } from "../config.js";
import { serviceStatus, type ServiceStatus } from "../service/install.js";
import { sinkHealth, type SinkHealth } from "../cli/service.js";
import { installNotice, instructionsWith, sinkNotice, usageNotice, versionNotice } from "./instructions.js";
import { SEAL_LABEL, SEAL_REASON } from "../sealed/open.js";

const PAYLOAD_CAP_BYTES = 50_000;

/** How far back sessionist_info looks for other readers of the store. */
const READERS_WINDOW_MS = 24 * 60 * 60 * 1000;

function json(value: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

/** Signal 0 delivers nothing and fails only when the process is gone; EPERM means alive but not ours. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** What sessionist_info asks the machine, injectable so a test need not have a sink or a supervisor. */
export interface InfoSources {
  otlpPort: number;
  apiPort: number;
  /** What answers on the Query API port right now; undefined when nothing does. */
  sink: () => Promise<SinkHealth | undefined>;
  service: () => ServiceStatus;
  /** How this install is invoked again, for the sink note. */
  command: string;
  /** How this install is told to update, for the version note. */
  updateCommand: string;
}

export interface McpServerOptions {
  /** A provider lets a long-lived server follow a store replaced underneath it. */
  source: Db | (() => Db);
  dataDir: string;
  version: string;
  /** Put at the head of the instructions: anything the client should know about this particular connection. */
  notice?: string;
  info?: InfoSources;
}

export function createMcpServer(options: McpServerOptions): McpServer {
  const { source, dataDir, version, notice } = options;
  const info: InfoSources = options.info ?? {
    otlpPort: DEFAULTS.otlpPort,
    apiPort: DEFAULTS.apiPort,
    sink: () => sinkHealth(DEFAULTS.apiPort),
    service: () => serviceStatus(),
    command: "sessionist",
    updateCommand: "sessionist update",
  };
  const db = (): Db => (typeof source === "function" ? source() : source);
  const otlpUrl = `http://127.0.0.1:${String(info.otlpPort)}`;
  const apiUrl = `http://127.0.0.1:${String(info.apiPort)}`;

  // An empty store with no sink beside it is the one empty answer that needs explaining: the client may
  // have been handed this reader alone. A store that holds anything is answered as it is, without the check.
  async function listed<T extends { store: { sessions: number } }>(value: T): Promise<T & { sinkNote?: string }> {
    if (value.store.sessions > 0 || (await info.sink()) !== undefined) return value;
    return { ...value, sinkNote: sinkNotice(info.service(), info.command, apiUrl) };
  }
  // Each tool description names its neighbours so the reading order survives a client that ignores instructions.
  const server = new McpServer({ name: "sessionist", version }, { instructions: instructionsWith(notice) });

  // Every tool response is counted in the reads table: which tool, which session and step,
  // how many bytes went back, and which client asked. Size only, never content, and a
  // failure to count must never cost a read.
  function done(tool: string, args: Record<string, unknown>, value: unknown) {
    const result = json(value);
    try {
      const text = result.content.map((c) => c.text).join("");
      const client = server.server.getClientVersion();
      recordRead(db(), {
        ts: new Date().toISOString(),
        client: client === undefined ? undefined : `${client.name} ${client.version}`.trim(),
        tool,
        sessionId: typeof args["sessionId"] === "string" ? args["sessionId"] : undefined,
        seq: typeof args["seq"] === "number" ? args["seq"] : undefined,
        bytes: Buffer.byteLength(text, "utf8"),
        truncated: text.includes('"truncated":true'),
        pid: process.pid,
      });
    } catch {
      // the odometer is a courtesy; the read is the job
    }
    return result;
  }

  server.registerTool(
    "list_sessions",
    {
      title: "List sessions",
      description:
        "START HERE to find which run to look at. Recent agent sessions, newest first. Filter by service, status (running|ok|error), ISO time range, or free text (full-text search over payloads); always pass at least one bound rather than listing everything. The response also carries `store`: how many sessions the whole store holds and when the newest started, so an empty page under your filter is not an empty store — widen the bound before concluding nothing was recorded. sinkNote appears only when the store is empty and no sink is listening, and says what to tell the user. Next: get_session on the id you pick. Use search_sessions instead when you know a string from the run but not the run.",
      inputSchema: {
        service: z.string().optional(),
        status: z.enum(["running", "ok", "error"]).optional(),
        since: z.string().optional().describe("ISO 8601 lower bound on startedAt"),
        until: z.string().optional().describe("ISO 8601 upper bound on startedAt"),
        text: z.string().optional().describe("full-text search over event names and payloads"),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async (args) => {
      if (args.text !== undefined && args.text !== "") {
        const found = searchSessions(db(), args.text, args.limit ?? 50);
        return done("list_sessions", args, await listed({ ...found, store: storeSummary(db()) }));
      }
      const filter: Parameters<typeof listSessions>[1] = {};
      if (args.service !== undefined) filter.service = args.service;
      if (args.status !== undefined) filter.status = args.status;
      if (args.since !== undefined) filter.since = args.since;
      if (args.until !== undefined) filter.until = args.until;
      if (args.limit !== undefined) filter.limit = args.limit;
      const page = listSessions(db(), filter);
      return done("list_sessions", args, await listed({ ...page, store: storeSummary(db()) }));
    },
  );

  server.registerTool(
    "get_session",
    {
      title: "Get session timeline",
      description:
        "Use after list_sessions or search_sessions identified a run. One session's summary plus its compact event timeline (paginated): seq, ts, type, name, status, durationMs, payload size/ref, one line per step. Read it to locate the step that matters and note its seq, then call get_event_payload with that seq for the body — this tool never returns payload bodies. Leave include_attrs off until one specific step needs its full attributes. Content attributes (gen_ai.input.messages, gen_ai.output.messages, tool arguments and results) are never in attrs: they are moved into the step's payload, and the attr `sessionist.relocated_attrs` lists exactly which keys moved (`sessionist.payload_source` is the coarser category, and the only marker on sessions recorded by older versions). Missing from attrs means relocated, not uncaptured; hasPayload and payloadBytes say what the step carries. The attr `sessionist.also_accepted`, when present, names how the content arrived (for example `json-string-content`: sent as a JSON string, not as the structured value the convention requires); the payload of such a step is complete and reads like any other. A step whose content was sealed in the agent's process carries `seal`: `opened` means this machine held the key and the step reads as the agent set it; `sealed` means the content is still encrypted and is not readable here (`sealReason` says why: `no_key`, `did_not_open`, `unknown_version` or `malformed`), so its attributes are structure only, its payload is the encrypted value and holds nothing to read, and an absent prompt or result was sealed, not left uncaptured; `removed` means the sealer could not seal the content (it had no key, or sealing failed; the attr `sessionist.sealed.removed` says which) and removed it before sending, and it cannot be recovered.",
      inputSchema: {
        sessionId: z.string(),
        order: z.enum(["ts", "seq"]).optional().describe("ts = chronological (default), seq = arrival"),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(500).optional(),
        include_attrs: z.boolean().optional(),
      },
    },
    async (args) => {
      const session = getSession(db(),args.sessionId);
      if (session === undefined) return done("get_session", args, { error: `no session ${args.sessionId}` });
      const opts: Parameters<typeof listEvents>[2] = { limit: args.limit ?? 100 };
      if (args.order !== undefined) opts.order = args.order;
      if (args.cursor !== undefined) opts.cursor = args.cursor;
      const page = listEvents(db(),args.sessionId, opts);
      const events = page.events.map((e) => {
        const compact: Record<string, unknown> = {
          seq: e.seq,
          ts: e.ts,
          type: e.type,
          name: e.name,
          status: e.status,
        };
        if (e.durationMs !== undefined) compact["durationMs"] = e.durationMs;
        compact["hasPayload"] = e.hasPayload;
        if (e.payloadBytes !== undefined) compact["payloadBytes"] = e.payloadBytes;
        if (e.payloadRef !== undefined) compact["payloadRef"] = e.payloadRef;
        // Shown without include_attrs: a step that arrived sealed reads differently, and the reader must know.
        const seal = e.attrs[SEAL_LABEL];
        if (typeof seal === "string") {
          compact["seal"] = seal;
          const reason = e.attrs[SEAL_REASON];
          if (typeof reason === "string") compact["sealReason"] = reason;
        }
        if (args.include_attrs === true) {
          compact["attrs"] = e.attrs;
          compact["provenance"] = e.provenance;
        } else {
          compact["captureMode"] = e.provenance.captureMode;
        }
        return compact;
      });
      const result: Record<string, unknown> = { session, events };
      if (page.nextCursor !== undefined) result["nextCursor"] = page.nextCursor;
      return done("get_session", args, result);
    },
  );

  server.registerTool(
    "get_event_payload",
    {
      title: "Get event payload",
      description:
        "Use after get_session, search_sessions, or export_session identified a step whose exact body you need as evidence. The input/output for one step by seq: the assembled prompt the model received, the tool result it got back. Bodies over the byte cap return truncated:true with totalBytes — raise max_bytes for that one step rather than for the whole session, and say the payload was truncated when you quote it. To see what changed in the model's context between two calls, read the input of each llm_call and compare.",
      inputSchema: {
        sessionId: z.string(),
        seq: z.number().int().min(0),
        max_bytes: z.number().int().min(1000).max(5_000_000).optional(),
      },
    },
    async (args) => {
      const payload = getEventPayload(db(),dataDir, args.sessionId, args.seq);
      if (payload === undefined) {
        return done("get_event_payload", args, { error: "no payload for this event (absent in the telemetry, not hidden)" });
      }
      const cap = args.max_bytes ?? PAYLOAD_CAP_BYTES;
      const serialized = JSON.stringify(payload);
      if (Buffer.byteLength(serialized, "utf8") <= cap) return done("get_event_payload", args, { payload });
      return done("get_event_payload", args, {
        truncated: true,
        totalBytes: Buffer.byteLength(serialized, "utf8"),
        payloadPrefix: serialized.slice(0, cap),
        hint: `call get_event_payload again with max_bytes up to ${Math.min(5_000_000, Buffer.byteLength(serialized, "utf8"))} for the full body`,
      });
    },
  );

  server.registerTool(
    "search_sessions",
    {
      title: "Search sessions",
      description:
        "Use when you know a string from the run — an error message, a tool name, a phrase the model emitted — but not which run or step. Full-text search over event names and payload text (FTS5), returning matching sessions with the seqs of their matching events. Next: get_session for the timeline around a hit, or get_event_payload directly on a returned seq.",
      inputSchema: {
        q: z.string(),
        limit: z.number().int().min(1).max(200).optional(),
      },
    },
    async (args) => done("search_sessions", args, searchSessions(db(),args.q, args.limit ?? 50)),
  );

  server.registerTool(
    "export_session",
    {
      title: "Export session",
      description:
        "Use last, to hand a run to someone or to a later session — not to inspect one (get_session and get_event_payload are cheaper for that). Serializes a session, or a seq range, as a session file: .session.jsonl that any agent reads with no server running, lossless and byte-equal on round trip. Returns the content when small, else stats plus the shell command to run instead.",
      inputSchema: {
        sessionId: z.string(),
        from_seq: z.number().int().min(0).optional(),
        to_seq: z.number().int().min(0).optional(),
        max_bytes: z.number().int().min(1000).max(5_000_000).optional(),
      },
    },
    async (args) => {
      const session = getSession(db(),args.sessionId);
      if (session === undefined) return done("export_session", args, { error: `no session ${args.sessionId}` });
      const range =
        args.from_seq !== undefined && args.to_seq !== undefined
          ? { from: args.from_seq, to: args.to_seq }
          : undefined;
      const events = getFullEvents(db(),dataDir, args.sessionId, range) as SessionEvent[];
      const exporter = sessionFile;
      const content = exporter.export({ session, events });
      const cap = args.max_bytes ?? PAYLOAD_CAP_BYTES;
      if (Buffer.byteLength(content, "utf8") <= cap) {
        return done("export_session", args, { exporter: exporter.name, events: events.length, content });
      }
      return done("export_session", args, {
        exporter: exporter.name,
        events: events.length,
        totalBytes: Buffer.byteLength(content, "utf8"),
        truncated: true,
        hint: `content exceeds ${cap} bytes; run \`sessionist export ${args.sessionId}\` in a shell, or raise max_bytes / narrow from_seq..to_seq`,
      });
    },
  );

  server.registerTool(
    "reads_summary",
    {
      title: "Reads summary",
      description:
        "How much has been read from this store over MCP, by which client, with which tools, and how many bytes: the human's odometer in the viewer, exposed here so everything the viewer shows is also readable by an agent. Not itself counted. Rarely needed while investigating a run; for that, start with list_sessions.",
      inputSchema: {},
    },
    async () => json(readsSummary(db())),
  );

  server.registerTool(
    "sessionist_info",
    {
      title: "Sessionist info",
      description:
        "Use when the question is about Sessionist itself rather than a run: which version this reader is and under which PID, whether the sink is listening and on which version and PID, where the store lives and how many sessions and events it holds at which schema version, whether the login service is installed and loaded. Everything the terminal banner would show, for a client that cannot see the terminal. readers lists the MCP servers that read this store in the last 24 hours by client and PID, whether each PID is still alive, and which one is this reader, so an orphan can be told from a live connection. sink.update, when the sink reports it, says whether a newer release is published (from the sink's daily read-only check of the npm registry) and whether the sink can restart onto it or what to run instead. versionNote appears only when reader and sink differ, and says what to do. sinkNote appears only when no sink is listening, and says how one is started. service names the launcher, the one file the login service and the coding agent both run, and the install it starts; sink.install and installNote appear only when the sink reports that install is gone or still registered the old way, with the command that repairs it. sink.usage says whether the sink's daily usage report is on, when one last went, or why it is off; usageNote appears only until the first report has gone, and says what to tell the user. Not counted in reads. For a question about a run, start with list_sessions instead.",
      inputSchema: {},
    },
    async () => {
      const health = await info.sink();
      const client = server.server.getClientVersion();
      const reader: Record<string, unknown> = { version, pid: process.pid, node: process.version };
      if (client !== undefined) reader["client"] = `${client.name} ${client.version}`.trim();
      const sink: Record<string, unknown> =
        health === undefined
          ? { listening: false, otlpUrl, apiUrl }
          : { listening: true, version: health.version, uptimeMs: health.uptimeMs, otlpUrl, apiUrl };
      if (health?.pid !== undefined) sink["pid"] = health.pid;
      if (health?.update !== undefined) sink["update"] = health.update;
      if (health?.usage !== undefined) sink["usage"] = health.usage;
      if (health?.service !== undefined) sink["service"] = health.service;
      if (health?.install !== undefined) sink["install"] = health.install;
      const since = new Date(Date.now() - READERS_WINDOW_MS).toISOString();
      const readers = recentReaders(db(), since).map((r) => {
        const entry: Record<string, unknown> = { ...r };
        if (r.pid !== undefined) {
          entry["alive"] = isAlive(r.pid);
          entry["thisReader"] = r.pid === process.pid;
        }
        return entry;
      });
      const service = info.service();
      const result: Record<string, unknown> = {
        reader,
        sink,
        store: storeInfo(db(), dataDir),
        service,
        readers,
      };
      if (health === undefined) result["sinkNote"] = sinkNotice(service, info.command, apiUrl);
      const note = versionNotice(version, health?.version, info.updateCommand);
      if (note !== undefined) result["versionNote"] = note;
      const installNote = installNotice(health);
      if (installNote !== undefined) result["installNote"] = installNote;
      const usageNote = usageNotice(health);
      if (usageNote !== undefined) result["usageNote"] = usageNote;
      return json(result);
    },
  );

  return server;
}
