// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// Install, remove, inspect, and bring up to date the login service that keeps the sink listening.

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, userInfo } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { defaultDataDir } from "../config.js";
import { ensureDataDir } from "../data-dir.js";
import { launcherState, launcherStateAt, type LauncherState, type LauncherTarget } from "../install/launcher.js";
import type { Capture } from "./ports.js";
import { launchAgentPlist, systemdUnit, SERVICE_LABEL, SYSTEMD_UNIT_NAME, type ServiceCommand } from "./templates.js";

export type RunCommand = (cmd: string, args: string[]) => { status: number | null; error?: unknown };

export interface ServiceEnv {
  platform?: NodeJS.Platform;
  homeDir?: string;
  dataDir?: string;
  runCommand?: RunCommand;
  userId?: number;
  /** Runs a command and returns its stdout, for the questions a supervisor answers in text. */
  capture?: Capture;
  /** The pause between two looks at the supervisor; injected so tests do not wait. */
  sleep?: (ms: number) => void;
}

export interface InstallOptions extends ServiceEnv {
  command: ServiceCommand;
  /** Start it immediately. False when something already holds the ports. */
  activateNow: boolean;
  /** Linux: keep the user service running after the last session ends. */
  linger?: boolean;
  /** Replace a running instance rather than leave it; only read when activating. */
  restart?: boolean;
  /** Whether the sink's port has been released, asked while waiting for a stopped service to be gone. */
  portFree?: () => boolean;
}

export interface ServiceResult {
  ok: boolean;
  skipped?: boolean;
  message: string;
  file?: string;
  /** Written and registered, but not started: it takes over at the next login. */
  deferred?: boolean;
}

/** How long a stopped service gets to be gone before its replacement is loaded; longer than the supervisor's
 *  own exit timeout, so the old process is never still holding the port. */
const GONE_WAIT_MS = 15_000;
const POLL_MS = 250;

function defaultRun(cmd: string, args: string[]): { status: number | null; error?: unknown } {
  const result = spawnSync(cmd, args, { stdio: "ignore", timeout: 20_000 });
  return { status: result.status, error: result.error };
}

const defaultCapture: Capture = (cmd, args) => {
  const result = spawnSync(cmd, args, { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
  return { status: result.error !== undefined ? null : result.status, stdout: result.stdout ?? "" };
};

function defaultSleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Skip an identical write so a re-run does not churn the file or trigger a reload. */
function writeIfChanged(file: string, content: string): boolean {
  try {
    if (readFileSync(file, "utf8") === content) return false;
  } catch {
    // Absent or unreadable: write it.
  }
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
  return true;
}

type ResolvedEnv = Required<Omit<ServiceEnv, "userId">> & { userId: number };

function env(opts: ServiceEnv): ResolvedEnv {
  const home = opts.homeDir ?? homedir();
  return {
    platform: opts.platform ?? process.platform,
    homeDir: home,
    // An injected home keeps everything under it; otherwise the store is wherever the rest of the CLI says.
    dataDir: opts.dataDir ?? (opts.homeDir !== undefined ? join(home, ".sessionist") : defaultDataDir()),
    runCommand: opts.runCommand ?? defaultRun,
    userId: opts.userId ?? userInfo().uid,
    capture: opts.capture ?? defaultCapture,
    sleep: opts.sleep ?? defaultSleep,
  };
}

/** The store the service belongs to under these options. */
export function serviceDataDir(opts: ServiceEnv = {}): string {
  return env(opts).dataDir;
}

/** Where the unit file goes, or undefined on a platform we do not support. */
export function serviceFile(opts: ServiceEnv = {}): string | undefined {
  const e = env(opts);
  if (e.platform === "darwin") return join(e.homeDir, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
  if (e.platform === "linux") return join(e.homeDir, ".config", "systemd", "user", SYSTEMD_UNIT_NAME);
  return undefined;
}

export function serviceLogPath(opts: ServiceEnv = {}): string {
  return join(env(opts).dataDir, "service.log");
}

function unitContent(e: ResolvedEnv, command: ServiceCommand): string {
  return e.platform === "darwin" ? launchAgentPlist(command, join(e.dataDir, "service.log")) : systemdUnit(command);
}

/** Wait for a booted-out job to leave the supervisor and release the port; bounded, and counted in pauses
 *  rather than wall time so an injected pause still ends. */
function waitUntilGone(e: ResolvedEnv, portFree: (() => boolean) | undefined): void {
  const target = `gui/${String(e.userId)}/${SERVICE_LABEL}`;
  for (let waited = 0; waited < GONE_WAIT_MS; waited += POLL_MS) {
    const loaded = e.runCommand("launchctl", ["print", target]).status === 0;
    if (!loaded && (portFree === undefined || portFree())) return;
    e.sleep(POLL_MS);
  }
}

export function installService(opts: InstallOptions): ServiceResult {
  const e = env(opts);
  const file = serviceFile(opts);
  if (file === undefined) {
    return {
      ok: false,
      skipped: true,
      message: `starting at login is not supported on ${e.platform}; start the sink yourself with \`sessionist\``,
    };
  }

  if (e.platform === "darwin") {
    ensureDataDir(e.dataDir, e.homeDir);
    const changed = writeIfChanged(file, unitContent(e, opts.command));
    if (!opts.activateNow) {
      // Registered but not started: something is already holding the ports.
      return {
        ok: true,
        deferred: true,
        file,
        message: changed
          ? "installed; the sink will start at your next login"
          : "already installed; the sink will start at your next login",
      };
    }
    // bootout first so a changed command replaces a loaded one; a not-loaded service makes it a harmless
    // no-op. The supervisor then needs a moment to let go of the job before it will take it again.
    const domain = `gui/${String(e.userId)}`;
    e.runCommand("launchctl", ["bootout", `${domain}/${SERVICE_LABEL}`]);
    waitUntilGone(e, opts.portFree);
    let load = e.runCommand("launchctl", ["bootstrap", domain, file]);
    if (load.status !== 0) {
      e.sleep(1_000);
      load = e.runCommand("launchctl", ["bootstrap", domain, file]);
    }
    if (load.status !== 0) {
      return {
        ok: false,
        file,
        message: `wrote ${file} but launchctl could not load it; run: launchctl bootstrap ${domain} ${file}`,
      };
    }
    return { ok: true, file, message: "installed and started; it will start at login from now on" };
  }

  // linux
  const probe = e.runCommand("systemctl", ["--user", "--version"]);
  if (probe.status !== 0) {
    return {
      ok: false,
      skipped: true,
      message: "systemd user services are not available here (a container, or WSL without systemd)",
    };
  }
  ensureDataDir(e.dataDir, e.homeDir);
  writeIfChanged(file, unitContent(e, opts.command));
  const reload = e.runCommand("systemctl", ["--user", "daemon-reload"]);
  if (reload.status !== 0) return { ok: false, file, message: "could not reload systemd user units" };

  const enableArgs = opts.activateNow
    ? ["--user", "enable", "--now", SYSTEMD_UNIT_NAME]
    : ["--user", "enable", SYSTEMD_UNIT_NAME];
  const enable = e.runCommand("systemctl", enableArgs);
  if (enable.status !== 0) return { ok: false, file, message: `could not enable ${SYSTEMD_UNIT_NAME}` };
  // `enable --now` leaves a running unit running; a changed unit or a new install needs the process replaced.
  if (opts.activateNow && opts.restart === true) {
    const restart = e.runCommand("systemctl", ["--user", "restart", SYSTEMD_UNIT_NAME]);
    if (restart.status !== 0) return { ok: false, file, message: `could not restart ${SYSTEMD_UNIT_NAME}` };
  }

  // A systemd user service stops when the user's last session ends unless lingering is enabled.
  let lingerNote = "";
  if (opts.linger !== false) {
    const linger = e.runCommand("loginctl", ["enable-linger", userInfo().username]);
    lingerNote =
      linger.status === 0
        ? "; lingering enabled, so it keeps running when you log out"
        : "; could not enable lingering, so it will stop when your last session ends (run: loginctl enable-linger $USER)";
  }

  const result: ServiceResult = {
    ok: true,
    file,
    message: opts.activateNow
      ? `installed and started; it will start at login from now on${lingerNote}`
      : `installed; the sink will start at your next login${lingerNote}`,
  };
  if (!opts.activateNow) result.deferred = true;
  return result;
}

/** The sink answering on the API port, as far as the caller could tell who it is. */
export interface Listener {
  pid?: number;
  /** The service label the sink says it was started under; absent from a shell, and from older sinks. */
  service?: string;
}

export interface EnsureOptions extends ServiceEnv {
  command: ServiceCommand;
  /** A sink is answering right now. */
  listener?: Listener;
  /** A port is held by this very process or by something that is not a sink: write the unit, never start it. */
  blocked?: boolean;
  /** Replace a service that is already current and running (an update), rather than leave it (a setup). */
  restart?: boolean;
  linger?: boolean;
  portFree?: () => boolean;
}

export interface EnsureResult extends ServiceResult {
  /** started: nothing was listening. replaced: the service's own process was stopped and started again.
   *  unchanged: already current and running. deferred: written, not started. none: no service here. */
  action: "started" | "replaced" | "unchanged" | "deferred" | "none";
  /** The listener is a sink the supervisor does not own, which is why nothing was started. */
  foreign?: boolean;
}

/** The PID the supervisor has for the job, when it is running and says so. */
export function servicePid(opts: ServiceEnv = {}): number | undefined {
  const e = env(opts);
  if (e.platform === "darwin") {
    const list = e.capture("launchctl", ["list", SERVICE_LABEL]);
    const match = list.status === 0 ? /"PID"\s*=\s*(\d+)\s*;/.exec(list.stdout) : null;
    return match === null ? undefined : Number(match[1]);
  }
  if (e.platform === "linux") {
    const show = e.capture("systemctl", ["--user", "show", "-p", "MainPID", "--value", SYSTEMD_UNIT_NAME]);
    const pid = show.status === 0 ? Number(show.stdout.trim()) : 0;
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  }
  return undefined;
}

/** Whether the listener is the service's own process: it says so itself, or it descends from the PID the
 *  supervisor holds (a package runner puts a shell or two in between). False when that cannot be shown. */
export function listenerIsService(listener: Listener, opts: ServiceEnv = {}): boolean {
  if (listener.service === SERVICE_LABEL) return true;
  if (listener.pid === undefined) return false;
  const job = servicePid(opts);
  if (job === undefined) return false;
  const e = env(opts);
  let pid = listener.pid;
  for (let hop = 0; hop < 8; hop++) {
    if (pid === job) return true;
    const parent = e.capture("ps", ["-o", "ppid=", "-p", String(pid)]);
    const next = parent.status === 0 ? Number(parent.stdout.trim()) : 0;
    if (!Number.isInteger(next) || next <= 1) return false;
    pid = next;
  }
  return false;
}

/** Make the service be what `command` says and, where it is safe, running it. A sink the supervisor owns is
 *  stopped and started again when the unit changed or a restart was asked for; a sink started from a shell is
 *  never fought for the port, so the unit is written and left for the next login. */
export function ensureService(opts: EnsureOptions): EnsureResult {
  const e = env(opts);
  const file = serviceFile(opts);
  if (file === undefined) return { ...installService({ ...opts, activateNow: false }), action: "none" };

  const base = { ...opts, ...(opts.linger !== undefined ? { linger: opts.linger } : {}) };
  if (opts.blocked === true) return { ...installService({ ...base, activateNow: false }), action: "deferred" };

  if (opts.listener !== undefined) {
    if (!listenerIsService(opts.listener, opts)) {
      return { ...installService({ ...base, activateNow: false }), action: "deferred", foreign: true };
    }
    let current: string | undefined;
    try {
      current = readFileSync(file, "utf8");
    } catch {
      current = undefined;
    }
    if (current === unitContent(e, opts.command) && opts.restart !== true) {
      return { ok: true, file, action: "unchanged", message: "already installed and running; it starts at login" };
    }
    const result = installService({ ...base, activateNow: true, restart: true });
    return { ...result, action: result.ok ? "replaced" : "none" };
  }

  const result = installService({ ...base, activateNow: true });
  return { ...result, action: result.ok ? "started" : "none" };
}

/** Start the sink again under the supervisor, running exactly what the loaded unit names. This is the one
 *  restart a sink can ask for itself, since the supervisor does the stopping and the starting; the unit is
 *  never rewritten here. */
export function restartService(opts: ServiceEnv = {}): ServiceResult {
  const e = env(opts);
  const file = serviceFile(opts);
  if (file === undefined) {
    return { ok: false, skipped: true, message: `starting at login is not supported on ${e.platform}` };
  }
  if (!existsSync(file)) {
    return { ok: false, skipped: true, message: "the login service is not installed", file };
  }

  if (e.platform === "darwin") {
    const target = `gui/${String(e.userId)}/${SERVICE_LABEL}`;
    // Restarted in place when loaded; loaded from the file when the supervisor did not have it at all.
    if (e.runCommand("launchctl", ["kickstart", "-k", target]).status === 0) {
      return { ok: true, file, message: "restarted" };
    }
    const load = e.runCommand("launchctl", ["bootstrap", `gui/${String(e.userId)}`, file]);
    if (load.status !== 0) {
      return {
        ok: false,
        file,
        message: `could not start it; run: launchctl bootstrap gui/${String(e.userId)} ${file}`,
      };
    }
    return { ok: true, file, message: "restarted" };
  }

  const restart = e.runCommand("systemctl", ["--user", "restart", SYSTEMD_UNIT_NAME]);
  if (restart.status !== 0) return { ok: false, file, message: `could not restart ${SYSTEMD_UNIT_NAME}` };
  return { ok: true, file, message: "restarted" };
}

export function uninstallService(opts: ServiceEnv = {}): ServiceResult {
  const e = env(opts);
  const file = serviceFile(opts);
  if (file === undefined) {
    return { ok: true, skipped: true, message: `nothing to remove on ${e.platform}` };
  }
  if (!existsSync(file)) {
    return { ok: true, skipped: true, message: "not installed", file };
  }

  if (e.platform === "darwin") {
    e.runCommand("launchctl", ["bootout", `gui/${String(e.userId)}/${SERVICE_LABEL}`]);
  } else {
    e.runCommand("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT_NAME]);
  }
  rmSync(file, { force: true });
  if (e.platform === "linux") e.runCommand("systemctl", ["--user", "daemon-reload"]);
  return { ok: true, file, message: "removed; the sink no longer starts at login" };
}

export interface ServiceStatus {
  supported: boolean;
  platform: NodeJS.Platform;
  installed: boolean;
  file?: string;
  /** The supervisor has it loaded. Separate from whether the port is accepting. */
  loaded?: boolean;
  /** Everything the unit needs to start is still on disk: the launcher's install, or for a unit that names an
   *  install directly, its program and every absolute path among its arguments. */
  commandExists?: boolean;
  /** The first of those paths that is gone, when one is. */
  missing?: string;
  command?: string;
  /** The arguments after the command, as the unit names them. */
  args?: string[];
  /** `launcher`: the unit runs the launcher. `legacy`: it names an install directly, as older releases wrote it. */
  shape?: "launcher" | "legacy";
  /** The install the service ends up running: the launcher's, or the one a legacy unit names. */
  target?: LauncherTarget;
  /** The launcher the unit runs, or this store's when the unit runs none. */
  launcher?: LauncherState;
  logPath?: string;
  logBytes?: number;
}

/** The launcher a unit runs, recognised by shape: a shell, then a file named as the launcher is. */
function unitLauncherPath(words: readonly string[]): string | undefined {
  const [program, script] = words;
  if (program === undefined || script === undefined || basename(program) !== "sh") return undefined;
  return isAbsolute(script) && script.endsWith(join("bin", "sessionist")) ? script : undefined;
}

/** The install a unit written before the launcher names: a package runner, or a node and a script. */
export function legacyTarget(words: readonly string[]): LauncherTarget | undefined {
  const [program] = words;
  if (program === undefined) return undefined;
  if (basename(program) === "npx") return { mode: "npx", npx: program };
  const entry = words.slice(1).find((w) => isAbsolute(w) && w.endsWith(".js"));
  return entry === undefined ? undefined : { mode: "fixed", node: program, entry };
}

export function serviceStatus(opts: ServiceEnv = {}): ServiceStatus {
  const e = env(opts);
  const file = serviceFile(opts);
  if (file === undefined) return { supported: false, platform: e.platform, installed: false };

  const status: ServiceStatus = { supported: true, platform: e.platform, installed: existsSync(file), file };
  status.launcher = launcherState(e.dataDir);
  if (!status.installed) return status;

  const content = readFileSync(file, "utf8");
  const words = e.platform === "darwin" ? plistArgs(content) : execStartWords(content);
  const [command, ...args] = words;
  if (command !== undefined) {
    status.command = command;
    status.args = args;
    const launcherFile = unitLauncherPath(words);
    if (launcherFile !== undefined) {
      const launcher = launcherStateAt(launcherFile);
      status.shape = "launcher";
      status.launcher = launcher;
      status.commandExists = launcher.state === "ok";
      if (launcher.state === "ok" || launcher.state === "target-gone") status.target = launcher.launcher.target;
      if (launcher.state === "target-gone") status.missing = launcher.missing;
      else if (launcher.state !== "ok") status.missing = launcher.path;
    } else {
      status.shape = "legacy";
      const target = legacyTarget(words);
      if (target !== undefined) status.target = target;
      // Both the program and the script it runs must still be there; an upgrade that moves either
      // (a new Node version, a reinstall elsewhere) leaves a unit that fails on every retry.
      const gone = [command, ...args.filter((a) => isAbsolute(a))].find((p) => !existsSync(p));
      status.commandExists = gone === undefined;
      if (gone !== undefined) status.missing = gone;
    }
  }

  const probe =
    e.platform === "darwin"
      ? e.runCommand("launchctl", ["print", `gui/${String(e.userId)}/${SERVICE_LABEL}`])
      : e.runCommand("systemctl", ["--user", "is-enabled", SYSTEMD_UNIT_NAME]);
  status.loaded = probe.status === 0;

  const log = serviceLogPath(opts);
  if (existsSync(log)) {
    status.logPath = log;
    status.logBytes = statSync(log).size;
  }
  return status;
}

/** The program and arguments a plist would run. */
function plistArgs(plist: string): string[] {
  const array = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist);
  if (array === null) return [];
  return [...array[1]!.matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => unxml(m[1]!));
}

function unxml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** ExecStart split as systemd splits it: on whitespace, with double-quoted words kept whole and unescaped. */
function execStartWords(unit: string): string[] {
  const line = /^ExecStart=(.*)$/m.exec(unit);
  if (line === null) return [];
  const words: string[] = [];
  for (const m of line[1]!.trim().matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)) {
    words.push((m[1] ?? m[2]!).replace(/\\(.)/g, "$1"));
  }
  return words;
}
