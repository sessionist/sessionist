// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The daily usage report: a closed document of counts and fixed words that the sink sends once a day, off by
// config, DO_NOT_TRACK or --offline; nothing from inside a run can be put in it.

import { randomUUID } from "node:crypto";
import { usageCounts } from "../api/query.js";
import { allowOutbound, isOffline } from "../cli/egress.js";
import { packageVersion } from "../cli/version.js";
import { clearConfigValue, loadConfig, saveConfigValue, type SessionistConfig } from "../config.js";
import { legacyTarget, serviceStatus, type ServiceStatus } from "../service/install.js";
import type { Db } from "../store/db.js";

/** The site answers on the www name and redirects the bare one; both are granted so a redirect in either
 *  direction still arrives, and a redirect anywhere else is refused. */
export const USAGE_HOSTS = ["www.sessionist.ai", "sessionist.ai"] as const;
export const USAGE_URL = `https://${USAGE_HOSTS[0]}/api/usage`;
export const REPORT_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 5_000;

export const PLATFORMS = ["darwin", "linux", "win32", "other"] as const;
export const ARCHES = ["arm64", "x64", "other"] as const;
export const INSTALLS = ["npx", "fixed", "none", "unsupported"] as const;
/** This server's own tool names; a read under any other name is counted as "other". */
export const READ_TOOLS = [
  "list_sessions",
  "get_session",
  "get_event_payload",
  "search_sessions",
  "export_session",
  "reads_summary",
  "sessionist_info",
  "other",
] as const;

export type InstallKind = (typeof INSTALLS)[number];
export type ReadTool = (typeof READ_TOOLS)[number];

/** Everything a report can carry. Every value is a number, one of the fixed words above, a version, or the
 *  random install id; there is no field that takes free text. */
export interface UsageReport {
  schema: 1;
  installId: string;
  version: string;
  node: number;
  platform: (typeof PLATFORMS)[number];
  arch: (typeof ARCHES)[number];
  install: InstallKind;
  sessions: number;
  reads: Partial<Record<ReadTool, number>>;
}

/** The report before this machine has an id: what `sessionist usage` shows until the first one is sent. */
export type UsageReportBody = Omit<UsageReport, "installId">;

export type UsageOff = "config" | "offline" | "dnt";

/** DO_NOT_TRACK set to anything but an empty value, 0 or false. */
export function doNotTrack(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env["DO_NOT_TRACK"]?.trim().toLowerCase();
  return value !== undefined && value !== "" && value !== "0" && value !== "false";
}

/** Why no report is sent, or undefined when reports are on. */
export function usageOff(config: Pick<SessionistConfig, "usageStats">, env: NodeJS.ProcessEnv = process.env): UsageOff | undefined {
  if (isOffline()) return "offline";
  if (!config.usageStats) return "config";
  if (doNotTrack(env)) return "dnt";
  return undefined;
}

/** Turning reports off also forgets the install id, so turning them on again starts as a new install. */
export function setUsageStats(on: boolean): void {
  saveConfigValue("usageStats", on);
  if (!on) clearConfigValue("installId");
}

/** A command run with DO_NOT_TRACK set turns reports off in config, because the login service that sends them
 *  does not inherit a shell's environment. True when this call changed the setting. */
export function persistDoNotTrack(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!doNotTrack(env) || !loadConfig().usageStats) return false;
  setUsageStats(false);
  return true;
}

function oneOf<T extends string>(allowed: readonly T[], value: string, fallback: T): T {
  return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function installKind(status: ServiceStatus): InstallKind {
  if (!status.supported) return "unsupported";
  if (!status.installed) return "none";
  const target = status.target ?? legacyTarget([status.command ?? "", ...(status.args ?? [])]);
  return target?.mode === "npx" ? "npx" : "fixed";
}

const RELEASE_VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}(-[0-9A-Za-z.]{1,24})?$/;

export interface ReportInputs {
  now?: number;
  version?: string;
  nodeVersion?: string;
  platform?: string;
  arch?: string;
  status?: ServiceStatus;
}

/** The last 24 hours as counts. Tool names come from the reads table, which a reader of another version may
 *  have written, so each is checked against the fixed list before it is used as a key. */
export function buildReportBody(db: Db, inputs: ReportInputs = {}): UsageReportBody {
  const now = inputs.now ?? Date.now();
  const version = inputs.version ?? packageVersion();
  const counts = usageCounts(db, new Date(now - REPORT_INTERVAL_MS).toISOString());
  const reads: Partial<Record<ReadTool, number>> = {};
  for (const { tool, calls } of counts.readsByTool) {
    const key = oneOf(READ_TOOLS, tool, "other");
    reads[key] = (reads[key] ?? 0) + calls;
  }
  return {
    schema: 1,
    version: RELEASE_VERSION.test(version) ? version : "unknown",
    node: Number.parseInt((inputs.nodeVersion ?? process.versions.node).split(".")[0] ?? "0", 10) || 0,
    platform: oneOf(PLATFORMS, inputs.platform ?? process.platform, "other"),
    arch: oneOf(ARCHES, inputs.arch ?? process.arch, "other"),
    install: installKind(inputs.status ?? serviceStatus()),
    sessions: counts.sessions,
    reads,
  };
}

/** A report is due when reports are on, a day has passed since a sink that sends them first started here, and
 *  the last attempt is a day old or absent. A failed attempt counts, so an outage costs one request a day. */
export function reportDue(
  config: Pick<SessionistConfig, "usageStats" | "usageNoticeAt" | "usageAttemptedAt">,
  now = Date.now(),
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (usageOff(config, env) !== undefined) return false;
  if (config.usageNoticeAt === undefined) return false;
  const noticed = Date.parse(config.usageNoticeAt);
  if (Number.isNaN(noticed) || now - noticed < REPORT_INTERVAL_MS) return false;
  if (config.usageAttemptedAt === undefined) return true;
  const last = Date.parse(config.usageAttemptedAt);
  return Number.isNaN(last) || now - last >= REPORT_INTERVAL_MS;
}

/** The shape of fetch this module needs; injected by tests so no request leaves. */
export type Fetcher = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status: number }>;

/** One POST of the report, through a grant for the site's two names only. The id is made here, on the first
 *  send, so an install that turned reports off first never has one. Failure goes to stderr (the service log)
 *  and is otherwise silent. Returns the report when it was accepted; does nothing at all while reports are off. */
export async function sendReport(
  db: Db,
  fetcher: Fetcher = fetch as unknown as Fetcher,
  inputs: ReportInputs = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<UsageReport | undefined> {
  if (usageOff(loadConfig(), env) !== undefined) return undefined;
  const now = inputs.now ?? Date.now();
  let accepted: UsageReport | undefined;
  try {
    let installId = loadConfig().installId;
    if (installId === undefined) {
      installId = randomUUID();
      saveConfigValue("installId", installId);
    }
    const report: UsageReport = { ...buildReportBody(db, inputs), installId };
    const [first, second] = USAGE_HOSTS;
    await allowOutbound(first, () =>
      allowOutbound(second, async () => {
        const response = await fetcher(USAGE_URL, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(report),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        if (!response.ok) throw new Error(`the site answered ${String(response.status)}`);
      }),
    );
    accepted = report;
    saveConfigValue("usageSentAt", new Date(now).toISOString());
  } catch (err) {
    console.error(`[usage] report failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  saveConfigValue("usageAttemptedAt", new Date(now).toISOString());
  return accepted;
}

/** Notes the first start of a sink that sends reports, sends one when due, and looks again every hour; the
 *  day-long gates are in reportDue, so a config change applies at the next look. */
export function scheduleUsageReports(db: Db, fetcher?: Fetcher): void {
  const look = (): void => {
    const config = loadConfig();
    if (usageOff(config) !== undefined) return;
    if (config.usageNoticeAt === undefined) {
      saveConfigValue("usageNoticeAt", new Date().toISOString());
      return;
    }
    if (reportDue(config)) void sendReport(db, fetcher);
  };
  look();
  setInterval(look, 60 * 60 * 1000).unref();
}

export type UsageBlock =
  | { enabled: false; reason: UsageOff }
  | { enabled: true; lastSentAt?: string; firstReportAfter?: string };

/** What /api/health reports. `firstReportAfter` is carried only until a first report has been accepted. */
export function usageBlock(
  config: Pick<SessionistConfig, "usageStats" | "usageNoticeAt" | "usageSentAt">,
  env: NodeJS.ProcessEnv = process.env,
): UsageBlock {
  const off = usageOff(config, env);
  if (off !== undefined) return { enabled: false, reason: off };
  const block: UsageBlock = { enabled: true };
  if (config.usageSentAt !== undefined) {
    block.lastSentAt = config.usageSentAt;
  } else if (config.usageNoticeAt !== undefined) {
    const noticed = Date.parse(config.usageNoticeAt);
    if (!Number.isNaN(noticed)) block.firstReportAfter = new Date(noticed + REPORT_INTERVAL_MS).toISOString();
  }
  return block;
}

const OFF_WORDS: Record<UsageOff, string> = {
  config: "turned off in config",
  offline: "--offline",
  dnt: "DO_NOT_TRACK is set",
};

/** One line for a terminal: whether reports are on, and the two commands that matter. */
export function usageLine(block: UsageBlock): string {
  return block.enabled
    ? "Usage stats: on. Once a day the recorder sends counts, never anything from a run. See them with `sessionist usage`; stop them with `sessionist config set usageStats off`."
    : `Usage stats: off (${OFF_WORDS[block.reason]}).`;
}
