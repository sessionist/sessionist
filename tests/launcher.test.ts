// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The launcher is the one file the login service and the coding agent both run, so it is tested as what it
// is: the generated script is executed by a real /bin/sh against install trees built in a temp directory.

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { planLauncher } from "../src/cli/update.js";
import { nodeFloorMessage, nodeIsSupported } from "../src/cli/node-floor.js";
import {
  FALLBACK_ENV,
  LAUNCHER_EXIT_NOT_FOUND,
  canonicalDataDir,
  launcherPath,
  launcherState,
  missingFromTarget,
  parseLauncher,
  renderLauncher,
  sameInstall,
  writeLauncher,
  type LauncherState,
  type LauncherTarget,
} from "../src/install/launcher.js";

const posix = process.platform !== "win32";

let dir: string;
let dataDir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "sessionist-launcher-")));
  dataDir = join(dir, "store");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** An executable that reports how it was started: its name, its arguments one per line, and the two
 *  variables the launcher sets. Stands in for node, for npx and for a `sessionist` on PATH. */
function fakeProgram(path: string, name: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    `#!/bin/sh\necho "ran=${name}"\nfor a in "$@"; do echo "arg=$a"; done\necho "data=$SESSIONIST_DATA_DIR"\necho "fallback=\${${FALLBACK_ENV}:-}"\necho "path=$PATH"\n`,
  );
  chmodSync(path, 0o755);
  return path;
}

function fixedInstall(name: string): { mode: "fixed"; node: string; entry: string } {
  const node = fakeProgram(join(dir, name, "bin", "node"), `${name}-node`);
  const entry = join(dir, name, "lib", "node_modules", "sessionist", "dist", "bin.js");
  mkdirSync(dirname(entry), { recursive: true });
  writeFileSync(entry, "");
  return { mode: "fixed", node, entry };
}

/** Run the launcher as a supervisor would: by the shell, with only the PATH given here. */
function run(args: string[], path = "/usr/bin:/bin", extraEnv: Record<string, string> = {}): { status: number | null; out: string; err: string } {
  const result = spawnSync("/bin/sh", [launcherPath(dataDir), ...args], {
    encoding: "utf8",
    timeout: 20_000,
    env: { PATH: path, ...extraEnv },
  });
  return { status: result.status, out: result.stdout ?? "", err: result.stderr ?? "" };
}

describe("the launcher as a file", () => {
  it("reads back exactly what was written, through quotes and spaces", () => {
    const targets: LauncherTarget[] = [
      { mode: "fixed", node: "/opt/homebrew/bin/node", entry: "/opt/lib/node_modules/sessionist/dist/bin.js" },
      { mode: "fixed", node: "/a b/it's here/node", nodeAlt: "/Cellar/node/25.1.0/bin/node", entry: "/x y/dist/bin.js" },
      { mode: "npx", npx: "/opt/homebrew/bin/npx" },
    ];
    for (const target of targets) {
      expect(parseLauncher(renderLauncher(target, "/home/o'neil/.sessionist", "0.2.0"))).toEqual({
        target,
        dataDir: "/home/o'neil/.sessionist",
      });
    }
  });

  it("is not read when it is some other file, or a format from a newer release", () => {
    expect(parseLauncher("#!/bin/sh\nexec node cli.js\n")).toBeUndefined();
    const newer = renderLauncher({ mode: "npx", npx: "/x/npx" }, "/d", "9.0.0").replace("FORMAT='1'", "FORMAT='2'");
    expect(parseLauncher(newer)).toBeUndefined();
    expect(() => renderLauncher({ mode: "npx", npx: "/x\n/npx" }, "/d", "0.2.0")).toThrow(/line break/);
  });

  it("is written whole or not at all, executable, and left alone when nothing changed", () => {
    const target = fixedInstall("a");
    const first = writeLauncher(target, dataDir, "0.2.0");
    expect(first.changed).toBe(true);
    expect(first.path).toBe(launcherPath(dataDir));
    if (posix) expect(statSync(first.path).mode & 0o111).not.toBe(0);
    expect(writeLauncher(target, dataDir, "0.2.0").changed).toBe(false);
    // No temp file is left beside it.
    expect(readFileSync(first.path, "utf8")).toContain("#!/bin/sh");
    expect(existsSync(`${first.path}.${String(process.pid)}.tmp`)).toBe(false);
  });

  it("names its store the same way through a symlink, and before the store exists", () => {
    const real = join(dir, "real-store");
    const link = join(dir, "linked-store");
    expect(canonicalDataDir(real)).toBe(real);
    mkdirSync(real);
    if (posix) {
      symlinkSync(real, link);
      expect(canonicalDataDir(link)).toBe(real);
      expect(canonicalDataDir(join(link, "not-yet"))).toBe(join(real, "not-yet"));
    }
  });

  it("says which state it is in", () => {
    expect(launcherState(dataDir).state).toBe("absent");
    const target = fixedInstall("a");
    writeLauncher(target, dataDir, "0.2.0");
    expect(launcherState(dataDir).state).toBe("ok");
    rmSync(target.entry);
    const gone = launcherState(dataDir);
    expect(gone.state).toBe("target-gone");
    if (gone.state === "target-gone") expect(gone.missing).toBe(target.entry);
    writeFileSync(launcherPath(dataDir), "not ours\n");
    expect(launcherState(dataDir).state).toBe("unreadable");
  });

  it("treats two spellings of one install as the same, and the package runner as one install", () => {
    const a = fixedInstall("a");
    expect(sameInstall(a, { ...a, node: "/another/spelling/of/node" })).toBe(true);
    expect(sameInstall(a, fixedInstall("b"))).toBe(false);
    expect(sameInstall({ mode: "npx", npx: "/x/npx" }, { mode: "npx", npx: "/y/npx" })).toBe(true);
    expect(sameInstall(a, { mode: "npx", npx: "/x/npx" })).toBe(false);
    expect(missingFromTarget(a)).toBeUndefined();
  });
});

describe.runIf(posix)("the launcher run by a shell", () => {
  it("starts the recorded install with the arguments it was given and the store it lives in", () => {
    const target = fixedInstall("a");
    writeLauncher(target, dataDir, "0.2.0");
    const result = run(["serve", "--json", "two words"]);
    expect(result.status).toBe(0);
    expect(result.out).toContain("ran=a-node");
    expect(result.out).toContain(`arg=${target.entry}\narg=serve\narg=--json\narg=two words\n`);
    expect(result.out).toContain(`data=${dataDir}`);
    // Started as recorded, not as a last resort.
    expect(result.out).toContain("fallback=\n");
  });

  it("works from a path with a space and an apostrophe in it", () => {
    const target = fixedInstall("o'neil's node");
    writeLauncher(target, dataDir, "0.2.0");
    const result = run(["mcp"]);
    expect(result.status).toBe(0);
    expect(result.out).toContain(`arg=${target.entry}`);
  });

  it("uses the second name for node when the first is gone", () => {
    // The PATH symlink went away with a version manager's per-shell directory; the binary is still there.
    const target = fixedInstall("a");
    const alt = fakeProgram(join(dir, "resolved", "bin", "node"), "resolved-node");
    writeLauncher({ ...target, node: join(dir, "vanished", "node"), nodeAlt: alt }, dataDir, "0.2.0");
    expect(run(["serve"]).out).toContain("ran=resolved-node");
  });

  it("gives the package runner a PATH that holds its own directory, since it needs node beside it", () => {
    const npx = fakeProgram(join(dir, "runner", "bin", "npx"), "npx");
    writeLauncher({ mode: "npx", npx }, dataDir, "0.2.0");
    const result = run(["serve"], "/usr/bin:/bin");
    expect(result.out).toContain("ran=npx");
    expect(result.out).toContain("arg=-y\narg=sessionist\narg=serve\n");
    expect(result.out).toContain(`path=${join(dir, "runner", "bin")}:/usr/bin:/bin`);
  });

  it("falls back to the caller's PATH when the recorded install is gone, and marks the copy it starts", () => {
    // Node moved: the old tree was deleted and the package installed in a new one. A coding agent
    // started from a shell has the new one on its PATH.
    const old = fixedInstall("old");
    writeLauncher(old, dataDir, "0.2.0");
    rmSync(join(dir, "old"), { recursive: true });
    const newBin = join(dir, "new", "bin");
    fakeProgram(join(newBin, "sessionist"), "new-sessionist");
    const result = run(["mcp"], `${newBin}:/usr/bin:/bin`);
    expect(result.status).toBe(0);
    expect(result.out).toContain("ran=new-sessionist");
    expect(result.out).toContain("arg=mcp");
    expect(result.out).toContain("fallback=1");
    expect(result.out).toContain(`data=${dataDir}`);
  });

  it("falls back to a package runner on PATH when it recorded one, never to a different kind of install", () => {
    writeLauncher({ mode: "npx", npx: join(dir, "gone", "npx") }, dataDir, "0.2.0");
    const bin = join(dir, "path", "bin");
    fakeProgram(join(bin, "sessionist"), "wrong-kind");
    fakeProgram(join(bin, "npx"), "path-npx");
    const result = run(["serve"], `${bin}:/usr/bin:/bin`);
    expect(result.out).toContain("ran=path-npx");
    expect(result.out).toContain("arg=-y\narg=sessionist\narg=serve\n");
  });

  it("says what is missing and what to run when nothing can be started, and fails", () => {
    // What a supervisor sees: no shell PATH, so no fallback. The log must say what to do.
    const old = fixedInstall("old");
    writeLauncher(old, dataDir, "0.2.0");
    rmSync(join(dir, "old"), { recursive: true });
    const result = run(["mcp"]);
    expect(result.status).toBe(LAUNCHER_EXIT_NOT_FOUND);
    expect(result.out).toBe("");
    const lines = result.err.trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(old.entry);
    expect(lines[1]).toContain("sessionist update");
  });

  it("names the node as missing when the package is still there", () => {
    const old = fixedInstall("old");
    writeLauncher(old, dataDir, "0.2.0");
    rmSync(old.node);
    expect(run(["mcp"]).err).toContain(old.node);
  });

  it("waits before failing a `serve`, so a supervisor's retry loop writes two lines a minute, not twelve", () => {
    writeLauncher({ mode: "npx", npx: join(dir, "gone", "npx") }, dataDir, "0.2.0");
    const bin = join(dir, "slow", "bin");
    mkdirSync(bin, { recursive: true });
    const slept = join(dir, "slept");
    writeFileSync(join(bin, "sleep"), `#!/bin/sh\necho "$1" > "${slept}"\n`);
    chmodSync(join(bin, "sleep"), 0o755);
    expect(run(["serve"], bin).status).toBe(LAUNCHER_EXIT_NOT_FOUND);
    expect(readFileSync(slept, "utf8").trim()).toBe("60");
    // A reader is waited on by a person, so it fails at once.
    rmSync(slept);
    expect(run(["mcp"], bin).status).toBe(LAUNCHER_EXIT_NOT_FOUND);
    expect(existsSync(slept)).toBe(false);
  });

  it("never loops when its own directory is on PATH", () => {
    // The fallback is tried once: a launcher found by its own fallback must not start itself again.
    const old = fixedInstall("old");
    writeLauncher(old, dataDir, "0.2.0");
    rmSync(join(dir, "old"), { recursive: true });
    chmodSync(launcherPath(dataDir), 0o755);
    const result = run(["mcp"], `${dirname(launcherPath(dataDir))}:/usr/bin:/bin`);
    expect(result.status).toBe(LAUNCHER_EXIT_NOT_FOUND);
  });
});

describe("what `update` does to the launcher", () => {
  const own: LauncherTarget = { mode: "fixed", node: "/new/bin/node", entry: "/new/lib/node_modules/sessionist/dist/bin.js" };
  const absent: LauncherState = { state: "absent", path: "/store/bin/sessionist" };
  const nothing = { installed: false };

  it("leaves a working launcher with the install it names, whoever runs the command", () => {
    // A checkout's `update` must not take over a service that was set up from somewhere else.
    const other: LauncherTarget = { mode: "npx", npx: "/opt/homebrew/bin/npx" };
    const state: LauncherState = { state: "ok", path: absent.path, launcher: { target: other, dataDir: "/store" } };
    expect(planLauncher(state, { installed: true, shape: "launcher", target: other }, true, own)).toEqual({ action: "keep", target: other });
  });

  it("repairs a launcher whose install is gone, with the install that ran the command", () => {
    const was: LauncherTarget = { mode: "fixed", node: "/old/bin/node", entry: "/old/dist/bin.js" };
    const state: LauncherState = { state: "target-gone", path: absent.path, launcher: { target: was, dataDir: "/store" }, missing: was.entry };
    expect(planLauncher(state, { installed: true, shape: "launcher", target: was }, true, own)).toEqual({ action: "adopt", was });
  });

  it("writes none when nothing is installed: attaching for the first time is setup's job", () => {
    expect(planLauncher(absent, nothing, false, own)).toEqual({ action: "none" });
  });

  it("migrating, records the install the old unit ran while that install still runs", () => {
    const old = fixedInstall("old");
    expect(planLauncher(absent, { installed: true, shape: "legacy", target: old }, true, own)).toEqual({ action: "carry", target: old });
    const npx: LauncherTarget = { mode: "npx", npx: fakeProgram(join(dir, "runner", "npx"), "npx") };
    expect(planLauncher(absent, { installed: true, shape: "legacy", target: npx }, false, own)).toEqual({ action: "carry", target: npx });
  });

  it("migrating, takes this install when the old unit's is gone, or is this same copy upgraded in place", () => {
    const gone: LauncherTarget = { mode: "fixed", node: join(dir, "nowhere", "node"), entry: join(dir, "nowhere", "cli.js") };
    expect(planLauncher(absent, { installed: true, shape: "legacy", target: gone }, true, own)).toEqual({ action: "adopt" });
    // The old unit named dist/cli.js; this release names dist/bin.js in the same directory.
    const here = fixedInstall("here");
    const before: LauncherTarget = { ...here, entry: join(dirname(here.entry), "cli.js") };
    writeFileSync(before.entry, "");
    expect(planLauncher(absent, { installed: true, shape: "legacy", target: before }, true, here)).toEqual({ action: "adopt" });
  });

  it("recreates a launcher that registrations name but that is no longer there", () => {
    // The store was deleted or restored without its bin directory.
    expect(planLauncher(absent, { installed: true, shape: "launcher" }, true, own)).toEqual({ action: "adopt" });
    expect(planLauncher(absent, nothing, true, own)).toEqual({ action: "adopt" });
    expect(planLauncher({ state: "unreadable", path: absent.path }, { installed: true, shape: "launcher" }, false, own)).toEqual({ action: "adopt" });
  });
});

describe("which Node can run it", () => {
  it("22.16 and later within 22, and 24 on; never 23, never 20", () => {
    for (const ok of ["22.16.0", "v22.23.5", "24.0.0", "25.1.0", "26.3.1"]) expect(nodeIsSupported(ok)).toBe(true);
    for (const no of ["20.19.6", "22.15.9", "22.14.0", "23.11.0", "18.20.0", "nonsense"]) expect(nodeIsSupported(no)).toBe(false);
  });

  it("says what it found, what it needs, and how an existing install moves", () => {
    const message = nodeFloorMessage("v20.19.6");
    expect(message).toContain("Node 20.19.6");
    expect(message).toContain("22.16");
    expect(message).toContain("sessionist setup");
  });
});
