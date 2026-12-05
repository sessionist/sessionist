// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The store's folder holds every prompt, reply and tool result recorded, so only its owner may open it.

import { chmodSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Creates the folder for its owner alone. The default folder is Sessionist's own, so one that is open to
 *  the group or to everyone is closed; a folder the user chose and already made keeps the mode they gave it. */
export function ensureDataDir(dataDir: string, home: string = homedir()): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32" || resolve(dataDir) !== join(home, ".sessionist")) return;
  try {
    if ((statSync(dataDir).mode & 0o077) !== 0) chmodSync(dataDir, 0o700);
  } catch {
    // Not this user's to change: whatever opens the store next reports what matters.
  }
}
