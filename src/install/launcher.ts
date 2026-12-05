// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The one file every registration runs: a generated shell script that records which install to start, and is read back by the same module that writes it.

import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ensureDataDir } from "../data-dir.js";

/** Bumped only when a line an older reader depends on changes meaning. */
export const LAUNCHER_FORMAT = "1";

/** Set by the launcher when its recorded install is gone and it starts whatever the caller's PATH has instead. */
export const FALLBACK_ENV = "SESSIONIST_LAUNCHER_FALLBACK";

/** What the launcher exits with when nothing can be started: the shell's own "command not found". */
export const LAUNCHER_EXIT_NOT_FOUND = 127;

/** How long a failing `serve` waits before exiting, so a supervisor's retry loop writes two lines a minute. */
const SERVE_RETRY_DELAY_S = 60;

export type LauncherTarget =
  | {
      mode: "fixed";
      /** The node to run, preferably a symlink that survives a patch upgrade. */
      node: string;
      /** The same binary by its resolved path, tried when the first is gone. */
      nodeAlt?: string;
      entry: string;
    }
  | { mode: "npx"; npx: string };

export interface Launcher {
  target: LauncherTarget;
  /** The store this launcher belongs to, as written into it. */
  dataDir: string;
}

export function launcherPath(dataDir: string): string {
  return join(dataDir, "bin", "sessionist");
}

/** Symlinks resolved, so two spellings of one store compare equal; resolved from the deepest part that
 *  exists, so the answer is the same before the directory is created as after. */
export function canonicalDataDir(dataDir: string): string {
  const rest: string[] = [];
  let dir = resolve(dataDir);
  for (;;) {
    try {
      return join(realpathSync(dir), ...rest);
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return resolve(dataDir);
      rest.unshift(basename(dir));
      dir = parent;
    }
  }
}

function shellQuote(value: string): string {
  if (/[\n\r]/.test(value)) throw new Error(`a path with a line break cannot be written into the launcher: ${JSON.stringify(value)}`);
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function shellUnquote(quoted: string): string {
  return quoted.replace(/'\\''/g, "'");
}

/** The script. Every recorded value is one `KEY='value'` line; everything below those lines is fixed text. */
export function renderLauncher(target: LauncherTarget, dataDir: string, writtenBy: string): string {
  const fixed = target.mode === "fixed" ? target : undefined;
  const values: [string, string][] = [
    ["FORMAT", LAUNCHER_FORMAT],
    ["MODE", target.mode],
    ["NODE", fixed?.node ?? ""],
    ["NODE_ALT", fixed?.nodeAlt ?? ""],
    ["ENTRY", fixed?.entry ?? ""],
    ["NPX", target.mode === "npx" ? target.npx : ""],
    ["DATA_DIR", dataDir],
  ];
  return `#!/bin/sh
# Sessionist launcher, written by sessionist ${writtenBy.replace(/[^\w.+-]/g, "")}.
# The login service and your coding agent both run this file, so it is the only
# place that names where Sessionist is installed. \`sessionist setup\` and
# \`sessionist update\` rewrite it; edits are overwritten.
${values.map(([key, value]) => `${key}=${shellQuote(value)}`).join("\n")}

SESSIONIST_DATA_DIR="$DATA_DIR"
export SESSIONIST_DATA_DIR

if [ "$MODE" = "fixed" ] && [ -f "$ENTRY" ]; then
  if [ -x "$NODE" ]; then exec "$NODE" "$ENTRY" "$@"; fi
  if [ -n "$NODE_ALT" ] && [ -x "$NODE_ALT" ]; then exec "$NODE_ALT" "$ENTRY" "$@"; fi
fi
if [ "$MODE" = "npx" ] && [ -x "$NPX" ]; then
  PATH="\${NPX%/*}:$PATH"
  export PATH
  exec "$NPX" -y sessionist "$@"
fi

# The recorded install is gone. A caller started from a shell may still have one on its PATH;
# the copy started this way repairs this file.
if [ -z "$${FALLBACK_ENV}" ]; then
  ${FALLBACK_ENV}=1
  export ${FALLBACK_ENV}
  if [ "$MODE" = "npx" ]; then
    if command -v npx >/dev/null 2>&1; then exec npx -y sessionist "$@"; fi
  else
    if command -v sessionist >/dev/null 2>&1; then exec sessionist "$@"; fi
  fi
fi

if [ "$MODE" = "npx" ]; then MISSING="$NPX"
elif [ ! -f "$ENTRY" ]; then MISSING="$ENTRY"
else MISSING="$NODE"
fi
echo "sessionist: the install this launcher runs is gone: $MISSING" >&2
echo "sessionist: run 'sessionist update' (or 'npx -y sessionist update') from the install that replaces it" >&2
if [ "$1" = "serve" ]; then sleep ${String(SERVE_RETRY_DELAY_S)}; fi
exit ${String(LAUNCHER_EXIT_NOT_FOUND)}
`;
}

/** The recorded values of a launcher this module wrote; undefined for anything else, including a newer format. */
export function parseLauncher(text: string): Launcher | undefined {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^([A-Z_]+)='(.*)'$/.exec(line);
    if (match !== null && !values.has(match[1]!)) values.set(match[1]!, shellUnquote(match[2]!));
  }
  if (values.get("FORMAT") !== LAUNCHER_FORMAT) return undefined;
  const dataDir = values.get("DATA_DIR");
  if (dataDir === undefined || dataDir === "") return undefined;
  const mode = values.get("MODE");
  if (mode === "npx") {
    const npx = values.get("NPX");
    return npx === undefined || npx === "" ? undefined : { target: { mode: "npx", npx }, dataDir };
  }
  if (mode !== "fixed") return undefined;
  const node = values.get("NODE");
  const entry = values.get("ENTRY");
  if (node === undefined || node === "" || entry === undefined || entry === "") return undefined;
  const target: LauncherTarget = { mode: "fixed", node, entry };
  const nodeAlt = values.get("NODE_ALT");
  if (nodeAlt !== undefined && nodeAlt !== "") target.nodeAlt = nodeAlt;
  return { target, dataDir };
}

/** The first path a target needs that is not on disk, or undefined when it can start. */
export function missingFromTarget(target: LauncherTarget): string | undefined {
  if (target.mode === "npx") return existsSync(target.npx) ? undefined : target.npx;
  if (!existsSync(target.entry)) return target.entry;
  if (existsSync(target.node)) return undefined;
  if (target.nodeAlt !== undefined && existsSync(target.nodeAlt)) return undefined;
  return target.node;
}

export function sameTarget(a: LauncherTarget, b: LauncherTarget): boolean {
  if (a.mode === "npx" || b.mode === "npx") return a.mode === b.mode && (a as { npx: string }).npx === (b as { npx: string }).npx;
  return a.node === b.node && a.entry === b.entry && (a.nodeAlt ?? "") === (b.nodeAlt ?? "");
}

/** Whether two targets are the same copy of the package, however its node is spelled: the package runner is
 *  one install wherever it lives, and a fixed install is its directory. */
export function sameInstall(a: LauncherTarget, b: LauncherTarget): boolean {
  if (a.mode === "npx" || b.mode === "npx") return a.mode === b.mode;
  const dir = (entry: string): string => {
    try {
      return realpathSync(dirname(entry));
    } catch {
      return dirname(entry);
    }
  };
  return dir(a.entry) === dir(b.entry);
}

/** What the target runs, as a person would read it. */
export function describeTarget(target: LauncherTarget): string {
  return target.mode === "npx" ? `${target.npx} -y sessionist` : `${target.node} ${target.entry}`;
}

export type LauncherState =
  | { state: "absent"; path: string }
  | { state: "unreadable"; path: string }
  | { state: "ok"; path: string; launcher: Launcher }
  | { state: "target-gone"; path: string; launcher: Launcher; missing: string };

export function launcherState(dataDir: string): LauncherState {
  return launcherStateAt(launcherPath(dataDir));
}

/** The same question about a launcher at a known path, for a unit that names one in another store. */
export function launcherStateAt(path: string): LauncherState {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return { state: "absent", path };
  }
  const launcher = parseLauncher(text);
  if (launcher === undefined) return { state: "unreadable", path };
  const missing = missingFromTarget(launcher.target);
  return missing === undefined ? { state: "ok", path, launcher } : { state: "target-gone", path, launcher, missing };
}

/** Written beside itself and renamed into place, so a supervisor starting it mid-write never reads half a file. */
export function writeLauncher(target: LauncherTarget, dataDir: string, writtenBy: string): { path: string; changed: boolean } {
  const path = launcherPath(dataDir);
  ensureDataDir(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  const content = renderLauncher(target, canonicalDataDir(dataDir), writtenBy);
  try {
    if (readFileSync(path, "utf8") === content) return { path, changed: false };
  } catch {
    // absent: write it
  }
  const temp = `${path}.${String(process.pid)}.tmp`;
  writeFileSync(temp, content, { mode: 0o755 });
  renameSync(temp, path);
  return { path, changed: true };
}
