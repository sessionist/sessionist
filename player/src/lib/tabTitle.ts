// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The browser tab's title. Its job is telling one tab from another, so the session's own
// facts lead and the product name closes: browsers truncate from the right.

import type { SessionSummary } from "../api";
import { serviceFace } from "./serviceName";

export const VIEWER_TITLE = "Sessionist Viewer";

/** The recorded start, to the minute, in the same face the session list uses. */
function startedAtMinute(iso: string): string {
  return iso.slice(0, 16).replace("T", " ");
}

export function tabTitle(session?: SessionSummary | null): string {
  if (session === undefined || session === null) return VIEWER_TITLE;
  const parts = [serviceFace(session.service).text];
  parts.push(session.status === "running" ? "recording" : startedAtMinute(session.startedAt));
  if (session.status === "error") parts.push("error");
  return `${parts.join(" · ")} — Sessionist`;
}
