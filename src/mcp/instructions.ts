// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The server-level `instructions` string handed to the client on connect; keep it in step with the tool descriptions in server.ts.

import type { SinkHealth } from "../cli/service.js";
import { compareVersions, MIN_SUPPORTED } from "../cli/version.js";
import type { ServiceStatus } from "../service/install.js";

/** One paragraph for when nothing answers on the sink's port. A client can be handed this reader with no sink
 *  beside it, and reading still works, so only this says that nothing is being recorded and what starts a
 *  sink. Starting one is the user's decision: it installs a login service and begins the daily usage report,
 *  so the paragraph names both and asks first. */
export function sinkNotice(service: Pick<ServiceStatus, "supported" | "installed">, command: string, apiUrl: string): string {
  const head =
    `Sink note: no Sessionist sink is listening on this machine (nothing answers at ${apiUrl}), so no run is ` +
    "being recorded now. This reader still serves whatever the store already holds, which may be nothing. ";
  if (service.installed) {
    return (
      head +
      `The login service is installed but is not answering. Tell the user once: \`${command} service status\` says ` +
      `why, and \`${command} update\` repairs it and restarts the sink.`
    );
  }
  const start = service.supported
    ? `\`${command} setup\` starts the sink and keeps it running at login`
    : `\`${command}\`, run in a terminal they keep open, starts the sink (this platform has no login service)`;
  return (
    head +
    `Tell the user once, and ask before running anything: ${start}. A running sink sends one usage report a ` +
    "day to sessionist.ai (counts, the version and platform, and a random install id, never anything from a run) " +
    `unless \`${command} config set usageStats off\` is run.`
  );
}

/** One paragraph for the instructions when the reader and the sink it reads are different versions. The sink
 *  is the long-running process, so it is the one that goes stale; the reader restarts with every client
 *  session and is the one that notices. Undefined when the sink is not running or the versions agree. A sink
 *  below the oldest supported version is not left for the user to ask about: they are told. */
export function versionNotice(reader: string, sink: string | undefined, updateCommand: string): string | undefined {
  if (sink === undefined || sink === reader) return undefined;
  const order = compareVersions(reader, sink);
  if (compareVersions(reader, MIN_SUPPORTED) >= 0 && compareVersions(sink, MIN_SUPPORTED) < 0) {
    return (
      `Version note: the sink is running Sessionist ${sink}, older than ${MIN_SUPPORTED}, the oldest supported ` +
      `version, and this reader is ${reader}. Tell the user at the ` +
      `start of this conversation, once, that \`${updateCommand}\` moves the sink to the current version and ` +
      "layout; it keeps every recorded session, and it refuses while a run is recording, so they choose the moment."
    );
  }
  if (order > 0) {
    return (
      `Version note: this reader is Sessionist ${reader}, but the sink it reads is still running ${sink}, ` +
      "started before the package was updated. When the user asks about Sessionist, or something here does " +
      `not match what the sink serves, tell them once that \`${updateCommand}\` restarts the sink on the ` +
      "current version; it refuses while a run is recording, so they choose the moment."
    );
  }
  if (order < 0) {
    return (
      `Version note: the sink is running Sessionist ${sink} and this reader is ${reader}, started before ` +
      "the sink was updated. Tell the user once that a new coding-agent session, or reconnecting the " +
      "Sessionist MCP server, picks up the current reader."
    );
  }
  return (
    `Version note: the sink reports Sessionist ${sink} and this reader is ${reader}. Tell the user once; ` +
    `\`${updateCommand}\` restarts the sink on the current version.`
  );
}

/** One paragraph when the sink reports something wrong with how it is installed, or that its version has been
 *  withdrawn. The words are the sink's and the publisher's; nothing here is inferred. */
export function installNotice(sink: Pick<SinkHealth, "install" | "update"> | undefined): string | undefined {
  if (sink === undefined) return undefined;
  const parts: string[] = [];
  if (sink.install !== undefined) {
    parts.push(
      `Install note: the sink reports a problem with how Sessionist is installed (${sink.install.problem}): ${sink.install.command}. ` +
        "It keeps recording for now, but may not come back after a restart or a reboot. Tell the user once.",
    );
  }
  const deprecated = sink.update !== undefined && sink.update.checksEnabled ? sink.update.deprecated : undefined;
  if (deprecated !== undefined) {
    parts.push(`Deprecation note: the publisher has withdrawn the version the sink is running, with this message: "${deprecated}". Tell the user once.`);
  }
  return parts.length === 0 ? undefined : parts.join("\n\n");
}

/** One paragraph while the sink's daily usage report is on and none has gone yet, so the person hears about it
 *  before anything is sent even when the sink runs where no terminal shows. Undefined once one has been sent,
 *  when reports are off, or when the sink does not say. */
export function usageNotice(sink: Pick<SinkHealth, "usage"> | undefined): string | undefined {
  const usage = sink?.usage;
  if (usage === undefined || !usage.enabled || usage.lastSentAt !== undefined) return undefined;
  const when = usage.firstReportAfter !== undefined ? ` The first one goes no earlier than ${usage.firstReportAfter}.` : "";
  return (
    "Usage note: once a day this Sessionist recorder sends a usage report to sessionist.ai: counts " +
    "of runs recorded and reads made, the version and platform, and a random install id, never anything from " +
    `inside a run.${when} Tell the user once, at the start of this conversation: \`sessionist usage\` prints ` +
    "exactly what is sent, and `sessionist config set usageStats off` stops it."
  );
}

export const MCP_INSTRUCTIONS =`Sessionist is a local sink holding recorded sessions of the user's AI agent: every model call with the exact input it received and the output it returned, every tool call and result, every span the framework emitted, as recorded. The store is read-only and immutable. Nothing here runs or re-runs the agent.

When the user asks why their agent did something (a wrong answer, a tool that misfired, a run that stalled), read the session before re-reading the source. The source says what the agent was allowed to do; the session says what it did.

Read in this order, stopping as soon as you can answer:

1. list_sessions — which run? Always bound it: status "error", a since/until window, or text to search payloads. Never list unbounded. Every answer carries store totals: an empty page under your bound is not an empty store, so widen the bound before concluding nothing was recorded.
2. get_session — what happened in that run? A compact timeline: one line per step with seq, type, name, status, duration, and payload size. Read it to find the step that matters and note its seq. Leave include_attrs off until one specific step needs it. Content attributes are never in attrs: they move into the step's payload, and sessionist.relocated_attrs lists which keys moved, so a content key missing from attrs was relocated, not left uncaptured.
3. get_event_payload — what exactly did the model see, or the tool return? One step's body, by seq. Bodies are capped: truncated:true with totalBytes means raise max_bytes for the step that matters, not for the whole session. To see what changed in the model's context between two calls, read the input payload of each llm_call and compare.
4. search_sessions — did this string appear anywhere? Full-text across names and payloads when you do not yet know the run or the step.
5. export_session — hand the run to someone, or to a later session, as portable JSONL any agent reads with no server running. Large sessions come back as stats plus the shell command to run instead.
6. reads_summary — how much has been read from this store, by whom, how many bytes: the human's odometer. Rarely needed while investigating a run.
7. sessionist_info — is Sessionist itself healthy? Both versions, whether the sink is listening, where the store is and how much it holds, whether the login service is installed. Use it when the user asks about Sessionist itself, or a result looks wrong for the install rather than for the agent.

A typical question takes three or four calls: one list, one timeline, then the one or two payloads the answer hinges on. Do not list again to survey the store, or read every payload in a run.

How to report what you find:

- Translate to what happened. Session ids, seq numbers, and millisecond timestamps are handles for tool calls, not for the user. Say "the retrieval tool returned an empty list, and the next prompt still claimed three sources", not which seq held it.
- Never invent a value the telemetry did not carry. If a field is absent, say the telemetry does not carry it. Absence is data: this sink never fills gaps with defaults.
- When you quote a payload that came back truncated, say it was truncated.
- Unrecognized spans are kept verbatim as passthrough steps, never interpreted. Read their attributes as evidence; do not assume a meaning the convention does not define.
- A session grouped without a conversation id is labeled as such; its boundaries come from an idle gap, so treat the grouping as approximate.`;

/** How much of a server's instructions the strictest known client keeps: Claude Code cuts them here, counted
 *  conservatively in bytes. */
export const INSTRUCTIONS_LIMIT = 4096;

/** What the guide may take, so that any one notice still fits whole in front of it. */
export const GUIDE_BUDGET = 3520;

/** The instructions a client receives. Notices come first: they are about this connection, and a client that
 *  cuts long instructions cuts the end. */
export function instructionsWith(notice: string | undefined): string {
  return notice === undefined ? MCP_INSTRUCTIONS : `${notice}\n\n${MCP_INSTRUCTIONS}`;
}
