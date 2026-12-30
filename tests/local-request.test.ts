// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// A page in the user's browser is on loopback too: neither a site elsewhere nor a domain pointed at
// this machine may read a recording or write one, and everything made on this machine still works.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo, Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApiServer, type ApiServer } from "../src/api/http.js";
import { createReceiver } from "../src/receiver/server.js";
import { openDb, type Db } from "../src/store/db.js";
import { SessionStore } from "../src/store/store.js";
import { makeEvent } from "./helpers/make-event.js";
import { loadFixtureBatches } from "./helpers/replay.js";

const SECRET = "the user's prompt, which no other site may read";
const FOREIGN = "https://elsewhere.example";

interface Answer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  text: string;
}

/** A raw request, so the test can send the Host a browser would and a script could not be stopped from. */
function ask(port: number, path: string, options: { method?: string; headers?: Record<string, string>; body?: Buffer } = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: options.headers ?? {} },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function listening(server: Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

describe("the Query API", () => {
  let dir: string;
  let db: Db;
  let api: ApiServer;
  let port: number;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "sessionist-local-request-"));
    db = openDb(dir);
    const store = new SessionStore(db, dir);
    store.createSession({ id: "s1", startedAt: "2026-01-01T00:00:00.000000000Z", service: "demo", meta: {} });
    store.appendEvents("s1", [makeEvent({ ts: "2026-01-01T00:00:01.000000000Z", type: "llm_call", status: "ok", payload: { input: SECRET } })]);
    store.finalizeSession("s1", "test");
    const playerDist = join(dir, "player");
    mkdirSync(playerDist);
    writeFileSync(join(playerDist, "index.html"), "<!doctype html><title>viewer</title>");
    api = createApiServer({ db, dataDir: dir, version: "test", playerDist });
    port = await listening(api.server);
  });

  afterAll(() => {
    api.server.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const READS = ["/api/sessions", "/api/sessions/s1", "/api/sessions/s1/events", "/api/sessions/s1/events/0/payload", "/api/search?q=prompt", "/api/health", "/api/reads"];

  it("answers a request made on this machine, and grants no other site the right to read the answer", async () => {
    for (const path of READS) {
      const answer = await ask(port, path);
      expect(answer.status, path).toBe(200);
      expect(answer.headers["access-control-allow-origin"], path).toBeUndefined();
    }
    const payload = await ask(port, "/api/sessions/s1/events/0/payload");
    expect(payload.text).toContain(SECRET);
  });

  it("refuses a page from another site before reading anything", async () => {
    for (const path of READS) {
      for (const origin of [FOREIGN, "null", "http://127.0.0.1.elsewhere.example"]) {
        const answer = await ask(port, path, { headers: { origin } });
        expect(answer.status, `${path} from ${origin}`).toBe(403);
        expect(answer.text).not.toContain(SECRET);
        expect(answer.headers["access-control-allow-origin"]).toBeUndefined();
      }
    }
  });

  it("refuses a domain that was pointed at this machine, which arrives with no Origin at all", async () => {
    for (const path of [...READS, "/", "/s/s1"]) {
      const answer = await ask(port, path, { headers: { host: `rebound.example:${String(port)}` } });
      expect(answer.status, path).toBe(403);
      expect(answer.text).not.toContain(SECRET);
    }
  });

  it("serves the viewer and its own requests under either loopback name", async () => {
    for (const host of [`127.0.0.1:${String(port)}`, `localhost:${String(port)}`, `LOCALHOST:${String(port)}`]) {
      expect((await ask(port, "/", { headers: { host } })).status, host).toBe(200);
      expect((await ask(port, "/api/sessions", { headers: { host, origin: `http://${host.toLowerCase()}` } })).status, host).toBe(200);
    }
  });

  it("lets another local page ask, without granting it the answer", async () => {
    const answer = await ask(port, "/api/sessions", { headers: { origin: "http://localhost:5173" } });
    expect(answer.status).toBe(200);
    expect(answer.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("opens the activity stream to this machine only, with no cross-origin grant", async () => {
    expect((await ask(port, "/api/stream", { headers: { origin: FOREIGN } })).status).toBe(403);
    const headers = await new Promise<Record<string, string | string[] | undefined>>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path: "/api/stream" }, (res) => {
        resolve(res.headers);
        res.destroy();
      });
      req.on("error", reject);
      req.end();
    });
    expect(headers["content-type"]).toBe("text/event-stream");
    expect(headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("the OTLP receiver", () => {
  const batch = loadFixtureBatches(join(fileURLToPath(new URL("..", import.meta.url)), "fixtures", "spec", "agent-tool-loop-json"))[0]!;
  let receiver: Server;
  let port: number;
  let received = 0;

  beforeAll(async () => {
    receiver = createReceiver({
      onSpans: (spans) => {
        received += spans.length;
      },
      onLogs: () => undefined,
    });
    port = await listening(receiver);
  });

  afterAll(() => {
    receiver.close();
  });

  const send = (headers: Record<string, string>) =>
    ask(port, batch.path, { method: "POST", headers: { "content-type": batch.contentType, ...headers }, body: batch.body });

  it("records nothing a page from another site sends, whatever content type it uses to avoid a preflight", async () => {
    for (const headers of [{ origin: FOREIGN }, { origin: "null" }, { origin: FOREIGN, "content-type": "text/plain" }]) {
      const answer = await send(headers);
      expect(answer.status).toBe(403);
      expect(JSON.parse(answer.text)).toMatchObject({ code: 7 });
    }
    expect(received).toBe(0);
  });

  it("records what an exporter on this machine sends, and what a container sends under another name", async () => {
    expect((await send({})).status).toBe(200);
    const afterLocal = received;
    expect(afterLocal).toBeGreaterThan(0);
    expect((await send({ host: "host.docker.internal:4318" })).status).toBe(200);
    expect(received).toBeGreaterThan(afterLocal);
  });

  it("still accepts a page served from this machine", async () => {
    const before = received;
    expect((await send({ origin: "http://localhost:3000" })).status).toBe(200);
    expect(received).toBeGreaterThan(before);
  });
});
