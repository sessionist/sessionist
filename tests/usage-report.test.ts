// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The usage report: a closed document that nothing from a run can enter, due once a day after a first-day
// wait, off by config, DO_NOT_TRACK or --offline, sent through a grant for the site's two names only.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sessionist-usage-"));
  process.env["SESSIONIST_DATA_DIR"] = dir;
  // The shell running the suite may carry it; these tests pass the environment they mean.
  delete process.env["DO_NOT_TRACK"];
});
afterAll(() => {
  delete process.env["SESSIONIST_DATA_DIR"];
  rmSync(dir, { recursive: true, force: true });
});

const { isAllowedHost, setOffline } = await import("../src/cli/egress.js");
const {
  ARCHES,
  buildReportBody,
  doNotTrack,
  INSTALLS,
  installKind,
  persistDoNotTrack,
  PLATFORMS,
  READ_TOOLS,
  REPORT_INTERVAL_MS,
  reportDue,
  scheduleUsageReports,
  sendReport,
  setUsageStats,
  USAGE_HOSTS,
  USAGE_URL,
  usageBlock,
  usageOff,
} = await import("../src/usage/report.js");
const { usageNotice } = await import("../src/mcp/instructions.js");
const { clearConfigValue, loadConfig, saveConfigValue } = await import("../src/config.js");
const { openDb } = await import("../src/store/db.js");
const { SessionStore } = await import("../src/store/store.js");
const { recordRead } = await import("../src/store/reads.js");
const { listSessions } = await import("../src/api/query.js");
const { Assembler } = await import("../src/assemble/assembler.js");
const { handleOtlpBody } = await import("../src/receiver/server.js");
const { normalizeLogRecord, normalizeSpan } = await import("../src/normalize/index.js");
const { loadFixtureBatches } = await import("./helpers/replay.js");

const SPEC_DIR = join(fileURLToPath(new URL("..", import.meta.url)), "fixtures", "spec");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const T0 = Date.parse("2026-12-03T12:00:00Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const NO_SERVICE = { supported: true, platform: "darwin", installed: false } as const;
const accepted = async () => ({ ok: true, status: 204 });

/** A store holding every spec scenario, plus reads under names this server never registered. */
function fixtureStore() {
  const dataDir = mkdtempSync(join(tmpdir(), "sessionist-usage-store-"));
  const db = openDb(dataDir);
  const store = new SessionStore(db, dataDir);
  // One assembler for every scenario, so session ids stay unique across them.
  const clock = { now: 1_756_100_000_000 };
  let n = 0;
  const assembler = new Assembler(store, { now: () => clock.now, newSessionId: () => `fixture-session-${String(++n).padStart(4, "0")}` });
  for (const scenario of readdirSync(SPEC_DIR)) {
    for (const batch of loadFixtureBatches(join(SPEC_DIR, scenario))) {
      handleOtlpBody(batch.path, batch.contentType, batch.contentEncoding, batch.body, {
        onSpans: (spans) => assembler.ingest(spans.flatMap((s) => normalizeSpan(s))),
        onLogs: (logs) => assembler.ingest(logs.flatMap((l) => normalizeLogRecord(l))),
      });
      clock.now += 1000;
    }
    clock.now += 11 * 60 * 1000;
    assembler.sweep();
  }
  const sessions = listSessions(db, { limit: 500 }).sessions;
  const newest = Math.max(...sessions.map((s) => Date.parse(s.startedAt)));
  const now = newest + 60_000;
  const read = (tool: string): void =>
    recordRead(db, { ts: iso(now - 1000), client: "secret-client 1.0", tool, sessionId: sessions[0]?.id, bytes: 10, truncated: false });
  read("get_session");
  read("get_session");
  read("list_sessions");
  read("my_private_tool");
  read("acme/internal: SELECT * FROM customers");
  return { db, dataDir, sessions, now };
}

afterEach(() => {
  setOffline(false);
  for (const key of ["usageStats", "installId", "usageNoticeAt", "usageAttemptedAt", "usageSentAt"] as const) clearConfigValue(key);
});

describe("what a report can carry", () => {
  it("is counts and fixed words only: nothing a run or a reader wrote can appear in it", () => {
    const { db, dataDir, sessions, now } = fixtureStore();
    try {
      const body = buildReportBody(db, { now, version: "0.2.0", nodeVersion: "22.16.0", platform: "darwin", arch: "arm64", status: NO_SERVICE });
      expect(Object.keys(body).sort()).toEqual(["arch", "install", "node", "platform", "reads", "schema", "sessions", "version"]);
      expect(body).toMatchObject({ schema: 1, version: "0.2.0", node: 22, platform: "darwin", arch: "arm64", install: "none" });
      expect(body.sessions).toBeGreaterThan(0);
      // Two names this server never registered fold into one count.
      expect(body.reads).toEqual({ get_session: 2, list_sessions: 1, other: 2 });
      for (const key of Object.keys(body.reads)) expect(READ_TOOLS).toContain(key);

      const text = JSON.stringify(body);
      for (const planted of ["secret", "private", "acme", "customers", "SELECT"]) expect(text).not.toContain(planted);
      for (const session of sessions) {
        expect(text).not.toContain(session.id);
        if (session.service !== undefined && session.service.length > 3) expect(text).not.toContain(session.service);
      }
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("turns anything it does not recognise into a fixed word, never passing it through", () => {
    const { db, dataDir, now } = fixtureStore();
    try {
      const body = buildReportBody(db, {
        now,
        version: "0.2.0-dev built in a checkout somewhere",
        nodeVersion: "not a version",
        platform: "plan9",
        arch: "riscv64",
        status: { supported: false, platform: "win32", installed: false },
      });
      expect(body).toMatchObject({ version: "unknown", node: 0, platform: "other", arch: "other", install: "unsupported" });
      expect(PLATFORMS).toContain(body.platform);
      expect(ARCHES).toContain(body.arch);
      expect(INSTALLS).toContain(body.install);
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("counts only the last day", () => {
    const { db, dataDir, now } = fixtureStore();
    try {
      const later = buildReportBody(db, { now: now + 2 * REPORT_INTERVAL_MS, status: NO_SERVICE });
      expect(later.sessions).toBe(0);
      expect(later.reads).toEqual({});
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("names how the login service runs without naming where", () => {
    expect(installKind({ supported: false, platform: "win32", installed: false })).toBe("unsupported");
    expect(installKind(NO_SERVICE)).toBe("none");
    expect(installKind({ supported: true, platform: "darwin", installed: true, target: { mode: "npx", npx: "/opt/homebrew/bin/npx" } })).toBe("npx");
    expect(
      installKind({ supported: true, platform: "darwin", installed: true, target: { mode: "fixed", node: "/usr/bin/node", entry: "/x/dist/cli.js" } }),
    ).toBe("fixed");
  });
});

describe("when reports are off", () => {
  it("by config, by --offline, by DO_NOT_TRACK, each named", () => {
    expect(usageOff({ usageStats: true }, {})).toBeUndefined();
    expect(usageOff({ usageStats: false }, {})).toBe("config");
    expect(usageOff({ usageStats: true }, { DO_NOT_TRACK: "1" })).toBe("dnt");
    setOffline(true);
    expect(usageOff({ usageStats: true }, {})).toBe("offline");
  });

  it("reads DO_NOT_TRACK as set unless it is empty, 0 or false", () => {
    expect(doNotTrack({})).toBe(false);
    expect(doNotTrack({ DO_NOT_TRACK: "" })).toBe(false);
    expect(doNotTrack({ DO_NOT_TRACK: "0" })).toBe(false);
    expect(doNotTrack({ DO_NOT_TRACK: "false" })).toBe(false);
    expect(doNotTrack({ DO_NOT_TRACK: "1" })).toBe(true);
    expect(doNotTrack({ DO_NOT_TRACK: "true" })).toBe(true);
  });

  it("a command run with DO_NOT_TRACK turns them off in config, once, and forgets the id", () => {
    saveConfigValue("installId", "11111111-2222-4333-8444-555555555555");
    expect(persistDoNotTrack({})).toBe(false);
    expect(loadConfig().usageStats).toBe(true);
    expect(persistDoNotTrack({ DO_NOT_TRACK: "1" })).toBe(true);
    expect(loadConfig().usageStats).toBe(false);
    expect(loadConfig().installId).toBeUndefined();
    expect(persistDoNotTrack({ DO_NOT_TRACK: "1" })).toBe(false);
  });

  it("turning them off forgets the install id, so on again is a new install", () => {
    saveConfigValue("installId", "11111111-2222-4333-8444-555555555555");
    setUsageStats(false);
    expect(loadConfig()).toMatchObject({ usageStats: false });
    expect(loadConfig().installId).toBeUndefined();
    setUsageStats(true);
    expect(loadConfig().usageStats).toBe(true);
    expect(loadConfig().installId).toBeUndefined();
  });
});

describe("when a report is due", () => {
  const on = { usageStats: true };
  it("never while off", () => {
    const old = iso(T0 - 3 * REPORT_INTERVAL_MS);
    expect(reportDue({ usageStats: false, usageNoticeAt: old }, T0, {})).toBe(false);
    expect(reportDue({ ...on, usageNoticeAt: old }, T0, { DO_NOT_TRACK: "1" })).toBe(false);
    setOffline(true);
    expect(reportDue({ ...on, usageNoticeAt: old }, T0, {})).toBe(false);
  });

  it("not before a sink that sends them has been here a day", () => {
    expect(reportDue(on, T0, {})).toBe(false);
    expect(reportDue({ ...on, usageNoticeAt: iso(T0 - 60_000) }, T0, {})).toBe(false);
    expect(reportDue({ ...on, usageNoticeAt: iso(T0 - REPORT_INTERVAL_MS + 1) }, T0, {})).toBe(false);
    expect(reportDue({ ...on, usageNoticeAt: iso(T0 - REPORT_INTERVAL_MS) }, T0, {})).toBe(true);
  });

  it("then once a day, and a failed attempt waits a day too", () => {
    const noticed = iso(T0 - 5 * REPORT_INTERVAL_MS);
    expect(reportDue({ ...on, usageNoticeAt: noticed, usageAttemptedAt: iso(T0 - 60_000) }, T0, {})).toBe(false);
    expect(reportDue({ ...on, usageNoticeAt: noticed, usageAttemptedAt: iso(T0 - REPORT_INTERVAL_MS) }, T0, {})).toBe(true);
  });

  it("the first look of a new sink notes the day and sends nothing", () => {
    const { db, dataDir } = fixtureStore();
    try {
      let called = false;
      scheduleUsageReports(db, async () => {
        called = true;
        return { ok: true, status: 204 };
      });
      expect(called).toBe(false);
      expect(loadConfig().usageNoticeAt).toBeDefined();
      expect(loadConfig().installId).toBeUndefined();
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("the send", () => {
  it("posts the report through a grant for the site's two names only, and keeps when it went", async () => {
    const { db, dataDir, now } = fixtureStore();
    try {
      let seen: { url: string; method: string; headers: Record<string, string>; body: string } | undefined;
      let grantedDuring: boolean[] = [];
      let otherDuring: boolean | undefined;
      const report = await sendReport(
        db,
        async (url, init) => {
          seen = { url, method: init.method, headers: init.headers, body: init.body };
          grantedDuring = USAGE_HOSTS.map((h) => isAllowedHost(h));
          otherDuring = isAllowedHost("example.com");
          return { ok: true, status: 204 };
        },
        { now, version: "0.2.0", status: NO_SERVICE },
        {},
      );
      expect(seen?.url).toBe(USAGE_URL);
      expect(new URL(USAGE_URL).host).toBe(USAGE_HOSTS[0]);
      expect(seen?.method).toBe("POST");
      expect(seen?.headers).toEqual({ "content-type": "application/json" });
      expect(grantedDuring).toEqual([true, true]);
      expect(otherDuring).toBe(false);
      for (const host of USAGE_HOSTS) expect(isAllowedHost(host)).toBe(false);

      // What went is exactly what was returned: the body, plus an id made here and kept.
      expect(JSON.parse(seen?.body ?? "{}")).toEqual(report);
      expect(report?.installId).toMatch(UUID);
      expect(loadConfig().installId).toBe(report?.installId);
      expect(Object.keys(report ?? {}).sort()).toEqual(
        ["arch", "install", "installId", "node", "platform", "reads", "schema", "sessions", "version"],
      );
      const saved = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as Record<string, unknown>;
      expect(saved["usageSentAt"]).toBe(iso(now));
      expect(saved["usageAttemptedAt"]).toBe(iso(now));

      // The same id the next day.
      const next = await sendReport(db, accepted, { now: now + REPORT_INTERVAL_MS, status: NO_SERVICE }, {});
      expect(next?.installId).toBe(report?.installId);
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("on failure records the attempt and no send, so the next is a day away", async () => {
    const { db, dataDir, now } = fixtureStore();
    try {
      saveConfigValue("usageNoticeAt", iso(now - 2 * REPORT_INTERVAL_MS));
      expect(await sendReport(db, async () => ({ ok: false, status: 502 }), { now, status: NO_SERVICE }, {})).toBeUndefined();
      const config = loadConfig();
      expect(config.usageSentAt).toBeUndefined();
      expect(config.usageAttemptedAt).toBe(iso(now));
      expect(reportDue(config, now + 60_000, {})).toBe(false);
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("does nothing while off: no request, no id, no record of an attempt", async () => {
    const { db, dataDir, now } = fixtureStore();
    try {
      let called = false;
      const fetcher = async () => {
        called = true;
        return { ok: true, status: 204 };
      };
      setOffline(true);
      expect(await sendReport(db, fetcher, { now, status: NO_SERVICE }, {})).toBeUndefined();
      setOffline(false);
      expect(await sendReport(db, fetcher, { now, status: NO_SERVICE }, { DO_NOT_TRACK: "1" })).toBeUndefined();
      setUsageStats(false);
      expect(await sendReport(db, fetcher, { now, status: NO_SERVICE }, {})).toBeUndefined();
      expect(called).toBe(false);
      expect(loadConfig().installId).toBeUndefined();
      expect(loadConfig().usageAttemptedAt).toBeUndefined();
    } finally {
      db.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("the health block", () => {
  it("says reports are off and why, and nothing else", () => {
    expect(usageBlock({ usageStats: false }, {})).toEqual({ enabled: false, reason: "config" });
    expect(usageBlock({ usageStats: true }, { DO_NOT_TRACK: "1" })).toEqual({ enabled: false, reason: "dnt" });
    setOffline(true);
    expect(usageBlock({ usageStats: true }, {})).toEqual({ enabled: false, reason: "offline" });
  });

  it("names the earliest first report until one has gone, then when the last went", () => {
    expect(usageBlock({ usageStats: true }, {})).toEqual({ enabled: true });
    expect(usageBlock({ usageStats: true, usageNoticeAt: iso(T0) }, {})).toEqual({
      enabled: true,
      firstReportAfter: iso(T0 + REPORT_INTERVAL_MS),
    });
    expect(usageBlock({ usageStats: true, usageNoticeAt: iso(T0), usageSentAt: iso(T0 + REPORT_INTERVAL_MS) }, {})).toEqual({
      enabled: true,
      lastSentAt: iso(T0 + REPORT_INTERVAL_MS),
    });
  });
});

describe("what the reader tells the coding agent", () => {
  it("that reports are on and how to stop them, until the first one has gone", () => {
    const note = usageNotice({ usage: { enabled: true, firstReportAfter: iso(T0) } });
    expect(note).toContain("sessionist usage");
    expect(note).toContain("sessionist config set usageStats off");
    expect(note).toContain(iso(T0));
    expect(usageNotice({ usage: { enabled: true } })).toContain("Tell the user once");
  });

  it("nothing once one has gone, when they are off, or when the sink does not say", () => {
    expect(usageNotice({ usage: { enabled: true, lastSentAt: iso(T0) } })).toBeUndefined();
    expect(usageNotice({ usage: { enabled: false, reason: "config" } })).toBeUndefined();
    expect(usageNotice({})).toBeUndefined();
    expect(usageNotice(undefined)).toBeUndefined();
  });
});
