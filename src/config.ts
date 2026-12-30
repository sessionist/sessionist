// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ensureDataDir } from "./data-dir.js";

export interface SessionistConfig {
  otlpPort: number; // OTLP receiver (standard OTLP/HTTP port)
  apiPort: number; // Query API (+ player static assets)
  dataDir: string; // sessions.db + blobs/
  gapMinutes: number; // idle gap that closes a session
  // True once the first-run setup prompt has been answered either way.
  setupPrompted: boolean;
  // The daily read-only version check against the npm registry.
  updateCheck: boolean;
  updateCheckedAt?: string;
  updateLatest?: string;
  // The publisher's deprecation notice for one version, as the last check read it; empty when it had none.
  updateDeprecated?: string;
  updateDeprecatedVersion?: string;
  // The daily usage report: counts and fixed words, never anything from a run.
  usageStats: boolean;
  // A random id made on this machine when the first report is due; removed when reports are turned off.
  installId?: string;
  // When a sink that sends reports first started here; the first report waits a day from this.
  usageNoticeAt?: string;
  // The last attempt, successful or not, and the last report that was accepted.
  usageAttemptedAt?: string;
  usageSentAt?: string;
}

export const DEFAULTS: Pick<
  SessionistConfig,
  "otlpPort" | "apiPort" | "gapMinutes" | "setupPrompted" | "updateCheck" | "usageStats"
> = {
  otlpPort: 4318,
  apiPort: 4319,
  gapMinutes: 10,
  setupPrompted: false,
  updateCheck: true,
  usageStats: true,
};

export type ConfigKey =
  | "otlpPort"
  | "apiPort"
  | "gapMinutes"
  | "setupPrompted"
  | "updateCheck"
  | "updateCheckedAt"
  | "updateLatest"
  | "updateDeprecated"
  | "updateDeprecatedVersion"
  | "usageStats"
  | "installId"
  | "usageNoticeAt"
  | "usageAttemptedAt"
  | "usageSentAt";

export function defaultDataDir(): string {
  return process.env["SESSIONIST_DATA_DIR"] ?? join(homedir(), ".sessionist");
}

export function loadConfig(): SessionistConfig {
  const dataDir = defaultDataDir();
  const configPath = join(dataDir, "config.json");
  let fileConfig: Partial<SessionistConfig> = {};
  if (existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(readFileSync(configPath, "utf8")) as Partial<SessionistConfig>;
    } catch {
      // Unreadable config falls back to defaults; never crash startup on it.
    }
  }
  const envPort = (name: string): number | undefined => {
    const v = process.env[name];
    if (v === undefined) return undefined;
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const config: SessionistConfig = {
    otlpPort: envPort("SESSIONIST_OTLP_PORT") ?? fileConfig.otlpPort ?? DEFAULTS.otlpPort,
    apiPort: envPort("SESSIONIST_API_PORT") ?? fileConfig.apiPort ?? DEFAULTS.apiPort,
    dataDir,
    gapMinutes: fileConfig.gapMinutes ?? DEFAULTS.gapMinutes,
    setupPrompted: fileConfig.setupPrompted ?? DEFAULTS.setupPrompted,
    updateCheck: fileConfig.updateCheck ?? DEFAULTS.updateCheck,
    usageStats: fileConfig.usageStats ?? DEFAULTS.usageStats,
  };
  if (typeof fileConfig.installId === "string" && fileConfig.installId !== "") config.installId = fileConfig.installId;
  if (typeof fileConfig.usageNoticeAt === "string") config.usageNoticeAt = fileConfig.usageNoticeAt;
  if (typeof fileConfig.usageAttemptedAt === "string") config.usageAttemptedAt = fileConfig.usageAttemptedAt;
  if (typeof fileConfig.usageSentAt === "string") config.usageSentAt = fileConfig.usageSentAt;
  if (typeof fileConfig.updateCheckedAt === "string") config.updateCheckedAt = fileConfig.updateCheckedAt;
  if (typeof fileConfig.updateLatest === "string") config.updateLatest = fileConfig.updateLatest;
  if (typeof fileConfig.updateDeprecated === "string") config.updateDeprecated = fileConfig.updateDeprecated;
  if (typeof fileConfig.updateDeprecatedVersion === "string") config.updateDeprecatedVersion = fileConfig.updateDeprecatedVersion;
  return config;
}

/** Writes one key, or removes it when the value is undefined. */
function writeConfigKey(key: ConfigKey, value: number | boolean | string | undefined): void {
  const dataDir = defaultDataDir();
  ensureDataDir(dataDir);
  const configPath = join(dataDir, "config.json");
  let current: Record<string, unknown> = {};
  if (existsSync(configPath)) {
    try {
      current = JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
    } catch {
      current = {};
    }
  }
  if (value === undefined) delete current[key];
  else current[key] = value;
  writeFileSync(configPath, JSON.stringify(current, null, 2) + "\n");
}

export function saveConfigValue(key: ConfigKey, value: number | boolean | string): void {
  writeConfigKey(key, value);
}

export function clearConfigValue(key: ConfigKey): void {
  writeConfigKey(key, undefined);
}
