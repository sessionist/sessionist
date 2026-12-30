// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The sink's daily version check: a read-only look at the npm registry for the newest published
// version, at most once a day, off by config or --offline; and the health block saying what it found and
// whether this sink can restart onto it.

import { readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { allowOutbound, isOffline } from "../cli/egress.js";
import { compareVersions, packageVersion } from "../cli/version.js";
import { loadConfig, saveConfigValue, type SessionistConfig } from "../config.js";
import { legacyTarget, serviceStatus, type ServiceStatus } from "../service/install.js";

export const REGISTRY_HOST = "registry.npmjs.org";
/** The package document: every published version with its deprecation notice, and which one is newest. Asking
 *  for the whole document tells the registry nothing about which version is running here. */
const REGISTRY_URL = `https://${REGISTRY_HOST}/sessionist`;
export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 5_000;

/** The shape of fetch this module needs; injected by tests so no request leaves. */
export type Fetcher = (
  url: string,
  init: { signal: AbortSignal },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** A check is due when checks are on, --offline is not set, and the last attempt is a day old or absent. A
 *  failed attempt counts as an attempt, so a registry outage costs one request a day, not one an hour. */
export function checkDue(config: Pick<SessionistConfig, "updateCheck" | "updateCheckedAt">, now = Date.now()): boolean {
  if (!config.updateCheck || isOffline()) return false;
  if (config.updateCheckedAt === undefined) return true;
  const last = Date.parse(config.updateCheckedAt);
  return Number.isNaN(last) || now - last >= CHECK_INTERVAL_MS;
}

/** One GET, no body, no custom headers; the answer is written to config so a restart does not ask again:
 *  the newest version, and the publisher's deprecation notice for the version running here, empty when it
 *  has none. Failure goes to stderr (the service log) and is otherwise silent. */
export async function checkForUpdate(
  fetcher: Fetcher = fetch as unknown as Fetcher,
  now = Date.now(),
  running = packageVersion(),
): Promise<string | undefined> {
  let latest: string | undefined;
  try {
    const found = await allowOutbound(REGISTRY_HOST, async () => {
      const response = await fetcher(REGISTRY_URL, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`registry answered ${String(response.status)}`);
      const body = (await response.json()) as {
        "dist-tags"?: { latest?: unknown };
        versions?: Record<string, { deprecated?: unknown } | undefined>;
      };
      const newest = body["dist-tags"]?.latest;
      if (typeof newest !== "string") throw new Error("registry answer carried no latest version");
      const notice = body.versions?.[running]?.deprecated;
      return { newest, deprecated: typeof notice === "string" ? notice : "" };
    });
    latest = found.newest;
    saveConfigValue("updateLatest", latest);
    saveConfigValue("updateDeprecatedVersion", running);
    saveConfigValue("updateDeprecated", found.deprecated);
  } catch (err) {
    console.error(`[update] check failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  saveConfigValue("updateCheckedAt", new Date(now).toISOString());
  return latest;
}

/** Runs a due check now and looks again every hour; the day-long gate is in checkDue, so a config change
 *  applies at the next look and a successful check is never repeated within a day. */
export function scheduleUpdateChecks(fetcher?: Fetcher): void {
  const look = (): void => {
    if (checkDue(loadConfig())) void checkForUpdate(fetcher);
  };
  look();
  setInterval(look, 60 * 60 * 1000).unref();
}

export type SelfUpdate =
  | { canSelfUpdate: true; onDisk?: string }
  | { canSelfUpdate: false; reason: SelfUpdateRefusal; command: string };

export type SelfUpdateRefusal = "no-service" | "fixed-path" | "missing-command" | "needs-migration" | "unsupported";

/** The one command that repairs an install, as a sink has to phrase it: it cannot name its own install,
 *  which may be the one that is gone. */
const REPAIR = "`sessionist update` (or `npx -y sessionist update`)";

/** Whether restarting the login service would start newer code: yes from the npx cache, which re-resolves the
 *  package on every start; yes from a fixed path when the package on disk beside the entry the service runs is
 *  newer than this process (a global install after `npm i -g`, a checkout after a build); otherwise no, with
 *  the command that puts new code on disk. A service whose install is gone (Node moved to a new version, the
 *  package reinstalled elsewhere) must not be restarted at all: the supervisor would retry a command that
 *  cannot start, and the sink that is running now would be lost. A unit that still names its install directly
 *  is sent to the command that moves it onto the launcher. */
export function selfUpdateAbility(status: ServiceStatus = serviceStatus(), running = packageVersion()): SelfUpdate {
  if (!status.supported) {
    return { canSelfUpdate: false, reason: "unsupported", command: "stop the sink and start `npx sessionist` again" };
  }
  if (!status.installed) {
    return {
      canSelfUpdate: false,
      reason: "no-service",
      command: "stop this sink and start `npx sessionist` again, or run `npx sessionist service install`",
    };
  }
  if (status.commandExists === false) {
    return {
      canSelfUpdate: false,
      reason: "missing-command",
      command: `the login service runs ${status.missing ?? status.command ?? "a command"}, which no longer exists; run ${REPAIR} from the install that replaces it`,
    };
  }
  if (status.shape === "legacy") {
    return {
      canSelfUpdate: false,
      reason: "needs-migration",
      command: `the login service names its install directly, as releases before 0.2.0 wrote it, and that breaks when Node moves; run ${REPAIR} once`,
    };
  }
  const target = status.target ?? legacyTarget([status.command ?? "", ...(status.args ?? [])]);
  if (target?.mode === "npx") return { canSelfUpdate: true };
  const onDisk = target === undefined ? undefined : installedVersion([target.entry]);
  if (onDisk !== undefined && compareVersions(onDisk, running) > 0) return { canSelfUpdate: true, onDisk };
  return { canSelfUpdate: false, reason: "fixed-path", command: "npm i -g sessionist@latest, then sessionist update" };
}

/** Something about the install that needs the user whether or not a newer release exists. */
export interface InstallProblem {
  problem: "missing-command" | "needs-migration";
  command: string;
}

export function installProblem(ability: SelfUpdate): InstallProblem | undefined {
  if (ability.canSelfUpdate) return undefined;
  if (ability.reason !== "missing-command" && ability.reason !== "needs-migration") return undefined;
  return { problem: ability.reason, command: ability.command };
}

/** The version of the sessionist package the unit's entry script belongs to: the nearest package.json named
 *  `sessionist` above the first absolute script path in the arguments. Undefined when there is none. */
export function installedVersion(args: readonly string[]): string | undefined {
  const entry = args.find((a) => isAbsolute(a) && a.endsWith(".js"));
  if (entry === undefined) return undefined;
  let dir = dirname(entry);
  for (let depth = 0; depth < 4; depth++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: unknown; version?: unknown };
      if (pkg.name === "sessionist" && typeof pkg.version === "string") return pkg.version;
    } catch {
      // not here; look one level up
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

export type UpdateBlock =
  | { checksEnabled: false; reason: "config" | "offline" }
  | ({ checksEnabled: true; checkedAt?: string; latest?: string; available?: boolean; deprecated?: string } & SelfUpdate);

/** What /api/health reports. Fields absent until a check has succeeded are absent, never guessed; the
 *  deprecation notice is carried only when it was read for the version that is running now. */
export function updateBlock(
  config: Pick<SessionistConfig, "updateCheck" | "updateCheckedAt" | "updateLatest" | "updateDeprecated" | "updateDeprecatedVersion">,
  running: string,
  ability: SelfUpdate,
): UpdateBlock {
  if (isOffline()) return { checksEnabled: false, reason: "offline" };
  if (!config.updateCheck) return { checksEnabled: false, reason: "config" };
  const block: UpdateBlock = { checksEnabled: true, ...ability };
  if (config.updateCheckedAt !== undefined) block.checkedAt = config.updateCheckedAt;
  if (config.updateLatest !== undefined) {
    block.latest = config.updateLatest;
    block.available = compareVersions(config.updateLatest, running) > 0;
  }
  if (config.updateDeprecatedVersion === running && config.updateDeprecated !== undefined && config.updateDeprecated !== "") {
    block.deprecated = config.updateDeprecated;
  }
  return block;
}
