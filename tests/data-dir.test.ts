// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The store's folder is created for its owner alone, and the default folder is closed if it was left open.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureDataDir } from "../src/data-dir.js";
import { openDb } from "../src/store/db.js";

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sessionist-home-"));
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const mode = (path: string): number => statSync(path).mode & 0o777;

describe.skipIf(process.platform === "win32")("the store's folder", () => {
  it("is created for its owner alone, wherever it is", () => {
    const standard = join(home, ".sessionist");
    ensureDataDir(standard, home);
    expect(mode(standard)).toBe(0o700);

    const chosen = join(home, "elsewhere", "store");
    ensureDataDir(chosen, home);
    expect(mode(chosen)).toBe(0o700);
  });

  it("closes the default folder when an earlier release left it open", () => {
    const standard = join(home, ".sessionist");
    mkdirSync(standard);
    chmodSync(standard, 0o755);
    ensureDataDir(standard, home);
    expect(mode(standard)).toBe(0o700);
  });

  it("leaves a folder the user chose and already made as they made it", () => {
    const chosen = join(home, "shared-store");
    mkdirSync(chosen);
    chmodSync(chosen, 0o750);
    ensureDataDir(chosen, home);
    expect(mode(chosen)).toBe(0o750);
  });

  it("is what opening the store uses", () => {
    const dir = join(home, "fresh");
    openDb(dir).close();
    expect(mode(dir)).toBe(0o700);
  });
});
