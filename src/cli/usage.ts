// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// `sessionist usage`: whether the daily usage report is on, and the exact document the next one would carry; it sends nothing.

import { existsSync } from "node:fs";
import { loadConfig } from "../config.js";
import { dbPath, openDbHandle } from "../store/db.js";
import { buildReportBody, usageBlock, usageLine, USAGE_URL, type UsageReportBody } from "../usage/report.js";

/** The counts as they stand now; undefined when there is no store yet or it predates the tables counted. */
function currentBody(dataDir: string): UsageReportBody | undefined {
  if (!existsSync(dbPath(dataDir))) return undefined;
  const handle = openDbHandle(dataDir);
  try {
    return buildReportBody(handle.current());
  } catch {
    return undefined;
  } finally {
    handle.close();
  }
}

export function usage(jsonOutput: boolean): void {
  const config = loadConfig();
  const block = usageBlock(config);
  const body = currentBody(config.dataDir);
  const report = body === undefined ? undefined : { ...body, ...(config.installId !== undefined ? { installId: config.installId } : {}) };

  if (jsonOutput) {
    console.log(JSON.stringify({ ...block, url: USAGE_URL, ...(report !== undefined ? { report } : {}) }, null, 2));
    return;
  }

  console.log(usageLine(block));
  if (block.enabled) {
    console.log(`Sent to:     ${USAGE_URL}`);
    if (block.lastSentAt !== undefined) console.log(`Last sent:   ${block.lastSentAt}`);
    if (block.firstReportAfter !== undefined) console.log(`First report: not before ${block.firstReportAfter}`);
  }
  if (report === undefined) {
    console.log("\nNothing has been recorded here yet, so there is no report to show.");
    return;
  }
  console.log(`\n${block.enabled ? "The next report, as it stands now" : "What a report would carry if reports were on"}:`);
  console.log(JSON.stringify(report, null, 2));
  if (config.installId === undefined) {
    console.log("\nIt would also carry installId, a random id made on this machine when the first report is sent.");
  }
  console.log("\nEvery field and what the site does with it: docs/usage-stats.md");
}
