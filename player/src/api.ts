// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// Query API client.

export interface SessionSummary {
  id: string;
  startedAt: string;
  endedAt?: string;
  service?: string;
  eventCount: number;
  status: "running" | "ok" | "error";
  label?: string;
  meta: Record<string, unknown>;
}

export interface TimelineEvent {
  sessionId: string;
  seq: number;
  ts: string;
  durationMs?: number;
  type: string;
  name: string;
  status: "ok" | "error" | "unset";
  attrs: Record<string, unknown>;
  provenance: { traceId: string; spanId: string; dialect: string; captureMode: "otlp" | "proxy" };
  hasPayload: boolean;
  payloadBytes?: number;
  payloadRef?: string;
}

export interface EventPayload {
  input?: unknown;
  output?: unknown;
  /** The encrypted value of a step that arrived sealed and was not opened on this machine. */
  sealed?: string;
}

/** The odometer: how much coding agents have read over MCP. */
export interface ReadsSummary {
  calls: number;
  bytes: number;
  sessions: number;
  firstTs?: string;
  lastTs?: string;
  byClient: { client: string; calls: number; bytes: number; lastTs: string }[];
  byTool: { tool: string; calls: number; bytes: number }[];
}

export interface SessionReads {
  calls: number;
  bytes: number;
  lastTs?: string;
}

export function getReadsSummary(): Promise<ReadsSummary> {
  return getJson("/api/reads");
}

export function getSessionReads(id: string): Promise<SessionReads> {
  return getJson(`/api/sessions/${encodeURIComponent(id)}/reads`);
}

/** What the sink's daily version check found, and whether it can restart onto a newer release itself.
 *  `deprecated` is the publisher's notice for the running version, when it has withdrawn it. */
export type UpdateBlock =
  | { checksEnabled: false; reason: "config" | "offline" }
  | {
      checksEnabled: true;
      checkedAt?: string;
      latest?: string;
      available?: boolean;
      deprecated?: string;
      canSelfUpdate: true;
      onDisk?: string;
    }
  | {
      checksEnabled: true;
      checkedAt?: string;
      latest?: string;
      available?: boolean;
      deprecated?: string;
      canSelfUpdate: false;
      reason: string;
      command: string;
    };

export interface SinkHealth {
  ok: boolean;
  version: string;
  uptimeMs: number;
  update?: UpdateBlock;
  /** Whether the sink's daily usage report is on, and when one last went or why it is off; absent on an older sink. */
  usage?: { enabled: true; lastSentAt?: string; firstReportAfter?: string } | { enabled: false; reason: "config" | "offline" | "dnt" };
  /** Present only while something about the install needs the user: what, and the sentence that says what to run. */
  install?: { problem: string; command: string };
}

/** The sink serving this page. */
export function getHealth(): Promise<SinkHealth> {
  return getJson("/api/health");
}

export type UpdateOutcome =
  | { restarting: true; from: string }
  | { refused: true; running: number; message: string }
  | { refused: true; reason: string; command: string };

/** Ask the sink to restart onto the newest release; the header marks this as the viewer's own request. */
export async function requestUpdate(now: boolean): Promise<UpdateOutcome> {
  const res = await fetch("/api/update", {
    method: "POST",
    headers: { "content-type": "application/json", "x-sessionist-action": "update" },
    body: JSON.stringify({ now }),
  });
  if (res.status !== 202 && res.status !== 409) throw new Error(`/api/update: ${res.status}`);
  return (await res.json()) as UpdateOutcome;
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return (await res.json()) as T;
}

export function listSessions(filter: { status?: string } = {}): Promise<{ sessions: SessionSummary[] }> {
  const params = new URLSearchParams({ limit: "100" });
  if (filter.status !== undefined) params.set("status", filter.status);
  return getJson(`/api/sessions?${params}`);
}

export function getSession(id: string): Promise<SessionSummary> {
  return getJson(`/api/sessions/${encodeURIComponent(id)}`);
}

/** Fetches the full chronological timeline, paging until done (payloads are
 *  never inlined here, so even long sessions stay light). */
export async function getTimeline(id: string): Promise<TimelineEvent[]> {
  const events: TimelineEvent[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const params = new URLSearchParams({ order: "ts", limit: "1000" });
    if (cursor !== undefined) params.set("cursor", cursor);
    const body = await getJson<{ events: TimelineEvent[]; nextCursor?: string }>(
      `/api/sessions/${encodeURIComponent(id)}/events?${params}`,
    );
    events.push(...body.events);
    if (body.nextCursor === undefined) break;
    cursor = body.nextCursor;
  }
  return events;
}

export function getPayload(sessionId: string, seq: number): Promise<EventPayload> {
  return getJson(`/api/sessions/${encodeURIComponent(sessionId)}/events/${seq}/payload`);
}

export function search(q: string): Promise<{ sessions: (SessionSummary & { matchSeqs: number[] })[] }> {
  return getJson(`/api/search?q=${encodeURIComponent(q)}`);
}

/** Live activity nudges. Returns an unsubscribe function. Falls back to
 *  polling if EventSource errors (e.g. proxy without SSE support). */
export function subscribeActivity(onActivity: (sessionIds: string[]) => void): () => void {
  let source: EventSource | null = null;
  let pollTimer: number | null = null;
  try {
    source = new EventSource("/api/stream");
    source.addEventListener("activity", (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data as string) as { sessionIds: string[] };
        onActivity(data.sessionIds);
      } catch {
        onActivity([]);
      }
    });
    source.onerror = () => {
      if (pollTimer === null) {
        pollTimer = window.setInterval(() => onActivity([]), 4000);
      }
    };
    source.onopen = () => {
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };
  } catch {
    pollTimer = window.setInterval(() => onActivity([]), 4000);
  }
  return () => {
    source?.close();
    if (pollTimer !== null) clearInterval(pollTimer);
  };
}
