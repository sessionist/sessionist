// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// `sessionist update`: bring the launcher, the login service, the reader's registration and the skill up to the installed version; nothing here fetches anything.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { defaultDataDir, loadConfig } from "../config.js";
import {
  describeTarget,
  launcherState,
  missingFromTarget,
  sameInstall,
  writeLauncher,
  type LauncherState,
  type LauncherTarget,
} from "../install/launcher.js";
import { serviceLogPath, serviceStatus, type ServiceStatus } from "../service/install.js";
import { portHolder } from "../service/ports.js";
import { findOccupancy, installTheService, needsBuild, ownTarget, registerMcp, skillInstallCommand } from "../setup/apply.js";
import { detect } from "../setup/detect.js";
import { refusalMessage } from "../update/restart.js";
import { sinkHealth, waitForSink, type SinkHealth } from "./service.js";
import { installSkill, userSkillsRoot, SKILL_NAME } from "./skill.js";
import { compareVersions, packageVersion } from "./version.js";

export const USAGE = `usage: sessionist update [--now] [--json]

Bring the running pieces up to the installed version: restart the login
service, which from the npx cache starts the newest published release; repair
the launcher when the install it names is gone; re-point the coding agent's
registration when it names anything but the launcher; and refresh the
/sessionist-connect skill when it changed. Coding-agent sessions already open
keep their reader until they start again.

  --now   restart even while a session is recording; what arrives during the
          restart is lost

A global install (npm i -g sessionist) gets new code from
\`npm i -g sessionist@latest\`; run this afterwards. That includes a move to a
new Node version. This command never switches a working service to a different
install: \`sessionist setup\`, run from the install you want, does that.`;

/** How long to wait for the restarted sink to answer; from the npx cache the first start fetches the package. */
const STARTUP_WAIT_MS = 30_000;

interface Step {
  done: boolean;
  detail: string;
}

/** What `update` does to the launcher. It repairs and migrates; it never takes a working launcher away from
 *  the install it names, which is what `setup` is for. */
export type LauncherPlan =
  | { action: "keep"; target: LauncherTarget }
  /** The recorded install is gone, or nothing recorded one and the old unit's install is gone too. */
  | { action: "adopt"; was?: LauncherTarget }
  /** No launcher yet, and the unit names an install that still runs: record that one. */
  | { action: "carry"; target: LauncherTarget }
  /** Nothing is installed; there is nothing for a launcher to serve. */
  | { action: "none" };

export function planLauncher(
  launcher: LauncherState,
  status: Pick<ServiceStatus, "installed" | "shape" | "target">,
  mcpRegistered: boolean,
  own: LauncherTarget,
): LauncherPlan {
  if (launcher.state === "ok") return { action: "keep", target: launcher.launcher.target };
  if (launcher.state === "target-gone") return { action: "adopt", was: launcher.launcher.target };
  if (!status.installed && !mcpRegistered) return { action: "none" };
  const old = status.shape === "legacy" ? status.target : undefined;
  if (old === undefined || missingFromTarget(old) !== undefined) return { action: "adopt" };
  // The same copy of the package, upgraded in place: name it as this release does.
  return sameInstall(old, own) ? { action: "adopt" } : { action: "carry", target: old };
}

async function runningSessions(apiPort: number): Promise<number> {
  try {
    const response = await fetch(`http://127.0.0.1:${String(apiPort)}/api/sessions?status=running&limit=500`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!response.ok) return 0;
    const body = (await response.json()) as { sessions?: unknown[] };
    return Array.isArray(body.sessions) ? body.sessions.length : 0;
  } catch {
    return 0;
  }
}

function refreshSkill(): Step {
  const root = userSkillsRoot();
  if (!existsSync(join(root, SKILL_NAME, "SKILL.md"))) {
    return { done: true, detail: `/${SKILL_NAME} is not installed; nothing to refresh` };
  }
  try {
    const result = installSkill(root);
    return { done: true, detail: result.changed ? `/${SKILL_NAME} refreshed` : `/${SKILL_NAME} unchanged` };
  } catch (err) {
    return { done: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** Apply the plan; the target is what the launcher runs afterwards, absent when there is no launcher. */
function applyLauncherPlan(plan: LauncherPlan, own: LauncherTarget, dataDir: string, version: string): { step?: Step; target?: LauncherTarget } {
  if (plan.action === "none") return {};
  if (plan.action === "keep") return { target: plan.target };
  const target = plan.action === "carry" ? plan.target : own;
  try {
    const { path } = writeLauncher(target, dataDir, version);
    const detail =
      plan.action === "carry"
        ? `launcher written (${path}) for the install the login service already ran: ${describeTarget(target)}`
        : plan.was !== undefined
          ? `launcher repaired (${path}): ${describeTarget(plan.was)} is gone; now runs ${describeTarget(own)}`
          : `launcher written (${path}): runs ${describeTarget(own)}`;
    return { step: { done: true, detail }, target };
  } catch (err) {
    return { step: { done: false, detail: `could not write the launcher: ${err instanceof Error ? err.message : String(err)}` } };
  }
}

export async function update(argv: string[], jsonOutput: boolean): Promise<void> {
  const config = loadConfig();
  const dataDir = defaultDataDir();
  const version = packageVersion();
  const cli = skillInstallCommand();
  const before = await sinkHealth(config.apiPort);
  const status = serviceStatus();
  const own = ownTarget();
  const fromNpx = own.mode === "npx";

  // Refuse before touching anything: a restart drops whatever arrives while the sink is down.
  if (status.installed && before !== undefined && !argv.includes("--now")) {
    const running = await runningSessions(config.apiPort);
    if (running > 0) {
      const message = refusalMessage(running, config.gapMinutes, "run again with --now");
      if (jsonOutput) console.log(JSON.stringify({ refused: true, running, message }));
      else console.log(`! ${message}`);
      process.exitCode = 1;
      return;
    }
  }

  const detection = detect();
  const skill = refreshSkill();

  // The launcher first: the service and the registration below both run it.
  const usesLauncher = process.platform !== "win32" && !needsBuild();
  const launched = usesLauncher
    ? applyLauncherPlan(planLauncher(launcherState(dataDir), status, detection.mcpRegistered, own), own, dataDir, version)
    : {};
  const elsewhere = launched.target !== undefined && !sameInstall(launched.target, own) ? launched.target : undefined;

  let service: Step;
  let after: SinkHealth | undefined = before;
  if (!status.supported) {
    service = { done: true, detail: `no login service on ${status.platform}; stop the sink and start it again yourself` };
  } else if (!status.installed) {
    service = {
      done: true,
      detail:
        before === undefined
          ? `no login service installed; the next \`sessionist\` you start runs ${version}`
          : `no login service installed; the sink running ${before.version} is yours to stop and start again`,
    };
  } else if (launched.step?.done === false) {
    service = { done: false, detail: "not restarted: the launcher it runs could not be written" };
  } else {
    const occupied = findOccupancy(config.otlpPort, config.apiPort, before);
    const result = installTheService({ serviceSupported: true }, occupied, {}, {
      restart: true,
      portFree: () => portHolder(config.apiPort) === undefined,
    });
    if (!result.done) {
      service = { done: false, detail: result.detail };
    } else if (result.action === "deferred") {
      // The port is held by something the supervisor does not own, so nothing was restarted.
      service = { done: false, detail: `${result.detail}; then run this again` };
    } else {
      after = await waitForSink(config.apiPort, STARTUP_WAIT_MS);
      const was = before?.version ?? "not running";
      if (after === undefined) {
        service = { done: false, detail: `restarted, but the sink has not answered yet; check ${serviceLogPath()}` };
      } else if (compareVersions(after.version, version) < 0) {
        // Never report success for a restart that left an older sink than the command that asked for it.
        const why =
          elsewhere !== undefined
            ? `the launcher runs ${describeTarget(elsewhere)}, not this install; \`${cli} setup\` switches to this one`
            : `check ${serviceLogPath()}`;
        service = { done: false, detail: `sink restarted on ${after.version}, older than this command (${version}): ${why}` };
      } else {
        service = { done: true, detail: `sink restarted: ${was} → ${after.version}` };
      }
    }
  }

  // The registration only when one exists: attaching a coding agent for the first time is `setup`.
  let mcp: Step;
  if (!detection.claudeCli) {
    mcp = { done: true, detail: "claude CLI not found, so the coding agent's registration was not checked" };
  } else if (!detection.mcpRegistered) {
    mcp = { done: true, detail: `not registered with Claude Code; \`${cli} setup\` attaches it` };
  } else if (!usesLauncher) {
    mcp = { done: true, detail: `registered with Claude Code${detection.mcpCommand !== undefined ? `: ${detection.mcpCommand}` : ""}` };
  } else {
    mcp = registerMcp(detection, dataDir);
  }

  const steps = [launched.step, service, mcp, skill].filter((s): s is Step => s !== undefined);
  const failed = steps.some((s) => !s.done);

  if (jsonOutput) {
    console.log(
      JSON.stringify({
        version,
        fromNpx,
        sinkBefore: before?.version ?? null,
        sinkAfter: after?.version ?? null,
        launcher: launched.step ?? null,
        launcherRuns: launched.target !== undefined ? describeTarget(launched.target) : null,
        service,
        mcp,
        skill,
      }),
    );
    if (failed) process.exitCode = 1;
    return;
  }

  for (const step of steps) console.log(`${step.done ? "✓" : "!"} ${step.detail}`);
  if (elsewhere !== undefined && service.done) {
    console.log(`  the launcher runs ${describeTarget(elsewhere)}, not this install; \`${cli} setup\` switches to this one`);
  }
  console.log("  coding-agent sessions already open keep their reader until they start again");
  if (!fromNpx) {
    console.log("  not run from the npx cache, so this restarts the code already on disk; a global install");
    console.log("  gets new code with `npm i -g sessionist@latest`, then this again");
  }
  if (failed) process.exitCode = 1;
}
