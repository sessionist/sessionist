// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// Tests the two-step install (`npx sessionist` attaches a reader, /sessionist-connect wires the
// agent) with the `claude` CLI stubbed by PATH, so nothing touches the real CLI or ~/.claude.json.

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detect, isFullyAttached, isSkillInstalled, parseMcpGet, MCP_SERVER_NAME } from "../src/setup/detect.js";
import {
  adoptLauncher,
  applySetup,
  cliInvocation,
  findOccupancy,
  findOnPath,
  healLauncher,
  manualSteps,
  occupancyDetail,
  ownTarget,
  type Occupancy,
  mcpAddArgs,
  mcpAddCommand,
  mcpJsonBlock,
  mcpServerCommand,
  runnableEntry,
  serviceCommand,
  skillInstallCommand,
  stableNodePath,
} from "../src/setup/apply.js";
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { installSkill } from "../src/cli/skill.js";
import { canonicalDataDir, launcherPath, launcherState, sameInstall, writeLauncher } from "../src/install/launcher.js";
import { installService, type ServiceEnv } from "../src/service/install.js";
import { SERVICE_ENV, SERVICE_LABEL } from "../src/service/templates.js";

/** A `claude` that remembers: `mcp add` records what was registered and `mcp get` answers with it, so a
 *  registration can be checked after it was made. Before any add, `get` answers as the test configured. */
const STUB = `#!/bin/sh
echo "$@" >> "$CLAUDE_STUB_LOG"
STATE="$CLAUDE_STUB_LOG.added"
REMOVED="$CLAUDE_STUB_LOG.removed"
case "$1 $2" in
  "mcp get")
    if [ -f "$STATE" ]; then cat "$STATE"; exit 0; fi
    if [ -f "$REMOVED" ]; then exit 1; fi
    if [ -n "\${CLAUDE_STUB_GET_OUTPUT:-}" ]; then printf '%s\\n' "$CLAUDE_STUB_GET_OUTPUT"; fi
    exit "\${CLAUDE_STUB_GET_EXIT:-1}" ;;
  "mcp remove")
    if [ "\${CLAUDE_STUB_REMOVE_EXIT:-0}" = "0" ]; then rm -f "$STATE"; : > "$REMOVED"; fi
    exit "\${CLAUDE_STUB_REMOVE_EXIT:-0}" ;;
  "mcp add")
    if [ -n "\${CLAUDE_STUB_ADD_FAIL_ONCE:-}" ] && [ ! -f "$CLAUDE_STUB_LOG.failed" ]; then
      : > "$CLAUDE_STUB_LOG.failed"
      echo "stub refused to add" >&2
      exit 3
    fi
    if [ "\${CLAUDE_STUB_ADD_EXIT:-0}" != "0" ]; then
      echo "stub refused to add" >&2
      exit "\$CLAUDE_STUB_ADD_EXIT"
    fi
    shift 6
    command="$1"
    shift
    printf 'sessionist:\\n  Scope: User config (available in all your projects)\\n  Type: stdio\\n  Command: %s\\n  Args: %s\\n' "$command" "$*" > "$STATE"
    rm -f "$REMOVED"
    exit 0 ;;
esac
exit 0
`;

let dir: string;
let binDir: string;
let skillsRoot: string;
let originalPath: string | undefined;

/** Every applySetup/detect call in this file must pass this: without it the service step
 *  writes a real LaunchAgent into the developer's home and runs real launchctl. The fake
 *  supervisor reports a booted-out job as gone at once, and no pause is ever real. */
function isolatedService(log: string[] = []): ServiceEnv & { homeDir: string; dataDir: string } {
  return {
    homeDir: join(dir, "svchome"),
    dataDir: join(dir, "svcdata"),
    runCommand: (cmd, args) => {
      log.push(`${cmd} ${args.join(" ")}`);
      return { status: args[0] === "print" ? 1 : 0 };
    },
    capture: () => ({ status: 1, stdout: "" }),
    sleep: () => {},
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sessionist-setup-"));
  binDir = join(dir, "bin");
  skillsRoot = join(dir, "skills");
  mkdirSync(binDir, { recursive: true });
  originalPath = process.env["PATH"];
  process.env["CLAUDE_STUB_LOG"] = join(dir, "calls.log");
  writeFileSync(process.env["CLAUDE_STUB_LOG"], "");
});

afterEach(() => {
  if (originalPath !== undefined) process.env["PATH"] = originalPath;
  delete process.env["CLAUDE_STUB_LOG"];
  delete process.env["CLAUDE_STUB_GET_EXIT"];
  delete process.env["CLAUDE_STUB_GET_OUTPUT"];
  delete process.env["CLAUDE_STUB_REMOVE_EXIT"];
  delete process.env["CLAUDE_STUB_ADD_EXIT"];
  delete process.env["CLAUDE_STUB_ADD_FAIL_ONCE"];
  rmSync(dir, { recursive: true, force: true });
});

/** What `claude mcp get` prints for a registration, in the CLI's own layout. */
function mcpGetOutput(scope: string, command: string, args: string): string {
  return `${MCP_SERVER_NAME}:\n  Scope: ${scope}\n  Status: ✔ Connected\n  Type: stdio\n  Command: ${command}\n  Args: ${args}\n  Environment:\n`;
}

/** Put a fake `claude` on PATH, and nothing else, so a missing stub means a missing CLI. */
function stubClaude(): void {
  const path = join(binDir, "claude");
  writeFileSync(path, STUB);
  chmodSync(path, 0o755);
  process.env["PATH"] = binDir;
}

function withoutClaude(): void {
  process.env["PATH"] = binDir; // empty: no claude anywhere
}

function stubCalls(): string[] {
  return readFileSync(process.env["CLAUDE_STUB_LOG"]!, "utf8").trim().split("\n").filter(Boolean);
}

describe("detect", () => {
  it("reports no CLI, with a reason, when claude is not on PATH", () => {
    withoutClaude();
    const d = detect(skillsRoot);
    expect(d.claudeCli).toBe(false);
    expect(d.mcpRegistered).toBe(false);
    expect(d.note).toContain("not on PATH");
  });

  it("asks only about our own server, never for a health check of every server", () => {
    stubClaude();
    detect(skillsRoot);
    const calls = stubCalls();
    expect(calls.some((c) => c.startsWith(`mcp get ${MCP_SERVER_NAME}`))).toBe(true);
    // `claude mcp list` probes every configured server over the network.
    expect(calls.some((c) => c.startsWith("mcp list"))).toBe(false);
  });

  it("sees a registered server when the CLI confirms one", () => {
    stubClaude();
    process.env["CLAUDE_STUB_GET_EXIT"] = "0";
    expect(detect(skillsRoot).mcpRegistered).toBe(true);
  });

  it("counts a stale or edited skill copy as not installed, so setup refreshes it", () => {
    installSkill(skillsRoot);
    expect(isSkillInstalled(skillsRoot)).toBe(true);
    writeFileSync(join(skillsRoot, "sessionist-connect", "SKILL.md"), "---\nname: x\n---\nedited\n");
    expect(isSkillInstalled(skillsRoot)).toBe(false);
  });

  it("is fully attached only when the reader and the service are all present", () => {
    stubClaude();
    process.env["CLAUDE_STUB_GET_EXIT"] = "0";
    // A temp home, so this never reads the developer's own LaunchAgents directory.
    const svc = { homeDir: join(dir, "svchome"), dataDir: join(dir, "svcdata") };
    expect(isFullyAttached(detect(skillsRoot, svc))).toBe(false);
    installSkill(skillsRoot);
    // Reader attached, but capture still dies with the terminal.
    expect(isFullyAttached(detect(skillsRoot, svc))).toBe(false);
    installService({ command: { program: "/bin/true", args: [] }, activateNow: false, ...svc, runCommand: () => ({ status: 0 }) });
    expect(isFullyAttached(detect(skillsRoot, svc))).toBe(true);
  });

  it("counts a platform with no service mechanism as satisfied, rather than nagging forever", () => {
    stubClaude();
    process.env["CLAUDE_STUB_GET_EXIT"] = "0";
    installSkill(skillsRoot);
    const windows = { platform: "win32" as NodeJS.Platform, homeDir: join(dir, "winhome") };
    const d = detect(skillsRoot, windows);
    expect(d.serviceSupported).toBe(false);
    expect(isFullyAttached(d)).toBe(true);
  });
});

describe("what gets registered", () => {
  it("is the launcher by a path that never changes, run through a shell that always exists", () => {
    // The plist and the coding agent's config belong to other programs. Nothing in them may name
    // where Sessionist is installed, or a Node move breaks them where we cannot repair it.
    const svc = isolatedService();
    const launcher = launcherPath(canonicalDataDir(svc.dataDir));
    expect(mcpServerCommand(svc.dataDir)).toEqual({ command: "/bin/sh", args: [launcher, "mcp"] });
    const service = serviceCommand(svc.dataDir);
    expect(service.program).toBe("/bin/sh");
    expect(service.args).toEqual([launcher, "serve"]);
    // The one variable is how a sink says the supervisor started it.
    expect(service.env).toEqual({ [SERVICE_ENV]: SERVICE_LABEL });
  });

  it("names the same launcher before the store exists as after", () => {
    const svc = isolatedService();
    const before = mcpServerCommand(svc.dataDir);
    mkdirSync(svc.dataDir, { recursive: true });
    expect(mcpServerCommand(svc.dataDir)).toEqual(before);
  });

  it("points the launcher at this install: an absolute node, and the entry that checks the Node version", () => {
    const svc = isolatedService();
    const step = adoptLauncher(svc.dataDir)!;
    expect(step.done).toBe(true);
    const state = launcherState(svc.dataDir);
    expect(state.state).toBe("ok");
    const own = ownTarget();
    expect(own.mode).toBe("fixed");
    if (state.state !== "ok" || own.mode !== "fixed") return;
    expect(sameInstall(state.launcher.target, own)).toBe(true);
    expect(isAbsolute(own.node)).toBe(true);
    expect(realpathSync(own.node)).toBe(realpathSync(process.execPath));
    expect(own.entry.endsWith("bin.js")).toBe(true);
    expect(existsSync(own.entry)).toBe(true);
    // Run again: nothing to do, and it says so rather than rewriting the file.
    expect(adoptLauncher(svc.dataDir)!.detail).toContain("already runs this install");
  });

  it("says what the launcher ran before when setup takes it over", () => {
    const svc = isolatedService();
    writeLauncher({ mode: "npx", npx: "/opt/elsewhere/bin/npx" }, svc.dataDir, "0.0.0");
    const step = adoptLauncher(svc.dataDir)!;
    expect(step.detail).toContain("was /opt/elsewhere/bin/npx -y sessionist");
  });
});

describe("a launcher whose install is gone", () => {
  const gone = (): { mode: "fixed"; node: string; entry: string } => ({
    mode: "fixed",
    node: join(dir, "old-node", "bin", "node"),
    entry: join(dir, "old-node", "lib", "node_modules", "sessionist", "dist", "bin.js"),
  });

  it("is only reported by an ordinary command, which must never capture it by being run", () => {
    const svc = isolatedService();
    writeLauncher(gone(), svc.dataDir, "0.0.0");
    const note = healLauncher(svc.dataDir, false)!;
    expect(note).toContain("which is gone");
    expect(note).toContain("update");
    expect(launcherState(svc.dataDir).state).toBe("target-gone");
  });

  it("is repaired by the copy the launcher itself fell back to", () => {
    const svc = isolatedService();
    writeLauncher(gone(), svc.dataDir, "0.0.0");
    expect(healLauncher(svc.dataDir, true)).toContain("the launcher now runs");
    const state = launcherState(svc.dataDir);
    expect(state.state).toBe("ok");
    if (state.state === "ok") expect(sameInstall(state.launcher.target, ownTarget())).toBe(true);
  });

  it("is nobody's business while it works, or when there is none", () => {
    const svc = isolatedService();
    expect(healLauncher(svc.dataDir, true)).toBeUndefined();
    adoptLauncher(svc.dataDir);
    expect(healLauncher(svc.dataDir, true)).toBeUndefined();
  });
});

describe("applySetup", () => {
  it("registers at user scope, not the CLI's project-local default", () => {
    stubClaude();
    const svc = isolatedService();
    const result = applySetup(skillsRoot, detect(skillsRoot, svc), false, svc);
    expect(result.launcher?.done).toBe(true);
    expect(result.mcp.done).toBe(true);
    const add = stubCalls().find((c) => c.startsWith("mcp add"))!;
    expect(add).toContain("-s user");
    // The printed command must match what we actually run, since the failure path
    // tells the user to type it.
    expect(add).toBe(mcpAddArgs(svc.dataDir).join(" "));
    expect(mcpAddCommand(svc.dataDir).startsWith("claude mcp add")).toBe(true);
    // What was registered is the launcher, and the launcher was written before anything named it.
    expect(add).toContain(launcherPath(canonicalDataDir(svc.dataDir)));
    expect(launcherState(svc.dataDir).state).toBe("ok");
    expect(result.mcp.detail).not.toContain("npx");
  });

  it("names this install directly, for instructions, by absolute paths a supervisor could run", () => {
    // `launchctl getenv PATH` is empty on a stock Mac, so nothing the launcher records may be a bare
    // name, and the entry is the built executable, never a `.ts` file node cannot load.
    const { command, args } = cliInvocation("serve");
    expect(isAbsolute(command)).toBe(true);
    expect(isAbsolute(args[0]!)).toBe(true);
    expect(args[0]!.endsWith("bin.js")).toBe(true);
    expect(skillInstallCommand()).not.toContain("npx");
    // Advice never names the launcher: a launcher pointing somewhere stale would run the stale copy.
    expect(skillInstallCommand()).not.toContain(join("bin", "sessionist"));
  });

  it("prefers the PATH symlink to node over the version-pinned real path", () => {
    // process.execPath follows Homebrew's symlink into a Cellar directory that the next
    // `brew upgrade node` deletes. When PATH has a symlink to the same binary, use it.
    const onPath = findOnPath("node");
    const chosen = stableNodePath();
    if (onPath !== undefined && realpathSync(onPath) === realpathSync(process.execPath)) {
      expect(chosen).toBe(onPath);
    } else {
      expect(chosen).toBe(process.execPath);
    }
  });

  it("finds executables on PATH as absolute paths, and nothing when absent", () => {
    stubClaude();
    expect(findOnPath("claude")).toBe(join(binDir, "claude"));
    expect(findOnPath("definitely-not-a-real-binary")).toBeUndefined();
  });

  it("points at the built bundle, which is what node can run", () => {
    const entry = runnableEntry();
    expect(entry).toBeDefined();
    // Its own store, so the spawned copy never looks at the developer's launcher.
    const check = spawnSync(process.execPath, [entry!, "version"], {
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, SESSIONIST_DATA_DIR: join(dir, "spawned-data") },
    });
    expect(check.status).toBe(0);
    expect((check.stdout ?? "").trim()).not.toBe("");
  });

  it("installs the skill and reports both steps", () => {
    stubClaude();
    const result = applySetup(skillsRoot, detect(skillsRoot, isolatedService()), false, isolatedService());
    expect(result.skill.done).toBe(true);
    expect(existsSync(join(skillsRoot, "sessionist-connect", "SKILL.md"))).toBe(true);
  });

  it("installs the skill even when the CLI is missing: a reader half-attached beats none", () => {
    withoutClaude();
    const result = applySetup(skillsRoot, detect(skillsRoot, isolatedService()), false, isolatedService());
    expect(result.mcp.done).toBe(false);
    expect(result.mcp.detail).toContain("claude mcp add");
    expect(result.skill.done).toBe(true);
  });

  it("surfaces the CLI's own error rather than swallowing it", () => {
    stubClaude();
    process.env["CLAUDE_STUB_ADD_EXIT"] = "3";
    const result = applySetup(skillsRoot, detect(skillsRoot, isolatedService()), false, isolatedService());
    expect(result.mcp.done).toBe(false);
    expect(result.mcp.detail).toContain("stub refused to add");
    expect(result.mcp.detail).toContain("claude mcp add");
  });

  it("is idempotent: an already-registered server is not added again", () => {
    stubClaude();
    process.env["CLAUDE_STUB_GET_EXIT"] = "0";
    const result = applySetup(skillsRoot, detect(skillsRoot, isolatedService()), false, isolatedService());
    expect(result.mcp.done).toBe(true);
    expect(result.mcp.detail).toContain("already registered");
    expect(stubCalls().some((c) => c.startsWith("mcp add"))).toBe(false);
  });

  it("leaves a registration that already runs the launcher alone", () => {
    stubClaude();
    const svc = isolatedService();
    const { command, args } = mcpServerCommand(svc.dataDir);
    process.env["CLAUDE_STUB_GET_EXIT"] = "0";
    process.env["CLAUDE_STUB_GET_OUTPUT"] = mcpGetOutput("User config (available in all your projects)", command, args.join(" "));
    const d = detect(skillsRoot, svc);
    expect(d.mcpCommand).toBe(`${command} ${args.join(" ")}`);
    expect(d.mcpScope).toBe("user");
    const result = applySetup(skillsRoot, d, false, svc);
    expect(result.mcp.detail).toContain("already registered");
    expect(stubCalls().some((c) => c.startsWith("mcp remove") || c.startsWith("mcp add"))).toBe(false);
  });

  it("re-points a user-scope registration that names an install directly, and says what it was", () => {
    // What every release before the launcher wrote: a path into one Node version's tree.
    stubClaude();
    const svc = isolatedService();
    process.env["CLAUDE_STUB_GET_EXIT"] = "0";
    process.env["CLAUDE_STUB_GET_OUTPUT"] = mcpGetOutput("User config (available in all your projects)", "/usr/local/bin/npx", "-y sessionist mcp");
    const result = applySetup(skillsRoot, detect(skillsRoot, svc), false, svc);
    expect(result.mcp.done).toBe(true);
    expect(result.mcp.detail).toContain("re-registered");
    expect(result.mcp.detail).toContain("was /usr/local/bin/npx -y sessionist mcp");
    expect(result.mcp.detail).toContain(launcherPath(canonicalDataDir(svc.dataDir)));
    const calls = stubCalls();
    expect(calls.some((c) => c === `mcp remove ${MCP_SERVER_NAME} -s user`)).toBe(true);
    expect(calls.findIndex((c) => c.startsWith("mcp remove"))).toBeLessThan(calls.findIndex((c) => c.startsWith("mcp add")));
  });

  it("puts the previous registration back when the replacement cannot be added", () => {
    // The CLI replaces by removing first. A failed add must not leave the coding agent with no reader.
    stubClaude();
    const svc = isolatedService();
    process.env["CLAUDE_STUB_GET_EXIT"] = "0";
    process.env["CLAUDE_STUB_GET_OUTPUT"] = mcpGetOutput("User config", "/usr/local/bin/npx", "-y sessionist mcp");
    process.env["CLAUDE_STUB_ADD_FAIL_ONCE"] = "1";
    const result = applySetup(skillsRoot, detect(skillsRoot, svc), false, svc);
    expect(result.mcp.done).toBe(false);
    expect(result.mcp.detail).toContain("stub refused to add");
    expect(result.mcp.detail).toContain("was put back");
    const adds = stubCalls().filter((c) => c.startsWith("mcp add"));
    expect(adds).toHaveLength(2);
    expect(adds[1]).toBe(`mcp add ${MCP_SERVER_NAME} -s user -- /usr/local/bin/npx -y sessionist mcp`);
  });

  it("says so plainly when the previous registration could not be put back either", () => {
    stubClaude();
    const svc = isolatedService();
    process.env["CLAUDE_STUB_GET_EXIT"] = "0";
    process.env["CLAUDE_STUB_GET_OUTPUT"] = mcpGetOutput("User config", "/usr/local/bin/npx", "-y sessionist mcp");
    process.env["CLAUDE_STUB_ADD_EXIT"] = "3";
    const result = applySetup(skillsRoot, detect(skillsRoot, svc), false, svc);
    expect(result.mcp.done).toBe(false);
    expect(result.mcp.detail).toContain("no reader is registered");
  });

  it("leaves a project-scope registration alone, since a user-scope add beside it would make two", () => {
    stubClaude();
    process.env["CLAUDE_STUB_GET_EXIT"] = "0";
    process.env["CLAUDE_STUB_GET_OUTPUT"] = mcpGetOutput("Project config (shared via .mcp.json)", "/usr/local/bin/npx", "-y sessionist mcp");
    const result = applySetup(skillsRoot, detect(skillsRoot, isolatedService()), false, isolatedService());
    expect(result.mcp.done).toBe(true);
    expect(result.mcp.detail).toContain("project scope");
    expect(stubCalls().some((c) => c.startsWith("mcp remove") || c.startsWith("mcp add"))).toBe(false);
  });

  it("reports a failed replacement with both commands to run by hand", () => {
    stubClaude();
    process.env["CLAUDE_STUB_GET_EXIT"] = "0";
    process.env["CLAUDE_STUB_REMOVE_EXIT"] = "2";
    process.env["CLAUDE_STUB_GET_OUTPUT"] = mcpGetOutput("User config", "/usr/local/bin/npx", "-y sessionist mcp");
    const result = applySetup(skillsRoot, detect(skillsRoot, isolatedService()), false, isolatedService());
    expect(result.mcp.done).toBe(false);
    expect(result.mcp.detail).toContain(`claude mcp remove ${MCP_SERVER_NAME} -s user`);
    expect(result.mcp.detail).toContain("claude mcp add");
    expect(stubCalls().some((c) => c.startsWith("mcp add"))).toBe(false);
  });
});

describe("parseMcpGet", () => {
  it("reads scope, command and args from the CLI's layout, and nothing from a blank answer", () => {
    expect(parseMcpGet(mcpGetOutput("Local config (private to you in this project)", "/opt/node", "/x/cli.js mcp"))).toEqual({
      command: "/opt/node /x/cli.js mcp",
      scope: "local",
    });
    expect(parseMcpGet(mcpGetOutput("Somewhere new", "/opt/node", ""))).toEqual({ command: "/opt/node", scope: "unknown" });
    expect(parseMcpGet("")).toBeUndefined();
  });
});

describe("a port already held", () => {
  const holderOf = (table: Record<number, { pid: number; command?: string }>) => (port: number) => table[port];

  it("is ours when the sink answers, and names the process behind it", () => {
    const occ = findOccupancy(4318, 4319, { version: "0.1.2", uptimeMs: 10, pid: 77 }, holderOf({ 4319: { pid: 77, command: "node cli.js serve" } }));
    expect(occ).toEqual({ port: 4319, key: "apiPort", sink: true, holder: { pid: 77, command: "node cli.js serve" } });
    const detail = occupancyDetail(occ as Occupancy, "sessionist");
    expect(detail).toContain("PID 77");
    expect(detail).toContain("Sessionist sink the login service did not start");
    expect(detail).toContain("sessionist service install");
  });

  it("falls back to the PID the sink reports when the system tools cannot name one", () => {
    const occ = findOccupancy(4318, 4319, { version: "0.1.2", uptimeMs: 10, pid: 77 }, () => undefined);
    expect(occ).toEqual({ port: 4319, key: "apiPort", sink: true, holder: { pid: 77 } });
  });

  it("is a stranger when nothing of ours answers but a port is held, and says which setting to change", () => {
    const occ = findOccupancy(4318, 4319, undefined, holderOf({ 4318: { pid: 500, command: "otelcol" } }));
    expect(occ).toEqual({ port: 4318, key: "otlpPort", sink: false, holder: { pid: 500, command: "otelcol" } });
    const detail = occupancyDetail(occ as Occupancy, "sessionist");
    expect(detail).toContain("not a Sessionist sink");
    expect(detail).toContain("config set otlpPort");
  });

  it("is nothing when both ports are free", () => {
    expect(findOccupancy(4318, 4319, undefined, () => undefined)).toBe(false);
  });

  it("keeps the service from starting, and the step says so with the holder", () => {
    stubClaude();
    const occ: Occupancy = { port: 4319, key: "apiPort", sink: true, holder: { pid: 77, command: "node cli.js serve" } };
    const svc = isolatedService();
    const result = applySetup(skillsRoot, detect(skillsRoot, svc), occ, svc);
    expect(result.service.done).toBe(true);
    expect(result.service.detail).toContain("installed, not started");
    expect(result.service.detail).toContain("PID 77");
    expect(result.service.detail).toContain("next login");
    expect(result.service.action).toBe("deferred");
  });

  it("carries the label a supervised sink reports, which is what lets setup replace it", () => {
    const occ = findOccupancy(4318, 4319, { version: "0.2.0", uptimeMs: 10, pid: 77, service: SERVICE_LABEL }, () => undefined);
    expect(occ).toMatchObject({ sink: true, service: SERVICE_LABEL });
  });

  it("replaces the service's own sink when what it runs has changed, instead of deferring to it", () => {
    // The sink answering is the login service itself, still on a unit that named an old install.
    // Deferring to it would leave the old command loaded until the next login.
    stubClaude();
    const log: string[] = [];
    const svc = isolatedService(log);
    const occ: Occupancy = { port: 4319, key: "apiPort", sink: true, holder: { pid: 77 }, service: SERVICE_LABEL };
    const result = applySetup(skillsRoot, detect(skillsRoot, svc), occ, svc);
    expect(result.service.done).toBe(true);
    if (process.platform === "darwin") {
      expect(result.service.action).toBe("replaced");
      const bootout = log.findIndex((c) => c.startsWith("launchctl bootout"));
      const bootstrap = log.findIndex((c) => c.startsWith("launchctl bootstrap"));
      expect(bootout).toBeGreaterThanOrEqual(0);
      expect(bootstrap).toBeGreaterThan(bootout);
    }
    // Run again with nothing changed: the running service is left alone.
    log.length = 0;
    const again = applySetup(skillsRoot, detect(skillsRoot, svc), occ, svc);
    if (process.platform === "darwin") {
      expect(again.service.action).toBe("unchanged");
      expect(log.some((c) => c.startsWith("launchctl bootout"))).toBe(false);
    }
  });

  it("replaces the service's own sink when the launcher is switched to another install, though the unit is the same", () => {
    // The unit never changes once it runs the launcher, so the launcher changing is the only signal
    // that the running process is no longer the install the service is meant to run.
    stubClaude();
    const log: string[] = [];
    const svc = isolatedService(log);
    const occ: Occupancy = { port: 4319, key: "apiPort", sink: true, holder: { pid: 77 }, service: SERVICE_LABEL };
    applySetup(skillsRoot, detect(skillsRoot, svc), occ, svc);
    writeLauncher({ mode: "npx", npx: "/opt/elsewhere/bin/npx" }, svc.dataDir, "0.0.0");
    log.length = 0;
    const switched = applySetup(skillsRoot, detect(skillsRoot, svc), occ, svc);
    expect(switched.launcher?.detail).toContain("re-pointed");
    if (process.platform === "darwin") {
      expect(switched.service.action).toBe("replaced");
      expect(log.some((c) => c.startsWith("launchctl bootout"))).toBe(true);
    }
  });
});

describe("what the user is told when setup does not run", () => {
  it("lists only what is missing, and drops each line as it is done", () => {
    stubClaude();
    const svc = isolatedService();
    const cli = skillInstallCommand();
    expect(manualSteps(detect(skillsRoot, svc))).toEqual([
      mcpAddCommand(),
      `${cli} skill install`,
      `${cli} service install`,
    ]);

    installSkill(skillsRoot);
    expect(manualSteps(detect(skillsRoot, svc))).toEqual([mcpAddCommand(), `${cli} service install`]);

    installService({ command: { program: "/bin/true", args: [] }, activateNow: false, ...svc });
    expect(manualSteps(detect(skillsRoot, svc))).toEqual([mcpAddCommand()]);
  });

  it("never suggests a service on a platform that has none", () => {
    stubClaude();
    installSkill(skillsRoot);
    const windows = { platform: "win32" as NodeJS.Platform, homeDir: join(dir, "winhome") };
    expect(manualSteps(detect(skillsRoot, windows)).some((s) => s.includes("service"))).toBe(false);
  });

  it("offers a pasteable server block matching what it would register itself", () => {
    const parsed = JSON.parse(mcpJsonBlock()) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(parsed.mcpServers[MCP_SERVER_NAME]).toEqual(mcpServerCommand());
  });
});
