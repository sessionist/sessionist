// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

import { describe, expect, it } from "vitest";
import type { SessionSummary } from "../api";
import { tabTitle, VIEWER_TITLE } from "./tabTitle";

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: "57a4ba53-dcd6-4946-93ae-2c51f5de27ae",
    startedAt: "2026-11-27T16:58:14.072000000Z",
    endedAt: "2026-11-27T17:06:09.425196083Z",
    service: "dawling-bridge",
    eventCount: 93,
    status: "ok",
    meta: {},
    ...over,
  };
}

describe("tabTitle", () => {
  it("names the viewer when no session is shown", () => {
    expect(tabTitle()).toBe(VIEWER_TITLE);
    expect(tabTitle(null)).toBe("Sessionist Viewer");
  });

  it("leads with the service and the recorded start, to the minute", () => {
    expect(tabTitle(session())).toBe("dawling-bridge · 2026-11-27 16:58 — Sessionist");
  });

  it("says a running session is recording instead of dating it", () => {
    expect(tabTitle(session({ status: "running" }))).toBe("dawling-bridge · recording — Sessionist");
  });

  it("marks a session that ended in error", () => {
    expect(tabTitle(session({ status: "error" }))).toBe(
      "dawling-bridge · 2026-11-27 16:58 · error — Sessionist",
    );
  });

  it("uses the unnamed face when the telemetry carried no service name", () => {
    const { service, ...unnamed } = session();
    void service;
    expect(tabTitle(unnamed)).toBe("unnamed service · 2026-11-27 16:58 — Sessionist");
    expect(tabTitle(session({ service: "unknown_service:/usr/bin/node" }))).toMatch(
      /^unnamed service · /,
    );
  });
});
