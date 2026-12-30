// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The viewer a running sink serves is the one it started with: the files are read once, so an upgrade or
// uninstall that replaces the install directory under the process changes nothing until it restarts.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiServer, loadPlayer, type ApiServer } from "../src/api/http.js";
import { openDb, type Db } from "../src/store/db.js";

let dir: string;
let playerDist: string;
let db: Db;
let api: ApiServer;
let base: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "sessionist-player-static-"));
  playerDist = join(dir, "install", "dist", "player");
  mkdirSync(join(playerDist, "assets"), { recursive: true });
  writeFileSync(join(playerDist, "index.html"), "<!doctype html><title>shell</title>");
  writeFileSync(join(playerDist, "assets", "app-abc123.js"), "console.log('app')");
  db = openDb(join(dir, "data"));
  api = createApiServer({ db, dataDir: join(dir, "data"), version: "0.1.2", playerDist });
  api.server.listen(0, "127.0.0.1");
  await new Promise((r) => api.server.once("listening", r));
  base = `http://127.0.0.1:${String((api.server.address() as AddressInfo).port)}`;
});

afterAll(() => {
  api.server.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("the player's static files", () => {
  it("are served by path, with deep links falling back to the app shell", async () => {
    const asset = await fetch(`${base}/assets/app-abc123.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("text/javascript");
    expect(await asset.text()).toBe("console.log('app')");

    const deep = await fetch(`${base}/s/some-session/e/4`);
    expect(deep.status).toBe(200);
    expect(deep.headers.get("content-type")).toContain("text/html");
    expect(await deep.text()).toContain("shell");
  });

  it("keep being served after the install directory is removed under the running sink", async () => {
    rmSync(join(dir, "install"), { recursive: true, force: true });
    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("shell");
    const asset = await fetch(`${base}/assets/app-abc123.js`);
    expect(asset.status).toBe(200);
  });

  it("are absent as a whole when there is no app shell to serve", () => {
    expect(loadPlayer(join(dir, "nowhere"))).toBeUndefined();
    const empty = join(dir, "empty");
    mkdirSync(empty);
    expect(loadPlayer(empty)).toBeUndefined();
  });
});
