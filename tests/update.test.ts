// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The reader starts with every client session and the sink runs on; when they are different versions the
// reader says so in its instructions, and only then.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { compareVersions, MIN_SUPPORTED } from "../src/cli/version.js";
import { MCP_INSTRUCTIONS, installNotice, sinkNotice, versionNotice } from "../src/mcp/instructions.js";
import { createMcpServer } from "../src/mcp/server.js";
import { openDb } from "../src/store/db.js";

const UPDATE = "npx -y sessionist update";

describe("compareVersions", () => {
  it("orders numerically, not lexically", () => {
    expect(compareVersions("0.1.2", "0.1.10")).toBe(-1);
    expect(compareVersions("1.0.0", "0.9.9")).toBe(1);
    expect(compareVersions("0.1.1", "0.1.1")).toBe(0);
    expect(compareVersions("0.1.1", "0.1.1-beta.1")).toBe(0);
    expect(compareVersions("v0.2.0", "0.1.9")).toBe(1);
  });
});

describe("versionNotice", () => {
  it("says nothing when the sink is down or the versions agree", () => {
    expect(versionNotice("0.1.2", undefined, UPDATE)).toBeUndefined();
    expect(versionNotice("0.1.2", "0.1.2", UPDATE)).toBeUndefined();
  });

  it("names the update command when the sink is the older one", () => {
    const notice = versionNotice("0.1.2", "0.1.1", UPDATE)!;
    expect(notice).toContain("0.1.2");
    expect(notice).toContain("0.1.1");
    expect(notice).toContain(`\`${UPDATE}\``);
    expect(notice).toContain("once");
  });

  it("points at a new client session when the reader is the older one", () => {
    const notice = versionNotice("0.1.1", "0.1.2", UPDATE)!;
    expect(notice).toContain("new coding-agent session");
    expect(notice).not.toContain(UPDATE);
  });

  it("still speaks when the strings differ but do not order", () => {
    expect(versionNotice("unknown", "0.1.2", UPDATE)).toContain("0.1.2");
  });

  it("does not wait to be asked when the sink is below the oldest supported version", () => {
    const notice = versionNotice(MIN_SUPPORTED, "0.1.6", UPDATE)!;
    expect(notice).toContain(`older than ${MIN_SUPPORTED}`);
    expect(notice).toContain("at the start of this conversation");
    expect(notice).toContain(`\`${UPDATE}\``);
    expect(notice).toContain("keeps every recorded session");
    // At or above the floor it is the ordinary note again.
    expect(versionNotice("0.3.0", MIN_SUPPORTED, UPDATE)).not.toContain("oldest supported");
  });
});

describe("installNotice", () => {
  it("says nothing when the sink reports nothing wrong", () => {
    expect(installNotice(undefined)).toBeUndefined();
    expect(installNotice({})).toBeUndefined();
    expect(installNotice({ update: { checksEnabled: true, canSelfUpdate: true } })).toBeUndefined();
    expect(installNotice({ update: { checksEnabled: false, reason: "offline" } })).toBeUndefined();
  });

  it("passes on the sink's own words about a broken install, and the publisher's about a withdrawn version", () => {
    const notice = installNotice({
      install: { problem: "missing-command", command: "the login service runs /old/node, which no longer exists; run `sessionist update`" },
      update: { checksEnabled: true, canSelfUpdate: true, deprecated: "Upgrade: npm i -g sessionist@latest" },
    })!;
    expect(notice).toContain("missing-command");
    expect(notice).toContain("/old/node");
    expect(notice).toContain("may not come back after a restart");
    expect(notice).toContain('"Upgrade: npm i -g sessionist@latest"');
  });
});

describe("sinkNotice", () => {
  const API = "http://127.0.0.1:4319";
  const RUN = "npx -y sessionist";

  it("names setup, and what setup starts, when no sink was ever installed", () => {
    const notice = sinkNotice({ supported: true, installed: false }, RUN, API);
    expect(notice).toMatch(/^Sink note: no Sessionist sink is listening/);
    expect(notice).toContain(API);
    expect(notice).toContain("ask before running anything");
    expect(notice).toContain("`npx -y sessionist setup`");
    expect(notice).toContain("one usage report a day");
    expect(notice).toContain("`npx -y sessionist config set usageStats off`");
    expect(notice).not.toMatch(/anonymous/i);
  });

  it("points at the repair, not a second install, when the login service is there but silent", () => {
    const notice = sinkNotice({ supported: true, installed: true }, RUN, API);
    expect(notice).toContain("`npx -y sessionist service status`");
    expect(notice).toContain("`npx -y sessionist update`");
    expect(notice).not.toContain("setup");
  });

  it("offers the foreground sink where there is no login service to install", () => {
    const notice = sinkNotice({ supported: false, installed: false }, RUN, API);
    expect(notice).toContain("`npx -y sessionist`, run in a terminal they keep open");
    expect(notice).not.toContain("setup");
    expect(notice).toContain("one usage report a day");
  });
});

describe("the notice on the wire", () => {
  it("is appended to the instructions the client receives, and absent when there is none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sessionist-notice-"));
    try {
      const db = openDb(dir);
      const connect = async (notice?: string): Promise<string | undefined> => {
        const server = createMcpServer({ source: db, dataDir: dir, version: "0.1.2", ...(notice !== undefined ? { notice } : {}) });
        const client = new Client({ name: "t", version: "0" });
        const [ct, st] = InMemoryTransport.createLinkedPair();
        await Promise.all([server.connect(st), client.connect(ct)]);
        const text = client.getInstructions();
        await client.close();
        return text;
      };
      expect(await connect()).toBe(MCP_INSTRUCTIONS);
      const notice = versionNotice("0.1.2", "0.1.1", UPDATE)!;
      const withNotice = await connect(notice);
      expect(withNotice!.startsWith(MCP_INSTRUCTIONS)).toBe(true);
      expect(withNotice!.endsWith(notice)).toBe(true);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
