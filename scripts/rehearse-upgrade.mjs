#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// Rehearses installing, upgrading and moving Sessionist under a real supervisor (launchd, or systemd --user), which no unit test can stand in for.

// It registers the real login service on the real ports in the real home directory, so it refuses to run
// unless SESSIONIST_REHEARSAL=throwaway says the machine can be thrown away. Build first (npm run build).

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.env.SESSIONIST_REHEARSAL !== "throwaway") {
  console.error(
    "This rehearsal installs and removes the real Sessionist login service on this machine.\n" +
      "Run it only where that is safe, with SESSIONIST_REHEARSAL=throwaway.",
  );
  process.exit(2);
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const LABEL = "ai.sessionist.sink";
const UNIT = "sessionist.service";
const API = "http://127.0.0.1:4319";
const HOME = homedir();
const DATA = join(HOME, ".sessionist");
const LAUNCHER = join(DATA, "bin", "sessionist");
const darwin = process.platform === "darwin";
const UNIT_FILE = darwin
  ? join(HOME, "Library", "LaunchAgents", `${LABEL}.plist`)
  : join(HOME, ".config", "systemd", "user", UNIT);
const SYSTEM_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

const work = realpathSync(mkdtempSync(join(tmpdir(), "sessionist-rehearsal-")));
const stubDir = join(work, "stub");
const stubLog = join(work, "claude.log");
let failures = 0;

function log(line) {
  console.log(line);
}

function check(what, ok, detail = "") {
  if (ok) {
    log(`  ok    ${what}`);
  } else {
    failures += 1;
    log(`  FAIL  ${what}${detail === "" ? "" : `\n        ${String(detail).split("\n").join("\n        ")}`}`);
  }
}

function sh(cmd, args, options = {}) {
  const result = spawnSync(cmd, args, { encoding: "utf8", timeout: 180_000, ...options });
  return { status: result.status, out: result.stdout ?? "", err: result.stderr ?? "", both: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

function must(cmd, args, options = {}) {
  const result = sh(cmd, args, options);
  if (result.status !== 0) throw new Error(`${cmd} ${args.join(" ")} exited ${String(result.status)}\n${result.both}`);
  return result;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function health() {
  try {
    const response = await fetch(`${API}/api/health`, { signal: AbortSignal.timeout(1500) });
    return response.ok ? await response.json() : undefined;
  } catch {
    return undefined;
  }
}

async function viewerStatus() {
  try {
    return (await fetch(`${API}/`, { signal: AbortSignal.timeout(1500) })).status;
  } catch {
    return 0;
  }
}

/** Poll until the sink answers and the answer satisfies `want`; the last answer either way. */
async function waitFor(want, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await health();
    if (last !== undefined && want(last)) return last;
    await sleep(500);
  }
  return last;
}

/** Poll the service log until it contains `text`. */
async function waitForLog(text, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (serviceLog().includes(text)) return true;
    await sleep(1_000);
  }
  return serviceLog().includes(text);
}

/** A `claude` that records what was registered, so the registration can be read back. */
function writeClaudeStub() {
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(stubLog, "");
  writeFileSync(
    join(stubDir, "claude"),
    `#!/bin/sh
echo "$@" >> "${stubLog}"
STATE="${stubLog}.added"
case "$1 $2" in
  "mcp get") if [ -f "$STATE" ]; then cat "$STATE"; exit 0; fi; exit 1 ;;
  "mcp remove") rm -f "$STATE"; exit 0 ;;
  "mcp add")
    shift 6
    command="$1"
    shift
    printf 'sessionist:\\n  Scope: User config (available in all your projects)\\n  Type: stdio\\n  Command: %s\\n  Args: %s\\n' "$command" "$*" > "$STATE"
    exit 0 ;;
esac
exit 0
`,
  );
  chmodSync(join(stubDir, "claude"), 0o755);
}

function registration() {
  try {
    const text = readFileSync(`${stubLog}.added`, "utf8");
    const field = (name) => new RegExp(`^\\s*${name}:[ \\t]*(.*)$`, "m").exec(text)?.[1]?.trim() ?? "";
    return `${field("Command")} ${field("Args")}`.trim();
  } catch {
    return undefined;
  }
}

/** Unpack the built package, give it another version, and pack it again: the next release, for rehearsal. */
function packVersion(version) {
  const stage = join(work, `stage-${version}`);
  mkdirSync(stage, { recursive: true });
  const original = must("npm", ["pack", ROOT, "--pack-destination", stage]).out.trim().split("\n").pop();
  must("tar", ["-xzf", join(stage, original), "-C", stage]);
  const manifest = join(stage, "package", "package.json");
  const pkg = JSON.parse(readFileSync(manifest, "utf8"));
  pkg.version = version;
  writeFileSync(manifest, `${JSON.stringify(pkg, null, 2)}\n`);
  const packed = must("npm", ["pack", join(stage, "package"), "--pack-destination", stage]).out.trim().split("\n").pop();
  return join(stage, packed);
}

/** One install as a person would have it: its own node directory on PATH, and the package installed
 *  globally under its own prefix. Deleting both is what moving to a new Node version does. */
function makeTree(name, tarball) {
  const prefix = join(work, name);
  const nodeDir = join(work, `${name}-node`, "bin");
  mkdirSync(nodeDir, { recursive: true });
  symlinkSync(process.execPath, join(nodeDir, "node"));
  must("npm", ["install", "-g", "--prefix", prefix, tarball]);
  const entry = join(prefix, "lib", "node_modules", "sessionist", "dist", "bin.js");
  const path = `${stubDir}:${join(prefix, "bin")}:${nodeDir}:${SYSTEM_PATH}`;
  const env = { ...process.env, HOME, PATH: path };
  delete env.SESSIONIST_DATA_DIR;
  return {
    name,
    prefix,
    nodeDir,
    entry,
    path,
    run: (args) => sh(join(nodeDir, "node"), [entry, ...args], { env }),
    install: (next) => must("npm", ["install", "-g", "--prefix", prefix, next]),
    remove: () => {
      rmSync(prefix, { recursive: true, force: true });
      rmSync(join(work, `${name}-node`), { recursive: true, force: true });
    },
  };
}

/** Run the launcher as a supervisor or a coding agent would, with only the PATH given. */
function launcher(args, path) {
  const env = { HOME, PATH: path };
  for (const key of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return sh("/bin/sh", [LAUNCHER, ...args], { env });
}

function supervisorAvailable() {
  if (darwin) return sh("launchctl", ["print", `gui/${String(userInfo().uid)}`]).status === 0;
  return sh("systemctl", ["--user", "show-environment"]).status === 0;
}

/** What the service wrote: launchd sends it to a file, systemd to the journal. */
function serviceLog() {
  if (!darwin) return sh("journalctl", ["--user", "-u", UNIT, "--no-pager", "-n", "80"]).both;
  try {
    return readFileSync(join(DATA, "service.log"), "utf8");
  } catch {
    return "";
  }
}

function removeEverything(tree) {
  if (tree !== undefined && existsSync(tree.entry)) tree.run(["service", "uninstall"]);
  if (darwin) sh("launchctl", ["bootout", `gui/${String(userInfo().uid)}/${LABEL}`]);
  else sh("systemctl", ["--user", "disable", "--now", UNIT]);
  rmSync(UNIT_FILE, { force: true });
  if (!darwin) sh("systemctl", ["--user", "daemon-reload"]);
}

/** The unit as releases before the launcher wrote it: an install named directly, and no marker variable. */
function writeLegacyUnit(tree) {
  const node = join(tree.nodeDir, "node");
  const script = join(dirname(tree.entry), "cli.js");
  mkdirSync(dirname(UNIT_FILE), { recursive: true });
  if (darwin) {
    writeFileSync(
      UNIT_FILE,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node}</string>
    <string>${script}</string>
    <string>serve</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>StandardOutPath</key>
  <string>${join(DATA, "service.log")}</string>
  <key>StandardErrorPath</key>
  <string>${join(DATA, "service.log")}</string>
</dict>
</plist>
`,
    );
    must("launchctl", ["bootstrap", `gui/${String(userInfo().uid)}`, UNIT_FILE]);
  } else {
    writeFileSync(
      UNIT_FILE,
      `[Unit]
Description=Sessionist (local OpenTelemetry sink)

[Service]
ExecStart="${node}" "${script}" "serve"
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`,
    );
    must("systemctl", ["--user", "daemon-reload"]);
    must("systemctl", ["--user", "enable", "--now", UNIT]);
  }
  return `${node} ${script}`;
}

async function main() {
  log(`rehearsing on ${process.platform}, node ${process.version}, in ${work}`);
  if (!existsSync(join(ROOT, "dist", "bin.js")) || !existsSync(join(ROOT, "dist", "player", "index.html"))) {
    throw new Error("the repository is not built; run `npm run build` first");
  }
  if (!supervisorAvailable()) {
    throw new Error(`no ${darwin ? "launchd gui domain" : "systemd user manager"} for this user; this machine cannot rehearse`);
  }
  if ((await health()) !== undefined) throw new Error("something already answers on port 4319; this machine is not a clean one");
  if (existsSync(UNIT_FILE) || existsSync(LAUNCHER)) throw new Error("Sessionist is already set up here; this machine is not a clean one");

  writeClaudeStub();
  const v1 = packVersion("90.0.1");
  const v2 = packVersion("90.0.2");
  const v3 = packVersion("90.0.3");
  const expectedRegistration = `/bin/sh ${LAUNCHER} mcp`;
  let current;

  try {
    log("\n1. Fresh setup");
    const a = makeTree("a", v1);
    current = a;
    const setup = a.run(["setup"]);
    check("setup exits 0", setup.status === 0, setup.both);
    let h = await waitFor((x) => x.version === "90.0.1", 30_000);
    check("the sink answers on the installed version", h?.version === "90.0.1", JSON.stringify(h));
    check("the sink says the supervisor started it", h?.service === LABEL, JSON.stringify(h));
    check("the sink reports no install problem", h?.install === undefined, JSON.stringify(h?.install));
    const unitAtSetup = readFileSync(UNIT_FILE, "utf8");
    check("the unit runs the launcher", unitAtSetup.includes(LAUNCHER));
    check("the unit names nothing inside the install", !unitAtSetup.includes(a.prefix) && !unitAtSetup.includes(a.nodeDir));
    check("the reader is registered as the launcher", registration() === expectedRegistration, String(registration()));
    check("the viewer answers", (await viewerStatus()) === 200);
    const viaLauncher = launcher(["--version"], SYSTEM_PATH);
    check("the launcher starts the install with no PATH to help it", viaLauncher.out.trim() === "90.0.1", viaLauncher.both);
    const again = a.run(["setup"]);
    check("setup again changes nothing and exits 0", again.status === 0 && readFileSync(UNIT_FILE, "utf8") === unitAtSetup, again.both);
    check("setup again leaves the running sink alone", (await health())?.pid === h?.pid);

    log("\n2. Upgrade in place");
    const pidBefore = (await health())?.pid;
    a.install(v2);
    const update = a.run(["update", "--now"]);
    check("update exits 0", update.status === 0, update.both);
    h = await waitFor((x) => x.version === "90.0.2", 40_000);
    check("the sink restarted on the new version", h?.version === "90.0.2" && h?.pid !== pidBefore, JSON.stringify(h));
    check("the unit is byte-identical", readFileSync(UNIT_FILE, "utf8") === unitAtSetup);
    check("the registration is unchanged", registration() === expectedRegistration, String(registration()));

    log("\n3. Node moves and the old tree is deleted");
    const b = makeTree("b", v2);
    a.remove();
    current = b;
    check("the viewer of the running sink still answers", (await viewerStatus()) === 200);
    h = await waitFor((x) => x.install?.problem === "missing-command", 90_000);
    check("the running sink reports that its install is gone", h?.install?.problem === "missing-command", JSON.stringify(h));
    const broken = launcher(["--version"], SYSTEM_PATH);
    check("the launcher fails loudly with the command to run", broken.status === 127 && broken.err.includes("sessionist update"), broken.both);
    const repaired = b.run(["update", "--now"]);
    check("update from the new install exits 0", repaired.status === 0, repaired.both);
    check("update says it repaired the launcher", repaired.out.includes("launcher repaired"), repaired.both);
    h = await waitFor((x) => x.version === "90.0.2" && x.install === undefined, 40_000);
    check("the sink is back, with no install problem", h?.version === "90.0.2" && h?.install === undefined, JSON.stringify(h));
    check("the unit is still byte-identical", readFileSync(UNIT_FILE, "utf8") === unitAtSetup);
    check("the registration is still unchanged", registration() === expectedRegistration, String(registration()));

    log("\n4. Node moves again, the sink crashes before anyone runs a command");
    const c = makeTree("c", v2);
    b.remove();
    current = c;
    const crashed = (await health())?.pid;
    if (crashed !== undefined) process.kill(crashed, "SIGKILL");
    await sleep(5_000);
    check("nothing answers while the launcher's install is gone", (await health()) === undefined);
    // The supervisor waits before it retries, so the failing launcher's sentence arrives a few seconds
    // after the crash; poll for it instead of reading the log once.
    const said = await waitForLog("sessionist update", 60_000);
    check("the service log says what to run", said, serviceLog().slice(-400));
    // A coding agent started from a shell has the new install on its PATH: its reader starts through the
    // launcher's fallback and repairs the launcher. Any command stands in for the reader here.
    const healed = launcher(["list"], c.path);
    check("a command started through the fallback runs from the new install", healed.status === 0, healed.both);
    check("and says it repaired the launcher", healed.err.includes("the launcher now runs"), healed.both);
    check("which now starts with no PATH to help it", launcher(["--version"], SYSTEM_PATH).out.trim() === "90.0.2");
    h = await waitFor((x) => x.version === "90.0.2", 150_000);
    check("the service comes back by itself once the launcher is repaired", h?.version === "90.0.2", JSON.stringify(h));

    log("\n5. A newer install beside one that still works");
    const d = makeTree("d", v3);
    const refused = d.run(["update", "--now"]);
    check("update does not claim success for a restart that left the older sink", refused.status !== 0, refused.both);
    check("and names setup as the way to switch", refused.out.includes("setup"), refused.both);
    h = await waitFor((x) => x.version === "90.0.2", 40_000);
    check("the service still runs the install it was set up from", h?.version === "90.0.2", JSON.stringify(h));
    const switched = d.run(["setup"]);
    check("setup from the newer install exits 0", switched.status === 0, switched.both);
    h = await waitFor((x) => x.version === "90.0.3", 40_000);
    check("and the service now runs it", h?.version === "90.0.3", JSON.stringify(h));
    check("with the unit still byte-identical", readFileSync(UNIT_FILE, "utf8") === unitAtSetup);
    c.remove();
    current = d;

    log("\n6. Migration from a unit written before the launcher");
    removeEverything(d);
    rmSync(join(DATA, "bin"), { recursive: true, force: true });
    await sleep(3_000);
    const legacyCommand = writeLegacyUnit(d);
    must(join(stubDir, "claude"), ["mcp", "add", "sessionist", "-s", "user", "--", ...`${legacyCommand} mcp`.split(" ")]);
    h = await waitFor((x) => x.version === "90.0.3", 40_000);
    check("the old-shape service is running", h?.version === "90.0.3" && h?.service === undefined, JSON.stringify(h));
    check("and reports that it needs migrating", h?.install?.problem === "needs-migration", JSON.stringify(h?.install));
    const oldPid = h?.pid;
    const migrated = d.run(["update", "--now"]);
    check("update exits 0", migrated.status === 0, migrated.both);
    h = await waitFor((x) => x.service === LABEL, 40_000);
    check("the service was replaced, and now says the supervisor started it", h?.service === LABEL && h?.pid !== oldPid, JSON.stringify(h));
    check("the unit runs the launcher", readFileSync(UNIT_FILE, "utf8").includes(LAUNCHER));
    check("the registration was re-pointed at the launcher", registration() === expectedRegistration, String(registration()));
    check("no install problem remains", h?.install === undefined, JSON.stringify(h?.install));

    log("\n7. A Node too old to run it");
    const old = sh("npx", ["-y", "node@20", d.entry, "--version"], { env: { ...process.env, PATH: `${d.nodeDir}:${process.env.PATH ?? SYSTEM_PATH}` } });
    check("exits non-zero", old.status !== 0, old.both);
    check("with one sentence, not a stack trace", old.err.includes("needs Node 22.16") && !old.err.includes("    at "), old.both);
  } finally {
    log("\nCleaning up");
    removeEverything(current);
    rmSync(join(DATA, "bin"), { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  }

  log(failures === 0 ? "\nRehearsal passed." : `\nRehearsal FAILED: ${String(failures)} check(s).`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(`\nRehearsal aborted: ${err instanceof Error ? err.message : String(err)}`);
  try {
    removeEverything(undefined);
    rmSync(work, { recursive: true, force: true });
  } catch {
    // nothing more to do
  }
  process.exit(1);
});
