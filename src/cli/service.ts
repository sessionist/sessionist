// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// `sessionist service`: keep the sink listening across logins via launchd or systemd --user.

import { loadConfig } from "../config.js";
import { describeTarget } from "../install/launcher.js";
import { adoptLauncher, findOccupancy, installTheService, skillInstallCommand } from "../setup/apply.js";
import { serviceFile, serviceLogPath, serviceStatus, uninstallService, type ServiceResult } from "../service/install.js";
import { describeHolder, portHolder } from "../service/ports.js";
import type { InstallProblem, UpdateBlock } from "../update/check.js";
import type { UsageBlock } from "../usage/report.js";

/** How long a freshly started service gets to answer before its start is reported as unverified. */
export const START_WAIT_MS = 5_000;

export const USAGE = `usage: sessionist service <install|uninstall|status> [--no-linger]

  install    start the sink at login (launchd on macOS, systemd --user on Linux)
  uninstall  remove it; the sink then runs only when you start it
  status     where the unit file is, whether it is loaded, whether the port answers

  --no-linger  Linux only: do not run \`loginctl enable-linger\`. Without lingering a
               user service stops when your last session ends, which on a headless
               machine means the sink dies when you log out.`;

export interface SinkHealth {
  version: string;
  uptimeMs: number;
  /** Absent when the sink predates reporting it. */
  pid?: number;
  /** What the sink's daily version check found; absent when the sink predates it. */
  update?: UpdateBlock;
  /** Whether the sink's daily usage report is on; absent when the sink predates it. */
  usage?: UsageBlock;
  /** The service label, when the supervisor started this sink and it says so. */
  service?: string;
  /** Something about the install that needs the user, when there is something. */
  install?: InstallProblem;
}

/** What answers on the Query API port, or undefined when nothing does. */
export async function sinkHealth(apiPort: number): Promise<SinkHealth | undefined> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(apiPort)}/api/health`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return undefined;
    const body = (await response.json()) as Record<string, unknown>;
    const health: SinkHealth = {
      version: typeof body["version"] === "string" ? body["version"] : "unknown",
      uptimeMs: typeof body["uptimeMs"] === "number" ? body["uptimeMs"] : 0,
    };
    if (typeof body["pid"] === "number") health.pid = body["pid"];
    if (body["update"] !== null && typeof body["update"] === "object") health.update = body["update"] as UpdateBlock;
    if (body["usage"] !== null && typeof body["usage"] === "object") health.usage = body["usage"] as UsageBlock;
    if (typeof body["service"] === "string") health.service = body["service"];
    if (body["install"] !== null && typeof body["install"] === "object") health.install = body["install"] as InstallProblem;
    return health;
  } catch {
    return undefined;
  }
}

/** Whether something already answers on the Query API port. */
export async function isSinkListening(apiPort: number): Promise<boolean> {
  return (await sinkHealth(apiPort)) !== undefined;
}

/** Wait for a sink that was just started to answer; an answer with an uptime longer than the wait is the old
 *  process still going, not the new one. */
export async function waitForSink(apiPort: number, timeoutMs: number): Promise<SinkHealth | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await sinkHealth(apiPort);
    if (health !== undefined && health.uptimeMs < timeoutMs) return health;
    await new Promise((r) => setTimeout(r, 250));
  }
  return sinkHealth(apiPort);
}

/** "on port 4319, version 0.1.3, PID 912"; the PID only when the sink reports one. */
export function describeListening(health: SinkHealth, apiPort: number): string {
  const pid = health.pid !== undefined ? `, PID ${String(health.pid)}` : "";
  return `on port ${String(apiPort)}, version ${health.version}${pid}`;
}

/** The line after a service was told to start: what answered, or that nothing did and where to look. */
export function describeStart(started: SinkHealth | undefined, apiPort: number): string {
  return started !== undefined
    ? `listening ${describeListening(started, apiPort)}`
    : `loaded, but nothing answers on port ${String(apiPort)} after ${String(START_WAIT_MS / 1000)} s; check ${serviceLogPath()}`;
}

function report(result: ServiceResult): void {
  console.log(`${result.ok ? "✓" : "!"} ${result.message}`);
  if (result.file !== undefined) console.log(`  ${result.file}`);
  if (!result.ok) process.exitCode = 1;
}

export async function service(subcommand: string | undefined, argv: string[], jsonOutput: boolean): Promise<void> {
  const config = loadConfig();

  switch (subcommand) {
    case "install": {
      // The service runs the launcher, so the launcher is pointed at this install first.
      const launcher = adoptLauncher();
      // Never hand the supervisor a port something else holds: it would bind-fail and be retried forever. A
      // sink the supervisor itself started is different: that one is replaced.
      const health = await sinkHealth(config.apiPort);
      const occupied = findOccupancy(config.otlpPort, config.apiPort, health);
      const step =
        launcher?.done === false
          ? { done: false, detail: "not installed: the launcher it runs could not be written" }
          : installTheService({ serviceSupported: serviceFile() !== undefined }, occupied, {}, {
              // A launcher that now names another install is a change to what the service runs.
              restart: launcher?.changed === true,
              linger: !argv.includes("--no-linger"),
              portFree: () => portHolder(config.apiPort) === undefined,
            });
      const action = "action" in step ? step.action : undefined;
      // A success message that does not check its own outcome is the worst kind.
      const told = step.done && (action === "started" || action === "replaced");
      const started = told ? await waitForSink(config.apiPort, START_WAIT_MS) : action === "unchanged" ? health : undefined;
      if (jsonOutput) {
        console.log(JSON.stringify({ ...step, launcher: launcher ?? null, occupied: occupied === false ? null : occupied, started: started ?? null }));
      } else {
        if (launcher !== undefined) console.log(`${launcher.done ? "✓" : "!"} ${launcher.detail}`);
        console.log(`${step.done ? "✓" : "!"} ${step.detail}`);
        if (told || action === "unchanged") console.log(`  ${started !== undefined ? "✓" : "!"} ${describeStart(started, config.apiPort)}`);
      }
      if (!step.done || launcher?.done === false || (told && started === undefined)) process.exitCode = 1;
      return;
    }
    case "uninstall": {
      const result = uninstallService();
      if (jsonOutput) console.log(JSON.stringify(result));
      else report(result);
      return;
    }
    case "status": {
      const status = serviceStatus();
      const health = await sinkHealth(config.apiPort);
      const listening = health !== undefined;
      // When nothing of ours answers, say who does hold the ports, if anyone.
      const holders = listening
        ? []
        : [config.otlpPort, config.apiPort]
            .map((port) => ({ port, holder: portHolder(port) }))
            .filter((h) => h.holder !== undefined);
      if (jsonOutput) {
        console.log(JSON.stringify({ ...status, listening, sink: health ?? null, portsHeld: holders }));
        return;
      }
      if (!status.supported) {
        console.log(`starting at login is not supported on ${status.platform}`);
        console.log(`the sink runs only while you have \`sessionist\` open; it is ${listening ? "up" : "not running"}`);
        return;
      }
      console.log(`installed    ${status.installed ? "yes" : "no"}`);
      if (status.file !== undefined) console.log(`unit file    ${status.file}`);
      if (status.installed) {
        console.log(`loaded       ${status.loaded === true ? "yes" : "no"}`);
        if (status.target !== undefined) {
          console.log(`runs         ${describeTarget(status.target)}${status.shape === "launcher" ? "  (through the launcher)" : ""}`);
        } else if (status.command !== undefined) {
          console.log(`runs         ${[status.command, ...(status.args ?? [])].join(" ")}`);
        }
        if (status.commandExists === false) {
          console.log(`             MISSING: ${status.missing ?? "its command"} is gone; \`${skillInstallCommand()} update\` points it at this install`);
        } else if (status.shape === "legacy") {
          console.log(`             names its install directly, which breaks when Node moves; \`${skillInstallCommand()} update\` moves it onto the launcher`);
        }
        if (status.shape === "launcher" && status.launcher !== undefined) console.log(`launcher     ${status.launcher.path}`);
        if (status.logPath !== undefined) {
          console.log(`log          ${status.logPath}  (${String(status.logBytes ?? 0)} bytes, never rotated)`);
        }
      }
      console.log(`listening    ${health !== undefined ? `yes, ${describeListening(health, config.apiPort)}` : "no"}`);
      for (const h of holders) console.log(`             ${describeHolder(h.port, h.holder)}`);
      return;
    }
    default:
      console.error(USAGE);
      process.exitCode = 1;
  }
}
