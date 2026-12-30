// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// Attach a reader: register the MCP server with Claude Code and install the shipped skill; ~/.claude.json is written only through the claude CLI, and no failure here blocks capture.

import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { delimiter, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultDataDir } from "../config.js";
import { installSkill, userSkillsRoot, SKILL_NAME } from "../cli/skill.js";
import type { SinkHealth } from "../cli/service.js";
import { packageVersion } from "../cli/version.js";
import {
  FALLBACK_ENV,
  canonicalDataDir,
  describeTarget,
  launcherPath,
  launcherState,
  sameInstall,
  writeLauncher,
  type LauncherTarget,
} from "../install/launcher.js";
import { MCP_SERVER_NAME, detect, probeMcp, type Detection } from "./detect.js";
import { ensureService, serviceDataDir, serviceFile, type EnsureOptions, type EnsureResult, type ServiceEnv } from "../service/install.js";
import { describeHolder, portHolder, type PortHolder } from "../service/ports.js";
import { SERVICE_ENV, SERVICE_LABEL, type ServiceCommand } from "../service/templates.js";

const ADD_TIMEOUT_MS = 20_000;

/** Something already holds a sink port: which port, who, and whether it is one of ours. `self` is this very
 *  process, serving in the foreground while setup runs; `service` is the label a sink reports when the
 *  supervisor started it. */
export interface Occupancy {
  port: number;
  key: "otlpPort" | "apiPort";
  holder?: PortHolder;
  sink: boolean;
  self?: boolean;
  service?: string;
}

/** A sink answering on the API port counts as ours; otherwise whoever listens on either port is a stranger. */
export function findOccupancy(
  otlpPort: number,
  apiPort: number,
  health: SinkHealth | undefined,
  holder: (port: number) => PortHolder | undefined = portHolder,
): Occupancy | false {
  if (health !== undefined) {
    const occupancy: Occupancy = { port: apiPort, key: "apiPort", sink: true };
    const found = holder(apiPort) ?? (health.pid !== undefined ? { pid: health.pid } : undefined);
    if (found !== undefined) occupancy.holder = found;
    if (health.service !== undefined) occupancy.service = health.service;
    return occupancy;
  }
  for (const [port, key] of [
    [otlpPort, "otlpPort"],
    [apiPort, "apiPort"],
  ] as const) {
    const found = holder(port);
    if (found !== undefined) return { port, key, holder: found, sink: false };
  }
  return false;
}

/** What the user is told when the service was registered but not started, and what happens next. */
export function occupancyDetail(occupied: Occupancy, cli: string): string {
  if (occupied.self === true) {
    return `this process holds the ports, so the service is registered but not started; it takes over at your next login, or stop this and run \`${cli} service install\``;
  }
  const who = describeHolder(occupied.port, occupied.holder);
  if (occupied.sink) {
    return `${who}, a Sessionist sink the login service did not start, so the service is registered but not started. Nothing records after that process exits until your next login; to hand over now, stop it and run \`${cli} service install\``;
  }
  return `${who}, which is not a Sessionist sink, so the service is registered but not started: it could not bind. Free the port, or run \`${cli} config set ${occupied.key} <another port>\`, then \`${cli} service install\``;
}

/** What a registration runs. Everywhere a shell exists that is the launcher, by a path that never changes, so
 *  no file owned by another program ever names where Sessionist is installed; the shell is named first so the
 *  launcher needs no execute bit. Windows has no login service and keeps naming the install directly. */
export function registeredCommand(subcommand: string, dataDir: string = defaultDataDir()): { command: string; args: string[] } {
  if (process.platform === "win32") return cliInvocation(subcommand);
  return { command: "/bin/sh", args: [launcherPath(canonicalDataDir(dataDir)), subcommand] };
}

/** How a coding agent starts our MCP server. */
export function mcpServerCommand(dataDir: string = defaultDataDir()): { command: string; args: string[] } {
  return registeredCommand("mcp", dataDir);
}

/** This install as a direct command: `<absolute node> <absolute entry> <sub>`, or from the npx cache
 *  `<absolute npx> -y sessionist <sub>`, since a cache path is evicted and is never named. */
export function cliInvocation(subcommand: string): { command: string; args: string[] } {
  const target = ownTarget();
  return target.mode === "fixed"
    ? { command: target.node, args: [target.entry, subcommand] }
    : { command: target.npx, args: ["-y", "sessionist", subcommand] };
}

/** This install as the launcher records it. A fixed install keeps two names for its node: the PATH symlink,
 *  which survives a patch upgrade, and the resolved binary, which survives the symlink going away. */
export function ownTarget(): LauncherTarget {
  const entry = runnableEntry();
  if (entry !== undefined && !entry.includes(`${sep}_npx${sep}`)) {
    const node = stableNodePath();
    const target: LauncherTarget = { mode: "fixed", node, entry };
    if (process.execPath !== node) target.nodeAlt = process.execPath;
    return target;
  }
  return { mode: "npx", npx: findOnPath("npx") ?? "npx" };
}

/** The full command for the login service. The one variable lets the sink say it was started by the
 *  supervisor, which is how a later setup or update knows it may stop and start it. */
export function serviceCommand(dataDir: string = defaultDataDir()): ServiceCommand {
  const { command, args } = registeredCommand("serve", dataDir);
  return { program: command, args, env: { [SERVICE_ENV]: SERVICE_LABEL } };
}

/** process.execPath resolves into a version-pinned Homebrew directory; prefer the PATH symlink when it
 *  points at the same binary. */
export function stableNodePath(): string {
  const onPath = findOnPath("node");
  if (onPath === undefined) return process.execPath;
  try {
    return realpathSync(onPath) === realpathSync(process.execPath) ? onPath : process.execPath;
  } catch {
    return process.execPath;
  }
}

export function findOnPath(name: string): string | undefined {
  const dirs = (process.env["PATH"] ?? "").split(delimiter).filter((d) => d !== "");
  for (const dir of dirs) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  return undefined;
}

/** A script plain `node` can execute: the executable beside this bundle when built, else the one built beside
 *  a source checkout; anchored to this module, never process.argv[1], which is the test runner under vitest.
 *  The executable is the file that checks the Node version, so it is the one to name. */
export function runnableEntry(): string | undefined {
  const self = fileURLToPath(import.meta.url);
  let dist: string;
  if (!self.endsWith(".ts")) {
    dist = dirname(self);
  } else {
    // <root>/src/setup/apply.ts → <root>/dist
    const marker = `${sep}src${sep}`;
    const at = self.lastIndexOf(marker);
    if (at === -1) return undefined;
    dist = join(self.slice(0, at), "dist");
  }
  if (!existsSync(join(dist, "cli.js"))) return undefined;
  const bin = join(dist, "bin.js");
  return existsSync(bin) ? bin : join(dist, "cli.js");
}

/** A source checkout with nothing built cannot name a working command for the MCP server. */
export function needsBuild(): boolean {
  return runnableEntry() === undefined && fileURLToPath(import.meta.url).endsWith(".ts");
}

/** User scope: `claude mcp add` defaults to local, which would register only in the cwd. */
export function mcpAddArgs(dataDir: string = defaultDataDir()): string[] {
  const { command, args } = mcpServerCommand(dataDir);
  return ["mcp", "add", MCP_SERVER_NAME, "-s", "user", "--", command, ...args];
}

/** The command as a user would type it, for printing when we cannot run it. */
export function mcpAddCommand(dataDir: string = defaultDataDir()): string {
  return `claude ${mcpAddArgs(dataDir).join(" ")}`;
}

/** The config block for coding agents that have no CLI to call. */
export function mcpJsonBlock(dataDir: string = defaultDataDir()): string {
  return JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: mcpServerCommand(dataDir) } }, null, 2);
}

export interface StepResult {
  done: boolean;
  detail: string;
}

export interface ApplyResult {
  /** Absent where registrations name the install directly and there is no launcher to write. */
  launcher?: StepResult;
  mcp: StepResult;
  skill: StepResult;
  /** `action` says whether the service was told to start, so the caller knows to wait for it to answer. */
  service: StepResult & { action?: EnsureResult["action"] };
}

/** The registration as `claude mcp get` would print it, for comparing with what is on file. */
export function ourRegistration(dataDir: string = defaultDataDir()): string {
  const { command, args } = mcpServerCommand(dataDir);
  return `${command} ${args.join(" ")}`;
}

function firstLine(text: string | undefined | null, fallback: string): string {
  const line = (text ?? "").trim().split("\n")[0] ?? "";
  return line === "" ? fallback : line;
}

/** Register the reader with Claude Code, or re-point a user-scope registration that runs anything else. The
 *  CLI can only replace by removing first, so a failed add puts the previous registration back: a re-point
 *  must never end with no reader at all. */
export function registerMcp(detection: Detection, dataDir: string = defaultDataDir()): StepResult {
  let replacing: string | undefined;
  if (detection.mcpRegistered) {
    const ours = needsBuild() ? undefined : ourRegistration(dataDir);
    if (detection.mcpCommand === undefined || ours === undefined || detection.mcpCommand === ours) {
      const as = detection.mcpCommand === undefined ? "" : `: ${detection.mcpCommand}`;
      return { done: true, detail: `already registered with Claude Code as "${MCP_SERVER_NAME}"${as}` };
    }
    if (detection.mcpScope !== "user") {
      // Another scope is a deliberate per-project choice; a user-scope add beside it would make two.
      return {
        done: true,
        detail: `registered with Claude Code at ${detection.mcpScope ?? "unknown"} scope as ${detection.mcpCommand}; left as it is, and it does not follow this install. To make it follow, re-add it there as: ${ours}`,
      };
    }
    // Registered as anything but the launcher (an install named directly, or another store): re-point it.
    const remove = spawnSync("claude", ["mcp", "remove", MCP_SERVER_NAME, "-s", "user"], {
      encoding: "utf8",
      timeout: ADD_TIMEOUT_MS,
    });
    if (remove.error !== undefined || remove.status !== 0) {
      const why = remove.error?.message ?? firstLine(remove.stderr, `exit ${String(remove.status)}`);
      return {
        done: false,
        detail: `registered as ${detection.mcpCommand}, which is not ${ours}; could not replace it (${why}); run: claude mcp remove ${MCP_SERVER_NAME} -s user, then ${mcpAddCommand(dataDir)}`,
      };
    }
    replacing = detection.mcpCommand;
  }
  if (needsBuild()) {
    return {
      done: false,
      detail: "nothing runnable to register: this is a source checkout with no build — run `npm run build` first",
    };
  }
  const command = mcpAddCommand(dataDir);
  if (!detection.claudeCli) {
    return { done: false, detail: `claude CLI not found; run: ${command}` };
  }
  const run = spawnSync("claude", mcpAddArgs(dataDir), { encoding: "utf8", timeout: ADD_TIMEOUT_MS });
  if (run.error !== undefined || run.status !== 0) {
    // Never swallow the CLI's own diagnosis; it is the only thing that explains the failure.
    const why = run.error !== undefined ? `could not run the claude CLI (${run.error.message})` : `claude mcp add failed (${firstLine(run.stderr, `exit ${String(run.status)}`)})`;
    if (replacing === undefined) return { done: false, detail: `${why}; run: ${command}` };
    const restore = spawnSync("claude", ["mcp", "add", MCP_SERVER_NAME, "-s", "user", "--", ...replacing.split(" ")], {
      encoding: "utf8",
      timeout: ADD_TIMEOUT_MS,
    });
    const restored = restore.error === undefined && restore.status === 0;
    return {
      done: false,
      detail: restored
        ? `${why}; the previous registration (${replacing}) was put back; run: claude mcp remove ${MCP_SERVER_NAME} -s user, then ${command}`
        : `${why}, and the previous registration (${replacing}) could not be put back, so no reader is registered; run: ${command}`,
    };
  }
  // The CLI's word on what it now holds, when it gives one, is the result; ours is only what was asked for.
  const now = probeMcp();
  if (!now.registered || (now.info !== undefined && now.info.command !== ourRegistration(dataDir))) {
    return {
      done: false,
      detail: `claude mcp add reported success, but it now holds ${now.info?.command ?? "no registration"}; run: ${command}`,
    };
  }
  if (replacing !== undefined) {
    return {
      done: true,
      detail: `re-registered with Claude Code as "${MCP_SERVER_NAME}" (user scope): was ${replacing}, now ${ourRegistration(dataDir)}; takes effect at the next coding-agent session`,
    };
  }
  return {
    done: true,
    detail: `registered with Claude Code as "${MCP_SERVER_NAME}" (user scope): ${ourRegistration(dataDir)}`,
  };
}

/** What any command does about a launcher whose install is gone. A copy the launcher itself started, as its
 *  last resort, from the caller's PATH repairs it: nothing else could have, and that copy is by definition the
 *  one that runs now. Every other copy only says so, since a test run or a checkout must never capture the
 *  launcher by being run. Returns the line to print, or undefined when there is nothing to say. */
export function healLauncher(dataDir: string = defaultDataDir(), fallback: boolean = process.env[FALLBACK_ENV] === "1"): string | undefined {
  if (process.platform === "win32") return undefined;
  const state = launcherState(dataDir);
  if (state.state !== "target-gone") return undefined;
  const gone = `the login service and your coding agent run ${state.missing}, which is gone`;
  if (!fallback || needsBuild()) return `${gone}; run \`${skillInstallCommand()} update\` to point them at this install`;
  try {
    const own = ownTarget();
    writeLauncher(own, dataDir, packageVersion());
    return `${gone}; the launcher now runs ${describeTarget(own)}. Run \`${skillInstallCommand()} update\` to restart the sink on it`;
  } catch (err) {
    return `${gone}, and the launcher could not be rewritten (${err instanceof Error ? err.message : String(err)}); run \`${skillInstallCommand()} update\``;
  }
}

/** Point the launcher at this install, saying what it ran before. `changed` is whether it now starts a
 *  different install than it did, which is what decides whether a running service must be replaced.
 *  Undefined where there is no launcher. */
export function adoptLauncher(dataDir: string = defaultDataDir()): (StepResult & { changed: boolean }) | undefined {
  if (process.platform === "win32") return undefined;
  if (needsBuild()) {
    return { done: false, changed: false, detail: "nothing runnable for the launcher to start; run `npm run build` first" };
  }
  const before = launcherState(dataDir);
  const own = ownTarget();
  const was = before.state === "ok" || before.state === "target-gone" ? before.launcher.target : undefined;
  try {
    const { path, changed } = writeLauncher(own, dataDir, packageVersion());
    if (!changed) return { done: true, changed: false, detail: `launcher already runs this install (${path})` };
    if (was !== undefined && sameInstall(was, own)) {
      return { done: true, changed: false, detail: `launcher refreshed (${path}): runs ${describeTarget(own)}` };
    }
    if (was !== undefined) {
      return {
        done: true,
        changed: true,
        detail: `launcher re-pointed (${path}): was ${describeTarget(was)}, now ${describeTarget(own)}`,
      };
    }
    return { done: true, changed: true, detail: `launcher written (${path}): runs ${describeTarget(own)}` };
  } catch (err) {
    return { done: false, changed: false, detail: `could not write the launcher: ${err instanceof Error ? err.message : String(err)}` };
  }
}

function installTheSkill(skillsRoot: string): StepResult {
  try {
    const result = installSkill(skillsRoot);
    return {
      done: true,
      detail: result.changed ? `installed /${SKILL_NAME} → ${result.path}` : `/${SKILL_NAME} already installed`,
    };
  } catch (err) {
    return { done: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/** Attach this install; safe to call repeatedly. The launcher is written first, since the service and the
 *  reader both run it. A sink the supervisor owns is replaced when its unit changed; a port held by anything
 *  else leaves the service registered but not started, and the detail says who holds it. */
export function applySetup(
  skillsRoot: string = userSkillsRoot(),
  detection: Detection = detect(skillsRoot),
  occupied: Occupancy | false = false,
  serviceEnv: ServiceEnv = {},
): ApplyResult {
  const dataDir = serviceDataDir(serviceEnv);
  const launcher = adoptLauncher(dataDir);
  const result: ApplyResult = {
    mcp: registerMcp(detection, dataDir),
    skill: installTheSkill(skillsRoot),
    // A launcher that now names another install changes what the service runs without changing its unit,
    // so the service's own sink is replaced; otherwise a running one is left alone.
    service: installTheService(detection, occupied, serviceEnv, { restart: launcher?.changed === true }),
  };
  if (launcher === undefined) return result;
  return { launcher: { done: launcher.done, detail: launcher.detail }, ...result };
}

/** What the caller knows about the ports, as the service step needs it: a sink that is not this process may
 *  be the service's own; anything else holding a port means nothing may be started. */
export function listenerOptions(occupied: Occupancy | false): Pick<EnsureOptions, "listener" | "blocked"> {
  if (occupied === false) return {};
  if (!occupied.sink || occupied.self === true) return { blocked: true };
  const listener: NonNullable<EnsureOptions["listener"]> = {};
  if (occupied.holder !== undefined) listener.pid = occupied.holder.pid;
  if (occupied.service !== undefined) listener.service = occupied.service;
  return { listener };
}

export function installTheService(
  detection: Pick<Detection, "serviceSupported">,
  occupied: Occupancy | false,
  serviceEnv: ServiceEnv,
  opts: { restart: boolean; linger?: boolean; portFree?: () => boolean },
): ApplyResult["service"] {
  if (!detection.serviceSupported || serviceFile(serviceEnv) === undefined) {
    const platform = serviceEnv.platform ?? process.platform;
    return { done: true, detail: `starting at login is not available on ${platform}; start the sink yourself` };
  }
  if (needsBuild()) {
    return { done: false, detail: "nothing runnable to register as a service; run `npm run build` first" };
  }
  const result = ensureService({
    ...serviceEnv,
    command: serviceCommand(serviceDataDir(serviceEnv)),
    restart: opts.restart,
    ...(opts.linger !== undefined ? { linger: opts.linger } : {}),
    ...(opts.portFree !== undefined ? { portFree: opts.portFree } : {}),
    ...listenerOptions(occupied),
  });
  const where = result.file !== undefined ? ` (${result.file})` : "";
  if (result.ok && result.action === "deferred" && occupied !== false) {
    return {
      done: true,
      action: result.action,
      detail: `installed, not started${where}: ${occupancyDetail(occupied, skillInstallCommand())}`,
    };
  }
  return { done: result.ok, action: result.action, detail: `${result.message}${where}` };
}

/** The lines to print when setup did not run, so the user can finish by hand. */
export function manualSteps(detection: Detection): string[] {
  const steps: string[] = [];
  if (!detection.mcpRegistered) steps.push(mcpAddCommand());
  if (!detection.skillInstalled) steps.push(`${skillInstallCommand()} skill install`);
  if (detection.serviceSupported && !detection.serviceInstalled) {
    steps.push(`${skillInstallCommand()} service install`);
  }
  return steps;
}

/** How to invoke this install again, for printed instructions: the package runner by its short name, the bare
 *  command when the one on PATH is this install, else this install's node and entry. Never the launcher: a
 *  launcher that points somewhere stale would run the stale copy's command. */
export function skillInstallCommand(): string {
  const target = ownTarget();
  if (target.mode === "npx") return "npx -y sessionist";
  const onPath = findOnPath("sessionist");
  try {
    if (onPath !== undefined && realpathSync(onPath) === realpathSync(target.entry)) return "sessionist";
  } catch {
    // unresolvable: name it in full
  }
  return `${target.node} ${target.entry}`;
}
