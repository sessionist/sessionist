// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// Which Node releases can run Sessionist, decided from the version string alone so it can be asked before anything else loads.

/** Node's bundled SQLite carries full-text search from 22.16 within the 22 line and from 24 on; 23.x never got it. */
export function nodeIsSupported(version: string): boolean {
  const [major = 0, minor = 0] = version.replace(/^v/, "").split(".").map((part) => Number.parseInt(part, 10) || 0);
  return (major === 22 && minor >= 16) || major >= 24;
}

/** One sentence naming what was found, what is needed, and how an existing install moves. */
export function nodeFloorMessage(version: string): string {
  return (
    `sessionist needs Node 22.16 or newer (22.16+ or 24+; 23.x lacks the SQLite search it uses), and this is Node ${version.replace(/^v/, "")}. ` +
    "Switch to a supported Node, then `npm i -g sessionist@latest && sessionist setup` " +
    "(or `npx -y sessionist setup`) points the login service and your coding agent at it."
  );
}
