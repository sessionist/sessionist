// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The update check: due once a day, off by config or --offline, one GET through the egress grant, the answer
// kept in config; and what the health block says about it, inventing nothing.

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sessionist-update-"));
  process.env["SESSIONIST_DATA_DIR"] = dir;
});
afterAll(() => {
  delete process.env["SESSIONIST_DATA_DIR"];
  rmSync(dir, { recursive: true, force: true });
});

const { isAllowedHost, setOffline } = await import("../src/cli/egress.js");
const {
  CHECK_INTERVAL_MS,
  checkDue,
  checkForUpdate,
  installedVersion,
  installProblem,
  REGISTRY_HOST,
  selfUpdateAbility,
  updateBlock,
} = await import("../src/update/check.js");
const { refusalMessage, requestRestart } = await import("../src/update/restart.js");
const { loadConfig } = await import("../src/config.js");

const T0 = Date.parse("2026-11-26T12:00:00Z");
/** The registry's package document, as far as the check reads it. */
const packument = (latest: string, deprecated: Record<string, string> = {}) => ({
  name: "sessionist",
  "dist-tags": { latest },
  versions: Object.fromEntries(
    [...new Set(["0.1.6", "0.2.0", latest, ...Object.keys(deprecated)])].map((v) => [
      v,
      deprecated[v] === undefined ? { version: v } : { version: v, deprecated: deprecated[v] },
    ]),
  ),
});
const ok = (latest: string, deprecated: Record<string, string> = {}) => async () => ({
  ok: true,
  status: 200,
  json: async () => packument(latest, deprecated),
});

afterEach(() => setOffline(false));

describe("when a check is due", () => {
  it("never with checks off, never under --offline", () => {
    expect(checkDue({ updateCheck: false }, T0)).toBe(false);
    setOffline(true);
    expect(checkDue({ updateCheck: true }, T0)).toBe(false);
  });
  it("at once when there has been none, then not again for a day", () => {
    expect(checkDue({ updateCheck: true }, T0)).toBe(true);
    const recent = new Date(T0 - 60_000).toISOString();
    expect(checkDue({ updateCheck: true, updateCheckedAt: recent }, T0)).toBe(false);
    const old = new Date(T0 - CHECK_INTERVAL_MS).toISOString();
    expect(checkDue({ updateCheck: true, updateCheckedAt: old }, T0)).toBe(true);
    expect(checkDue({ updateCheck: true, updateCheckedAt: "not a date" }, T0)).toBe(true);
  });
});

describe("the check itself", () => {
  it("asks the registry through the egress grant, for that host only, and keeps the answer", async () => {
    let grantedDuring: boolean | undefined;
    let otherDuring: boolean | undefined;
    const fetcher = async (url: string) => {
      // The whole package document, so the address says nothing about which version is running here.
      expect(url).toBe(`https://${REGISTRY_HOST}/sessionist`);
      grantedDuring = isAllowedHost(REGISTRY_HOST);
      otherDuring = isAllowedHost("example.com");
      return { ok: true, status: 200, json: async () => packument("9.9.9") };
    };
    expect(await checkForUpdate(fetcher, T0, "0.2.0")).toBe("9.9.9");
    expect(grantedDuring).toBe(true);
    expect(otherDuring).toBe(false);
    expect(isAllowedHost(REGISTRY_HOST)).toBe(false);
    const saved = JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as Record<string, unknown>;
    expect(saved["updateLatest"]).toBe("9.9.9");
    expect(saved["updateCheckedAt"]).toBe(new Date(T0).toISOString());
  });

  it("on failure keeps the last known version, but records the attempt so the next is a day away", async () => {
    const failing = async () => ({ ok: false, status: 503, json: async () => ({}) });
    const later = T0 + 1000;
    expect(await checkForUpdate(failing, later)).toBeUndefined();
    const config = loadConfig();
    expect(config.updateLatest).toBe("9.9.9");
    expect(config.updateCheckedAt).toBe(new Date(later).toISOString());
    expect(checkDue(config, later + 1000)).toBe(false);
  });

  it("refuses to run under --offline without calling the fetcher", async () => {
    setOffline(true);
    let called = false;
    await checkForUpdate(async () => {
      called = true;
      return { ok: true, status: 200, json: async () => packument("1.0.0") };
    }, T0);
    expect(called).toBe(false);
    expect(loadConfig().updateLatest).toBe("9.9.9");
  });

  it("rejects an answer that names no latest version", async () => {
    const odd = async () => ({ ok: true, status: 200, json: async () => ({ name: "sessionist", versions: {} }) });
    expect(await checkForUpdate(odd, T0)).toBeUndefined();
    expect(loadConfig().updateLatest).toBe("9.9.9");
  });

  it("keeps the publisher's deprecation notice for the running version, and only for that one", async () => {
    const notice = "Upgrade: npm i -g sessionist@latest && sessionist update";
    await checkForUpdate(ok("0.3.0", { "0.2.0": notice }), T0, "0.2.0");
    const able = { canSelfUpdate: true } as const;
    expect(updateBlock(loadConfig(), "0.2.0", able)).toMatchObject({ latest: "0.3.0", available: true, deprecated: notice });
    // After an upgrade the stored notice belongs to a version that is no longer running: say nothing.
    expect(updateBlock(loadConfig(), "0.3.0", able)).not.toHaveProperty("deprecated");
    // And a version the publisher has not withdrawn carries none, replacing what was stored.
    await checkForUpdate(ok("0.3.0", { "0.2.0": notice }), T0, "0.3.0");
    expect(updateBlock(loadConfig(), "0.3.0", able)).not.toHaveProperty("deprecated");
  });
});

describe("whether this sink can restart onto a newer release", () => {
  const base = { supported: true, platform: "darwin" as NodeJS.Platform, installed: true };
  it("yes from the npx cache, which re-resolves the package on every start", () => {
    expect(selfUpdateAbility({ ...base, command: "/opt/homebrew/bin/npx" })).toEqual({ canSelfUpdate: true });
  });
  it("no from a fixed path, with the command to run instead", () => {
    const a = selfUpdateAbility({ ...base, command: "/opt/homebrew/bin/node" });
    expect(a).toMatchObject({ canSelfUpdate: false, reason: "fixed-path" });
    expect((a as { command: string }).command).toContain("npm i -g sessionist@latest");
  });
  it("never, when what the service runs is gone, naming the path and the one command", () => {
    // Node moved to a new version: the install the launcher names went with the old tree.
    const node = join(dir, "node-old", "bin", "node");
    const gone = { ...base, shape: "launcher" as const, command: "/bin/sh", commandExists: false, missing: node };
    const a = selfUpdateAbility(gone, "0.2.0");
    expect(a).toMatchObject({ canSelfUpdate: false, reason: "missing-command" });
    expect((a as { command: string }).command).toContain(node);
    expect((a as { command: string }).command).toContain("sessionist update");
    expect(installProblem(a)).toMatchObject({ problem: "missing-command" });
  });
  it("sends a unit that still names its install directly to the command that moves it onto the launcher", () => {
    // What every release before the launcher wrote, from the npx cache or from a fixed path.
    const npx = { ...base, shape: "legacy" as const, command: "/opt/homebrew/bin/npx", args: ["-y", "sessionist", "serve"], commandExists: true };
    const a = selfUpdateAbility(npx, "0.2.0");
    expect(a).toMatchObject({ canSelfUpdate: false, reason: "needs-migration" });
    expect(installProblem(a)).toMatchObject({ problem: "needs-migration" });
    // Nothing else about an install is a problem the user must be told of unasked.
    expect(installProblem({ canSelfUpdate: true })).toBeUndefined();
    expect(installProblem(selfUpdateAbility({ ...base, command: "/opt/homebrew/bin/node" }))).toBeUndefined();
  });
  it("follows the launcher to the install it names", () => {
    const install = join(dir, "launched", "node_modules", "sessionist");
    mkdirSync(join(install, "dist"), { recursive: true });
    writeFileSync(join(install, "package.json"), JSON.stringify({ name: "sessionist", version: "0.3.0" }));
    writeFileSync(join(install, "dist", "bin.js"), "");
    const launched = {
      ...base,
      shape: "launcher" as const,
      command: "/bin/sh",
      commandExists: true,
      target: { mode: "fixed" as const, node: "/opt/homebrew/bin/node", entry: join(install, "dist", "bin.js") },
    };
    expect(selfUpdateAbility(launched, "0.2.0")).toEqual({ canSelfUpdate: true, onDisk: "0.3.0" });
    expect(selfUpdateAbility(launched, "0.3.0")).toMatchObject({ canSelfUpdate: false, reason: "fixed-path" });
    const viaNpx = { ...launched, target: { mode: "npx" as const, npx: "/opt/homebrew/bin/npx" } };
    expect(selfUpdateAbility(viaNpx, "0.2.0")).toEqual({ canSelfUpdate: true });
  });
  it("yes from a fixed path when the package on disk is newer than the running process", () => {
    const install = join(dir, "node_modules", "sessionist");
    mkdirSync(join(install, "dist"), { recursive: true });
    writeFileSync(join(install, "package.json"), JSON.stringify({ name: "sessionist", version: "0.2.0" }));
    writeFileSync(join(install, "dist", "cli.js"), "");
    const fixed = { ...base, command: "/opt/homebrew/bin/node", args: [join(install, "dist", "cli.js"), "serve"] };
    expect(installedVersion(fixed.args)).toBe("0.2.0");
    expect(selfUpdateAbility(fixed, "0.1.4")).toEqual({ canSelfUpdate: true, onDisk: "0.2.0" });
    expect(selfUpdateAbility(fixed, "0.2.0")).toMatchObject({ canSelfUpdate: false, reason: "fixed-path" });
    expect(selfUpdateAbility(fixed, "0.3.0")).toMatchObject({ canSelfUpdate: false, reason: "fixed-path" });
  });
  it("reads no version from arguments that name no script, or a script under another package", () => {
    expect(installedVersion(["-y", "sessionist", "serve"])).toBeUndefined();
    const other = join(dir, "node_modules", "other");
    mkdirSync(join(other, "dist"), { recursive: true });
    writeFileSync(join(other, "package.json"), JSON.stringify({ name: "other", version: "5.0.0" }));
    writeFileSync(join(other, "dist", "cli.js"), "");
    expect(installedVersion([join(other, "dist", "cli.js"), "serve"])).toBeUndefined();
  });
  it("no without a login service, and no on a platform without one", () => {
    expect(selfUpdateAbility({ ...base, installed: false })).toMatchObject({ canSelfUpdate: false, reason: "no-service" });
    expect(selfUpdateAbility({ supported: false, platform: "win32", installed: false })).toMatchObject({
      canSelfUpdate: false,
      reason: "unsupported",
    });
  });
});

describe("the health block", () => {
  const able = { canSelfUpdate: true } as const;
  it("says checks are off and why, and nothing else", () => {
    expect(updateBlock({ updateCheck: false }, "0.1.3", able)).toEqual({ checksEnabled: false, reason: "config" });
    setOffline(true);
    expect(updateBlock({ updateCheck: true }, "0.1.3", able)).toEqual({ checksEnabled: false, reason: "offline" });
  });
  it("carries no latest or available until a check has succeeded", () => {
    expect(updateBlock({ updateCheck: true }, "0.1.3", able)).toEqual({ checksEnabled: true, canSelfUpdate: true });
    const attempted = updateBlock({ updateCheck: true, updateCheckedAt: "2026-11-26T12:00:00.000Z" }, "0.1.3", able);
    expect(attempted).toEqual({ checksEnabled: true, canSelfUpdate: true, checkedAt: "2026-11-26T12:00:00.000Z" });
  });
  it("compares the known latest with the running version", () => {
    const known = { updateCheck: true, updateCheckedAt: "2026-11-26T12:00:00.000Z", updateLatest: "0.1.4" };
    expect(updateBlock(known, "0.1.3", able)).toMatchObject({ latest: "0.1.4", available: true });
    expect(updateBlock(known, "0.1.4", able)).toMatchObject({ latest: "0.1.4", available: false });
    expect(updateBlock(known, "0.2.0", able)).toMatchObject({ available: false });
  });
});

describe("the restart decision", () => {
  const able = { canSelfUpdate: true } as const;
  it("refuses while a run is recording, in the CLI's words, unless told to go anyway", async () => {
    const calls: number[] = [];
    const refused = requestRestart({ now: false, running: 2, gapMinutes: 10, ability: able, version: "0.1.3", restart: () => calls.push(1) });
    expect(refused).toEqual({ refused: true, running: 2, message: refusalMessage(2, 10) });
    expect(refusalMessage(1, 10, "run again with --now")).toContain("1 session is still recording");
    const went = requestRestart({ now: true, running: 2, gapMinutes: 10, ability: able, version: "0.1.3", restart: () => calls.push(2) });
    expect(went).toEqual({ restarting: true, from: "0.1.3" });
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toEqual([2]);
  });
  it("refuses outright when a restart would not bring a newer release", () => {
    const fixed = { canSelfUpdate: false as const, reason: "fixed-path" as const, command: "npm i -g sessionist@latest" };
    expect(requestRestart({ now: true, running: 0, gapMinutes: 10, ability: fixed, version: "0.1.3", restart: () => {} })).toEqual({
      refused: true,
      reason: "fixed-path",
      command: "npm i -g sessionist@latest",
    });
  });
});
