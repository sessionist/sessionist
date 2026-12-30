// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// Tests the login service installer with platform and command runner injected, so nothing here
// writes to the real LaunchAgents directory or shells out to launchctl.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeLauncher } from "../src/install/launcher.js";
import {
  ensureService,
  installService,
  legacyTarget,
  listenerIsService,
  restartService,
  serviceFile,
  servicePid,
  serviceStatus,
  uninstallService,
  type RunCommand,
} from "../src/service/install.js";
import type { Capture } from "../src/service/ports.js";
import { SERVICE_LABEL, SYSTEMD_UNIT_NAME, launchAgentPlist, systemdUnit } from "../src/service/templates.js";

const COMMAND = { program: "/usr/local/bin/node", args: ["/opt/sessionist/dist/cli.js", "serve"] };

let home: string;
let dataDir: string;
let calls: string[];

/** Records every command and succeeds, unless a failure is scripted by prefix. */
function runner(failOn: string[] = []): RunCommand {
  return (cmd, args) => {
    const line = [cmd, ...args].join(" ");
    calls.push(line);
    return { status: failOn.some((f) => line.startsWith(f)) ? 1 : 0 };
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sessionist-svc-"));
  dataDir = join(home, ".sessionist");
  calls = [];
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("where the unit file goes", () => {
  it("macOS: a LaunchAgent in the user's own library", () => {
    expect(serviceFile({ platform: "darwin", homeDir: home })).toBe(
      join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`),
    );
  });

  it("Linux: a systemd user unit, never a system one — no sudo, no root", () => {
    const file = serviceFile({ platform: "linux", homeDir: home })!;
    expect(file).toBe(join(home, ".config", "systemd", "user", SYSTEMD_UNIT_NAME));
    expect(file).not.toContain("/etc/");
  });

  it("elsewhere: nothing, rather than a guess", () => {
    expect(serviceFile({ platform: "win32", homeDir: home })).toBeUndefined();
  });
});

describe("the unit files themselves", () => {
  it("relaunch on crash, never after a deliberate stop", () => {
    // KeepAlive:true and Restart=always would both resurrect a service the user stopped on purpose.
    const plist = launchAgentPlist(COMMAND, "/tmp/x.log");
    expect(plist).toContain("<key>SuccessfulExit</key>");
    expect(plist).toContain("<false/>");
    expect(plist).not.toContain("<key>KeepAlive</key>\n  <true/>");

    const unit = systemdUnit(COMMAND);
    expect(unit).toContain("Restart=on-failure");
    expect(unit).not.toContain("Restart=always");
  });

  it("starts at login and names the exact command", () => {
    const plist = launchAgentPlist(COMMAND, "/tmp/x.log");
    expect(plist).toContain("<key>RunAtLoad</key>");
    expect(plist).toContain("<string>/usr/local/bin/node</string>");
    expect(plist).toContain("<string>/opt/sessionist/dist/cli.js</string>");
    expect(systemdUnit(COMMAND)).toContain('ExecStart="/usr/local/bin/node" "/opt/sessionist/dist/cli.js" "serve"');
  });

  it("hands the process a PATH, since the supervisor gives it none of the shell's", () => {
    // From the npx cache the command is `npx -y sessionist serve`, and npx needs node on PATH.
    const withEnv = { ...COMMAND, env: { PATH: "/opt/homebrew/bin:/usr/bin:/bin" } };
    const plist = launchAgentPlist(withEnv, "/tmp/x.log");
    expect(plist).toContain("<key>EnvironmentVariables</key>");
    expect(plist).toContain("<key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/bin:/bin</string>");
    expect(systemdUnit(withEnv)).toContain('Environment="PATH=/opt/homebrew/bin:/usr/bin:/bin"');
    // And nothing is emitted when there is nothing to set.
    expect(launchAgentPlist(COMMAND, "/tmp/x.log")).not.toContain("EnvironmentVariables");
    expect(systemdUnit(COMMAND)).not.toContain("Environment=");
  });

  it("escapes a path that would otherwise break the file format", () => {
    const nasty = { program: "/opt/a b/node", args: ["/x/<y>&'\"z/cli.js", "serve"] };
    const plist = launchAgentPlist(nasty, "/tmp/l.log");
    expect(plist).toContain("&lt;y&gt;&amp;&apos;&quot;z");
    expect(plist).not.toMatch(/<string>[^<]*<y>/);
    // systemd splits ExecStart on whitespace, so every word is quoted, and % is doubled
    // because systemd expands specifiers.
    expect(systemdUnit({ program: "/a b/node", args: ["100%"] })).toContain('ExecStart="/a b/node" "100%%"');
  });
});

describe("install", () => {
  it("macOS: writes the plist and loads it", () => {
    const result = installService({
      command: COMMAND,
      activateNow: true,
      platform: "darwin",
      homeDir: home,
      dataDir,
      userId: 501,
      runCommand: runner(["launchctl print"]),
      sleep: () => {},
    });
    expect(result.ok).toBe(true);
    expect(existsSync(result.file!)).toBe(true);
    expect(calls).toContain(`launchctl bootstrap gui/501 ${result.file!}`);
    // Unloaded first, so a changed command replaces a loaded one.
    expect(calls.indexOf(`launchctl bootout gui/501/${SERVICE_LABEL}`)).toBeLessThan(
      calls.indexOf(`launchctl bootstrap gui/501 ${result.file!}`),
    );
  });

  it("macOS: waits for the old job to be gone and the port free before loading the new one", () => {
    // The supervisor returns from bootout before the process has exited. Loading at once either
    // fails or starts a sink that cannot bind.
    let prints = 0;
    let portChecks = 0;
    const pauses: number[] = [];
    const result = installService({
      command: COMMAND,
      activateNow: true,
      platform: "darwin",
      homeDir: home,
      dataDir,
      userId: 501,
      runCommand: (cmd, args) => {
        calls.push([cmd, ...args].join(" "));
        // Still loaded for the first two looks.
        if (args[0] === "print") return { status: prints++ < 2 ? 0 : 1 };
        return { status: 0 };
      },
      portFree: () => portChecks++ >= 1,
      sleep: (ms) => pauses.push(ms),
    });
    expect(result.ok).toBe(true);
    expect(prints).toBe(4);
    expect(pauses).toHaveLength(3);
    expect(calls[calls.length - 1]).toBe(`launchctl bootstrap gui/501 ${result.file!}`);
  });

  it("macOS: tries the load once more, since the supervisor can refuse a job it has just let go", () => {
    let attempts = 0;
    const result = installService({
      command: COMMAND,
      activateNow: true,
      platform: "darwin",
      homeDir: home,
      dataDir,
      userId: 501,
      runCommand: (cmd, args) => {
        calls.push([cmd, ...args].join(" "));
        if (args[0] === "print") return { status: 1 };
        if (args[0] === "bootstrap") return { status: attempts++ === 0 ? 5 : 0 };
        return { status: 0 };
      },
      sleep: () => {},
    });
    expect(result.ok).toBe(true);
    expect(attempts).toBe(2);
  });

  it("registers without starting when something already holds the ports", () => {
    // The first-run prompt runs inside a live sink. Starting the service then would
    // bind-fail, and the supervisor would retry that failure forever.
    const result = installService({
      command: COMMAND,
      activateNow: false,
      platform: "darwin",
      homeDir: home,
      dataDir,
      runCommand: runner(),
    });
    expect(result.ok).toBe(true);
    expect(result.deferred).toBe(true);
    expect(result.message).toContain("next login");
    expect(calls.some((c) => c.startsWith("launchctl bootstrap"))).toBe(false);
  });

  it("Linux: enables the unit and turns on lingering so a headless box survives logout", () => {
    const result = installService({
      command: COMMAND,
      activateNow: true,
      platform: "linux",
      homeDir: home,
      dataDir,
      runCommand: runner(),
    });
    expect(result.ok).toBe(true);
    expect(calls).toContain("systemctl --user daemon-reload");
    expect(calls).toContain(`systemctl --user enable --now ${SYSTEMD_UNIT_NAME}`);
    expect(calls.some((c) => c.startsWith("loginctl enable-linger"))).toBe(true);
    expect(result.message).toContain("lingering enabled");
  });

  it("Linux: --no-linger leaves it off and says what that costs", () => {
    installService({
      command: COMMAND,
      activateNow: true,
      platform: "linux",
      homeDir: home,
      dataDir,
      linger: false,
      runCommand: runner(),
    });
    expect(calls.some((c) => c.startsWith("loginctl"))).toBe(false);
  });

  it("Linux: says so when systemd user services are unavailable, and writes nothing", () => {
    const result = installService({
      command: COMMAND,
      activateNow: true,
      platform: "linux",
      homeDir: home,
      dataDir,
      runCommand: runner(["systemctl --user --version"]),
    });
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe(true);
    expect(result.message).toContain("WSL");
    expect(existsSync(serviceFile({ platform: "linux", homeDir: home })!)).toBe(false);
  });

  it("Windows: refuses honestly and tells the user what to do instead", () => {
    const result = installService({
      command: COMMAND,
      activateNow: true,
      platform: "win32",
      homeDir: home,
      dataDir,
      runCommand: runner(),
    });
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe(true);
    expect(result.message).toContain("not supported on win32");
  });

  it("keeps the printed command when the supervisor refuses to load it", () => {
    const result = installService({
      command: COMMAND,
      activateNow: true,
      platform: "darwin",
      homeDir: home,
      dataDir,
      userId: 7,
      runCommand: runner(["launchctl bootstrap", "launchctl print"]),
      sleep: () => {},
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("launchctl bootstrap gui/7");
    // The file is still there, so the user can load it by hand.
    expect(existsSync(result.file!)).toBe(true);
  });

  it("does not rewrite an identical file, so a re-run triggers no reload", () => {
    const opts = {
      command: COMMAND,
      activateNow: false,
      platform: "darwin" as NodeJS.Platform,
      homeDir: home,
      dataDir,
      runCommand: runner(),
    };
    const first = installService(opts);
    const before = readFileSync(first.file!, "utf8");
    const second = installService(opts);
    expect(readFileSync(second.file!, "utf8")).toBe(before);
    expect(second.message).toContain("already installed");
  });
});

describe("status", () => {
  it("reports not installed before anything is written", () => {
    const status = serviceStatus({ platform: "darwin", homeDir: home, dataDir, runCommand: runner() });
    expect(status.supported).toBe(true);
    expect(status.installed).toBe(false);
  });

  it("reads back the command and notices when it has gone missing", () => {
    // A program under the temp home, so it is absent on every machine; a fixed system path is not
    // (Linux runners keep node at /usr/local/bin/node).
    const gone = { program: join(home, "gone", "bin", "node"), args: COMMAND.args };
    installService({
      command: gone,
      activateNow: false,
      platform: "darwin",
      homeDir: home,
      dataDir,
      runCommand: runner(),
    });
    const status = serviceStatus({ platform: "darwin", homeDir: home, dataDir, runCommand: runner() });
    expect(status.installed).toBe(true);
    expect(status.command).toBe(gone.program);
    // A moved checkout leaves a service that fails on every retry; status must say so.
    expect(status.commandExists).toBe(false);
  });

  it("notices a missing script as much as a missing program", () => {
    // The program is this very node, so it exists everywhere; the script is under the temp home and is not.
    const script = join(home, "gone", "lib", "node_modules", "sessionist", "dist", "cli.js");
    const env = { platform: "darwin" as const, homeDir: home, dataDir, runCommand: runner() };
    installService({ command: { program: process.execPath, args: [script, "serve"] }, activateNow: false, ...env });
    expect(serviceStatus(env).commandExists).toBe(false);

    mkdirSync(join(script, ".."), { recursive: true });
    writeFileSync(script, "");
    expect(serviceStatus(env).commandExists).toBe(true);
  });

  it("follows a unit that runs the launcher through to the install the launcher names", () => {
    const env = { platform: "darwin" as const, homeDir: home, dataDir, runCommand: runner() };
    const node = join(home, "node", "bin", "node");
    const entry = join(home, "node", "lib", "node_modules", "sessionist", "dist", "bin.js");
    mkdirSync(join(node, ".."), { recursive: true });
    mkdirSync(join(entry, ".."), { recursive: true });
    writeFileSync(node, "");
    writeFileSync(entry, "");
    const { path } = writeLauncher({ mode: "fixed", node, entry }, dataDir, "0.2.0");
    installService({ command: { program: "/bin/sh", args: [path, "serve"] }, activateNow: false, ...env });

    const status = serviceStatus(env);
    expect(status.shape).toBe("launcher");
    expect(status.target).toEqual({ mode: "fixed", node, entry });
    expect(status.commandExists).toBe(true);

    // The Node tree goes away: the unit is untouched and still "exists", but what it runs does not.
    rmSync(join(home, "node"), { recursive: true });
    const after = serviceStatus(env);
    expect(after.commandExists).toBe(false);
    expect(after.missing).toBe(entry);
    expect(after.launcher?.state).toBe("target-gone");
  });

  it("reads a unit that names its install directly as the old shape, with the install it names", () => {
    const env = { platform: "darwin" as const, homeDir: home, dataDir, runCommand: runner() };
    installService({ command: COMMAND, activateNow: false, ...env });
    const fixed = serviceStatus(env);
    expect(fixed.shape).toBe("legacy");
    expect(fixed.target).toEqual({ mode: "fixed", node: COMMAND.program, entry: COMMAND.args[0] });
    expect(legacyTarget(["/opt/homebrew/bin/npx", "-y", "sessionist", "serve"])).toEqual({ mode: "npx", npx: "/opt/homebrew/bin/npx" });
    expect(legacyTarget(["/bin/true"])).toBeUndefined();
  });

  it("reads the command back out of a systemd unit too", () => {
    installService({
      command: COMMAND,
      activateNow: false,
      platform: "linux",
      homeDir: home,
      dataDir,
      runCommand: runner(),
    });
    const status = serviceStatus({ platform: "linux", homeDir: home, dataDir, runCommand: runner() });
    expect(status.command).toBe(COMMAND.program);
  });

  it("separates loaded from installed", () => {
    installService({
      command: COMMAND,
      activateNow: false,
      platform: "darwin",
      homeDir: home,
      dataDir,
      runCommand: runner(),
    });
    const notLoaded = serviceStatus({
      platform: "darwin",
      homeDir: home,
      dataDir,
      runCommand: runner(["launchctl print"]),
    });
    expect(notLoaded.installed).toBe(true);
    expect(notLoaded.loaded).toBe(false);
  });

  it("reports the log size, since nothing rotates it", () => {
    installService({
      command: COMMAND,
      activateNow: false,
      platform: "darwin",
      homeDir: home,
      dataDir,
      runCommand: runner(),
    });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, "service.log"), "x".repeat(1234));
    const status = serviceStatus({ platform: "darwin", homeDir: home, dataDir, runCommand: runner() });
    expect(status.logBytes).toBe(1234);
  });
});

describe("whose sink is listening", () => {
  const launchctlList = (pid: number): string => `{\n\t"LimitLoadToSessionType" = "Aqua";\n\t"Label" = "${SERVICE_LABEL}";\n\t"PID" = ${String(pid)};\n};\n`;
  /** A process table as `ps -o ppid=` would answer it, and the supervisor's word on the job's PID. */
  const machine = (jobPid: number | undefined, parents: Record<number, number>): Capture => (cmd, args) => {
    if (cmd === "launchctl") return jobPid === undefined ? { status: 113, stdout: "" } : { status: 0, stdout: launchctlList(jobPid) };
    if (cmd === "ps") {
      const parent = parents[Number(args[args.length - 1])];
      return parent === undefined ? { status: 1, stdout: "" } : { status: 0, stdout: `  ${String(parent)}\n` };
    }
    return { status: 1, stdout: "" };
  };

  it("is the service's when the sink says the supervisor started it", () => {
    expect(listenerIsService({ pid: 9, service: SERVICE_LABEL }, { platform: "darwin", capture: machine(undefined, {}) })).toBe(true);
  });

  it("is the service's when it descends from the job, as a package runner's child does", () => {
    // launchd holds the runner's PID; the sink is a grandchild behind the shell the runner starts.
    const capture = machine(100, { 300: 200, 200: 100, 100: 1 });
    expect(servicePid({ platform: "darwin", capture })).toBe(100);
    expect(listenerIsService({ pid: 300 }, { platform: "darwin", capture })).toBe(true);
    expect(listenerIsService({ pid: 100 }, { platform: "darwin", capture })).toBe(true);
  });

  it("is not the service's when it was started from a shell, or when nothing can show otherwise", () => {
    expect(listenerIsService({ pid: 300 }, { platform: "darwin", capture: machine(100, { 300: 50, 50: 1 }) })).toBe(false);
    expect(listenerIsService({ pid: 300 }, { platform: "darwin", capture: machine(undefined, { 300: 100 }) })).toBe(false);
    expect(listenerIsService({}, { platform: "darwin", capture: machine(100, {}) })).toBe(false);
  });

  it("Linux: asks systemd for the main PID", () => {
    const capture: Capture = (cmd) => (cmd === "systemctl" ? { status: 0, stdout: "4242\n" } : { status: 1, stdout: "" });
    expect(servicePid({ platform: "linux", capture })).toBe(4242);
    const stopped: Capture = () => ({ status: 0, stdout: "0\n" });
    expect(servicePid({ platform: "linux", capture: stopped })).toBeUndefined();
  });
});

describe("making the service current", () => {
  const base = () => ({
    command: COMMAND,
    platform: "darwin" as NodeJS.Platform,
    homeDir: home,
    dataDir,
    userId: 501,
    runCommand: runner(["launchctl print"]),
    capture: (() => ({ status: 1, stdout: "" })) as Capture,
    sleep: () => {},
  });
  const own = { pid: 77, service: SERVICE_LABEL };

  it("starts it when nothing is listening", () => {
    const result = ensureService(base());
    expect(result).toMatchObject({ ok: true, action: "started" });
    expect(calls.some((c) => c.startsWith("launchctl bootstrap"))).toBe(true);
  });

  it("leaves a sink a shell started alone, writes the unit, and says it deferred", () => {
    // Fighting it for the port would hand the supervisor a bind failure to retry forever.
    const result = ensureService({ ...base(), listener: { pid: 77 } });
    expect(result).toMatchObject({ ok: true, action: "deferred", foreign: true, deferred: true });
    expect(existsSync(result.file!)).toBe(true);
    expect(calls.some((c) => c.startsWith("launchctl bootout") || c.startsWith("launchctl bootstrap"))).toBe(false);
  });

  it("never starts while this process or a stranger holds a port", () => {
    const result = ensureService({ ...base(), blocked: true });
    expect(result).toMatchObject({ action: "deferred" });
    expect(result.foreign).toBeUndefined();
    expect(calls.some((c) => c.startsWith("launchctl bootstrap"))).toBe(false);
  });

  it("replaces its own sink when the unit changed", () => {
    installService({ ...base(), command: { program: "/old/node", args: ["/old/cli.js", "serve"] }, activateNow: false });
    calls = [];
    const result = ensureService({ ...base(), listener: own });
    expect(result).toMatchObject({ ok: true, action: "replaced" });
    expect(readFileSync(result.file!, "utf8")).toContain(COMMAND.program);
    expect(calls.filter((c) => c.startsWith("launchctl bootout"))).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith("launchctl bootstrap"))).toHaveLength(1);
  });

  it("leaves its own sink running when nothing changed, unless a restart was asked for", () => {
    installService({ ...base(), activateNow: false });
    calls = [];
    expect(ensureService({ ...base(), listener: own })).toMatchObject({ ok: true, action: "unchanged" });
    expect(calls).toEqual([]);
    expect(ensureService({ ...base(), listener: own, restart: true })).toMatchObject({ ok: true, action: "replaced" });
  });

  it("Linux: restarts the unit when replacing, since enable --now leaves a running one alone", () => {
    const result = ensureService({ ...base(), platform: "linux", runCommand: runner(), listener: own, restart: true });
    expect(result).toMatchObject({ ok: true, action: "replaced" });
    expect(calls).toContain(`systemctl --user restart ${SYSTEMD_UNIT_NAME}`);
    calls = [];
    ensureService({ ...base(), platform: "linux", runCommand: runner() });
    expect(calls).not.toContain(`systemctl --user restart ${SYSTEMD_UNIT_NAME}`);
  });

  it("does nothing on a platform with no service", () => {
    expect(ensureService({ ...base(), platform: "win32" })).toMatchObject({ ok: false, skipped: true, action: "none" });
  });
});

describe("restart", () => {
  const installed = (platform: NodeJS.Platform): void => {
    installService({ command: COMMAND, activateNow: false, platform, homeDir: home, dataDir, userId: 501, runCommand: runner() });
    calls = [];
  };

  it("macOS: kickstarts the loaded unit in place, and leaves the file alone", () => {
    installed("darwin");
    const before = readFileSync(serviceFile({ platform: "darwin", homeDir: home })!, "utf8");
    const result = restartService({ platform: "darwin", homeDir: home, dataDir, userId: 501, runCommand: runner() });
    expect(result.ok).toBe(true);
    expect(calls).toEqual([`launchctl kickstart -k gui/501/${SERVICE_LABEL}`]);
    // Whatever `install` wrote is what runs; a restart from another checkout must not re-point the service.
    expect(readFileSync(result.file!, "utf8")).toBe(before);
  });

  it("macOS: loads the unit from its file when the supervisor did not have it", () => {
    installed("darwin");
    const result = restartService({
      platform: "darwin",
      homeDir: home,
      dataDir,
      userId: 501,
      runCommand: runner(["launchctl kickstart"]),
    });
    expect(result.ok).toBe(true);
    expect(calls).toContain(`launchctl bootstrap gui/501 ${result.file!}`);
  });

  it("Linux: restarts, since enable --now leaves a running service alone", () => {
    installed("linux");
    const result = restartService({ platform: "linux", homeDir: home, dataDir, runCommand: runner() });
    expect(result.ok).toBe(true);
    expect(calls).toEqual([`systemctl --user restart ${SYSTEMD_UNIT_NAME}`]);
  });

  it("says so when the service was never installed, and runs nothing", () => {
    const result = restartService({ platform: "darwin", homeDir: home, dataDir, runCommand: runner() });
    expect(result.ok).toBe(false);
    expect(result.skipped).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe("uninstall", () => {
  it("removes the file and the registration", () => {
    const installed = installService({
      command: COMMAND,
      activateNow: false,
      platform: "darwin",
      homeDir: home,
      dataDir,
      userId: 501,
      runCommand: runner(),
    });
    calls = [];
    const result = uninstallService({ platform: "darwin", homeDir: home, dataDir, userId: 501, runCommand: runner() });
    expect(result.ok).toBe(true);
    expect(existsSync(installed.file!)).toBe(false);
    expect(calls).toContain(`launchctl bootout gui/501/${SERVICE_LABEL}`);
  });

  it("Linux: disables, removes, and reloads", () => {
    installService({
      command: COMMAND,
      activateNow: false,
      platform: "linux",
      homeDir: home,
      dataDir,
      runCommand: runner(),
    });
    calls = [];
    uninstallService({ platform: "linux", homeDir: home, dataDir, runCommand: runner() });
    expect(calls).toContain(`systemctl --user disable --now ${SYSTEMD_UNIT_NAME}`);
    expect(calls).toContain("systemctl --user daemon-reload");
  });

  it("is a no-op when it was never installed", () => {
    const result = uninstallService({ platform: "darwin", homeDir: home, dataDir, runCommand: runner() });
    expect(result.ok).toBe(true);
    expect(result.skipped).toBe(true);
    expect(calls).toEqual([]);
  });
});
