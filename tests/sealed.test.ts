// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The opening step, against sealed files the two sealers wrote (fixtures/sealed/SOURCE.md): a
// span that arrived sealed is put back as the agent set it when its key is held here, and is
// passed on exactly as it arrived, labelled, when it is not.

import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { key as keyCommand } from "../src/cli/key.js";
import { createMcpServer } from "../src/mcp/server.js";
import { normalizeLogRecord, normalizeSpan } from "../src/normalize/index.js";
import { decodeLogsJson, decodeTracesJson } from "../src/receiver/decode-json.js";
import type { Attrs, RawLogRecord, RawSpan } from "../src/receiver/raw-span.js";
import { generateKeyPair, open, publicKeyOf } from "../src/sealed/hpke.js";
import { getEventPayload, listEvents, searchSessions } from "../src/api/query.js";
import { eventsFromLogRecord, eventsFromSpan } from "../src/ingest.js";
import { type KeyLookup, KeyRing, createKey, keyIdOf, keysDir, keysFolderProblem, loadKeys, privateKeyBytes } from "../src/sealed/keys.js";
import { SEAL_DIFFERENCES, SEAL_LABEL, SEAL_REASON, openLogRecord, openSpan } from "../src/sealed/open.js";
import { sealedValueToPayload } from "../src/sealed/payload.js";
import { openDb } from "../src/store/db.js";
import { SessionStore } from "../src/store/store.js";
import { makeEvent } from "./helpers/make-event.js";

const SEALED_DIR = join(import.meta.dirname, "..", "fixtures", "sealed");
const TEST_KEYS = JSON.parse(readFileSync(join(SEALED_DIR, "test-keys.json"), "utf8")) as { public_key: string; private_key: string; key_id: string };
const TEST_PRIVATE = Buffer.from(TEST_KEYS.private_key.slice("sessionist_sk1_".length), "base64url");
const CARRIERS = ["sessionist.sealed", "sessionist.sealed.v", "sessionist.sealed.key", "sessionist.sealed.bytes"];

interface Sample {
  kind: "span" | "log";
  sealed: Record<string, unknown>;
  bundle: { v: number; span?: Record<string, unknown>; logRecord?: Record<string, unknown> } | null;
}

const samples = ["js", "python"].flatMap((language) =>
  readdirSync(join(SEALED_DIR, language))
    .sort()
    .map((name) => ({ id: `${language}/${name}`, sample: JSON.parse(readFileSync(join(SEALED_DIR, language, name), "utf8")) as Sample })),
);

const span = (otlp: unknown): RawSpan => decodeTracesJson(JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [otlp] }] }] }))[0]!;
const log = (otlp: unknown): RawLogRecord => decodeLogsJson(JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [otlp] }] }] }))[0]!;

const holding: KeyLookup = { get: (keyId) => (keyId === TEST_KEYS.key_id ? TEST_PRIVATE : undefined) };
const holdingNothing: KeyLookup = { get: () => undefined };

/** Attributes without the labels the opening step adds. */
function unlabelled(attributes: Attrs): Attrs {
  const out = { ...attributes };
  delete out[SEAL_LABEL];
  delete out[SEAL_REASON];
  delete out[SEAL_DIFFERENCES];
  return out;
}

const unlabelledEvents = (events: RawSpan["events"]): RawSpan["events"] => events.map((event) => ({ ...event, attributes: unlabelled(event.attributes) }));

const spanSample = (id: string): Sample => samples.find((entry) => entry.id === id)!.sample;

describe("HPKE opening", () => {
  it("opens the RFC 9180 vector for X25519, HKDF-SHA256, AES-256-GCM", () => {
    const vector = JSON.parse(readFileSync(join(SEALED_DIR, "rfc9180-x25519-sha256-aes256gcm.json"), "utf8")) as Record<string, any>;
    const hex = (value: string): Buffer => Buffer.from(value, "hex");
    expect([vector["mode"], vector["kem_id"], vector["kdf_id"], vector["aead_id"]]).toEqual([0, 0x20, 1, 2]);
    expect(publicKeyOf(hex(vector["skRm"])).toString("hex")).toBe(vector["pkRm"]);
    const sealed = Buffer.concat([hex(vector["enc"]), hex(vector["first_encryption"].ct)]);
    const opened = open(hex(vector["skRm"]), hex(vector["info"]), sealed, hex(vector["first_encryption"].aad));
    expect(opened.toString("hex")).toBe(vector["first_encryption"].pt);
    expect(() => open(hex(vector["skRm"]), Buffer.from("other"), sealed, hex(vector["first_encryption"].aad))).toThrow();
    expect(() => open(generateKeyPair().privateKey, hex(vector["info"]), sealed, hex(vector["first_encryption"].aad))).toThrow();
    expect(() => open(hex(vector["skRm"]), hex(vector["info"]), sealed.subarray(0, 40))).toThrow();
  });
});

describe("opening the sealers' sample files", () => {
  it("has the samples of both sealers", () => {
    expect(samples.map((entry) => entry.id)).toHaveLength(10);
    expect(keyIdOf(publicKeyOf(TEST_PRIVATE))).toBe(TEST_KEYS.key_id);
  });

  for (const { id, sample } of samples.filter((entry) => entry.sample.bundle !== null && entry.sample.kind === "span")) {
    it(`${id}: opens to the span the agent set, attribute for attribute`, () => {
      const arrived = span(sample.sealed);
      const inside = span(sample.bundle!.span);
      const opened = openSpan(arrived, holding);

      expect(opened.attributes[SEAL_LABEL]).toBe("opened");
      expect(opened.attributes).not.toHaveProperty([SEAL_REASON]);
      expect(opened.attributes).not.toHaveProperty([SEAL_DIFFERENCES]);
      for (const carrier of CARRIERS) expect(opened.attributes).not.toHaveProperty([carrier]);
      // Every attribute the agent set, with its value and in its order, and nothing else.
      expect(Object.entries(unlabelled(opened.attributes))).toEqual(Object.entries(inside.attributes));
      expect(opened.status).toEqual(inside.status);
      expect(unlabelledEvents(opened.events)).toEqual(inside.events);
      expect(opened.events.every((event) => event.attributes[SEAL_LABEL] === "opened")).toBe(true);
      expect(opened.links).toEqual(inside.links);
      for (const member of ["traceId", "spanId", "parentSpanId", "name", "kind", "startTimeUnixNano", "endTimeUnixNano"] as const) {
        expect(opened[member]).toEqual(inside[member]);
      }
      // What was sealed is back: the content, the status message, the original conversation id.
      expect(opened.attributes["gen_ai.input.messages"]).toContain("Where is my order?");
      expect(opened.attributes["gen_ai.conversation.id"]).toBe("customer-8841-chat-3");
      expect(opened.attributes["server.address"]).toBe("llm.internal.example");
      expect(opened.status?.message).toContain("timed out");
      expect(arrived.attributes).not.toHaveProperty(["gen_ai.input.messages"]);
    });

    it(`${id}: the dialects read the opened span as they read the span the agent set`, () => {
      const fromSealed = normalizeSpan(openSpan(span(sample.sealed), holding));
      const fromOriginal = normalizeSpan(span(sample.bundle!.span));
      // The same steps, with the same attributes and payloads, once the label is set aside wherever it sits.
      const comparable = (events: ReturnType<typeof normalizeSpan>): unknown =>
        JSON.parse(JSON.stringify(events, (name, value) => (name === SEAL_LABEL ? undefined : typeof value === "bigint" ? String(value) : value)));
      expect(comparable(fromSealed)).toEqual(comparable(fromOriginal));
      expect(fromSealed.length).toBeGreaterThan(1); // the model call, and the error step made from its exception event
      expect(fromSealed.every((event) => event.attrs[SEAL_LABEL] === "opened")).toBe(true);
      expect(JSON.stringify(fromSealed, (_key, value) => (typeof value === "bigint" ? String(value) : value))).toContain("Where is my order?");
    });

    it(`${id}: with no key here it is passed on exactly as it arrived, labelled`, () => {
      const arrived = span(sample.sealed);
      const kept = openSpan(arrived, holdingNothing);
      expect(kept.attributes[SEAL_LABEL]).toBe("sealed");
      expect(kept.attributes[SEAL_REASON]).toBe("no_key");
      expect(unlabelled(kept.attributes)).toEqual(arrived.attributes);
      expect({ ...kept, attributes: arrived.attributes, events: unlabelledEvents(kept.events) }).toEqual(arrived);
      expect(kept.events.map((event) => [event.attributes[SEAL_LABEL], event.attributes[SEAL_REASON]])).toEqual(arrived.events.map(() => ["sealed", "no_key"]));
      expect(JSON.stringify(normalizeSpan(kept), (_key, value) => (typeof value === "bigint" ? String(value) : value))).not.toContain("Where is my order?");
    });
  }

  for (const { id, sample } of samples.filter((entry) => entry.sample.bundle !== null && entry.sample.kind === "log")) {
    it(`${id}: opens to the log record the agent emitted`, () => {
      const arrived = log(sample.sealed);
      const inside = log(sample.bundle!.logRecord);
      const opened = openLogRecord(arrived, holding);
      expect(opened.attributes[SEAL_LABEL]).toBe("opened");
      expect(opened.attributes).not.toHaveProperty([SEAL_DIFFERENCES]);
      expect(Object.entries(unlabelled(opened.attributes))).toEqual(Object.entries(inside.attributes));
      expect(opened.body).toEqual(inside.body);
      expect(opened.body).toEqual({ note: "kept for the audit", attempts: 2, cached: false, scores: [0.25, 0.75], nothing: null });
      expect({ ...opened, attributes: inside.attributes }).toEqual(inside);
      expect(arrived.body).toBeUndefined();

      const kept = openLogRecord(arrived, holdingNothing);
      expect([kept.attributes[SEAL_LABEL], kept.attributes[SEAL_REASON]]).toEqual(["sealed", "no_key"]);
      expect(kept.body).toBeUndefined();
      // The opened record's body is in the step the reader makes of it: as the payload, or beside one.
      const steps = normalizeLogRecord(opened);
      expect(steps).toHaveLength(1);
      expect([steps[0]!.payload?.input, steps[0]!.attrs["otel.body"]]).toContainEqual(inside.body);
    });
  }

  for (const { id, sample } of samples.filter((entry) => entry.sample.bundle === null)) {
    it(`${id}: content the sealer removed is labelled and otherwise untouched`, () => {
      const arrived = span(sample.sealed);
      const kept = openSpan(arrived, holding);
      expect(kept.attributes[SEAL_LABEL]).toBe("removed");
      expect(kept.attributes["sessionist.sealed.removed"]).toBe("no_key");
      expect(unlabelled(kept.attributes)).toEqual(arrived.attributes);
    });
  }
});

describe("a sealed span that does not open, or was changed on the way", () => {
  const sample = spanSample("js/span.json");
  const arrived = (): RawSpan => span(sample.sealed);

  it("leaves a span that is not sealed alone", () => {
    const plain = span(sample.bundle!.span);
    expect(openSpan(plain, holding)).toBe(plain);
    const record = log(spanSample("js/log.json").bundle!.logRecord);
    expect(openLogRecord(record, holding)).toBe(record);
  });

  it("stays sealed, with the reason, when it cannot be opened", () => {
    const wrongKey: KeyLookup = { get: () => generateKeyPair().privateKey };
    expect(openSpan(arrived(), wrongKey).attributes[SEAL_REASON]).toBe("did_not_open");

    const cut = arrived();
    cut.attributes["sessionist.sealed"] = String(cut.attributes["sessionist.sealed"]).slice(0, 200);
    expect(openSpan(cut, holding).attributes[SEAL_REASON]).toBe("did_not_open");

    const moved = { ...arrived(), spanId: "eee19b7ec3c1b175" };
    expect(openSpan(moved, holding).attributes[SEAL_REASON]).toBe("did_not_open");

    const later = arrived();
    later.attributes["sessionist.sealed.v"] = 2;
    expect(openSpan(later, holding).attributes[SEAL_REASON]).toBe("unknown_version");

    const noId = arrived();
    delete noId.attributes["sessionist.sealed.key"];
    expect(openSpan(noId, holding).attributes[SEAL_REASON]).toBe("malformed");

    for (const result of [openSpan(cut, holding), openSpan(moved, holding), openSpan(later, holding)]) {
      expect(result.attributes[SEAL_LABEL]).toBe("sealed");
      expect(result.attributes).toHaveProperty(["sessionist.sealed"]);
      expect(result.attributes).not.toHaveProperty(["gen_ai.input.messages"]);
    }
  });

  it("does not open as the other kind", () => {
    const asLog = { ...log(spanSample("js/log.json").sealed) };
    const bySpanAttributes = openSpan({ ...arrived(), attributes: asLog.attributes }, holding);
    expect(bySpanAttributes.attributes[SEAL_REASON]).toBe("did_not_open");
  });

  it("opens a span that was renamed, re-timed or given attributes on the way, and says what changed", () => {
    const changed = arrived();
    changed.name = "renamed by a collector";
    changed.endTimeUnixNano += 5n;
    changed.attributes["gen_ai.request.model"] = "gpt-4-relabelled";
    changed.attributes["collector.zone"] = "eu-1";
    const opened = openSpan(changed, holding);
    expect(opened.attributes[SEAL_LABEL]).toBe("opened");
    expect(opened.attributes[SEAL_DIFFERENCES]).toEqual(["name", "end_time", "attribute:gen_ai.request.model"]);
    expect(opened.name).toBe("renamed by a collector");
    // The sealed copy is what the agent set; what was added afterwards is kept, after it.
    expect(opened.attributes["gen_ai.request.model"]).toBe("gpt-4");
    expect(opened.attributes["collector.zone"]).toBe("eu-1");
    expect(Object.keys(unlabelled(opened.attributes)).at(-1)).toBe("collector.zone");
    expect(opened.attributes["gen_ai.input.messages"]).toContain("Where is my order?");
  });

  it("takes events and links from the sealed copy when one was dropped on the way", () => {
    const changed = arrived();
    changed.events = [];
    changed.links = [];
    const opened = openSpan(changed, holding);
    expect(opened.attributes[SEAL_DIFFERENCES]).toEqual(["events", "links"]);
    expect(unlabelledEvents(opened.events)).toEqual(span(sample.bundle!.span).events);
    expect(opened.links).toEqual(span(sample.bundle!.span).links);
  });

  it("does not report the hashed conversation id as a difference, and does report another value", () => {
    const hashed = arrived();
    expect(String(hashed.attributes["gen_ai.conversation.id"])).toMatch(/^h1:[0-9a-f]{64}$/);
    expect(openSpan(hashed, holding).attributes).not.toHaveProperty([SEAL_DIFFERENCES]);
    hashed.attributes["gen_ai.conversation.id"] = "rewritten";
    expect(openSpan(hashed, holding).attributes[SEAL_DIFFERENCES]).toEqual(["attribute:gen_ai.conversation.id"]);
  });

  it("expects the hashed form on the conversation id only: on another attribute it is a difference", () => {
    const changed = arrived();
    changed.attributes["gen_ai.request.model"] = `h1:${"a".repeat(64)}`;
    const opened = openSpan(changed, holding);
    expect(opened.attributes[SEAL_DIFFERENCES]).toEqual(["attribute:gen_ai.request.model"]);
    expect(opened.attributes["gen_ai.request.model"]).toBe("gpt-4");
  });

  it("keeps an event or a link that was added on the way, after the sealed copy's", () => {
    const inside = span(sample.bundle!.span);
    const addedEvent = { name: "collector.note", timeUnixNano: 1544712660600000000n, attributes: { "collector.zone": "eu-1" } };
    const addedLink = { traceId: "1".repeat(32), spanId: "2".repeat(16), attributes: { "collector.zone": "eu-1" } };

    const withMore = arrived();
    withMore.events = [...withMore.events, addedEvent];
    withMore.links = [...withMore.links, addedLink];
    const opened = openSpan(withMore, holding);
    expect(opened.attributes[SEAL_DIFFERENCES]).toEqual(["events", "links"]);
    expect(unlabelledEvents(opened.events)).toEqual([...inside.events, addedEvent]);
    expect(opened.events.every((event) => event.attributes[SEAL_LABEL] === "opened")).toBe(true);
    expect(opened.links).toEqual([...inside.links, addedLink]);

    // The agent's own event was dropped on the way and another was added: both are in the opened span.
    const swapped = arrived();
    swapped.events = [addedEvent];
    expect(unlabelledEvents(openSpan(swapped, holding).events)).toEqual([...inside.events, addedEvent]);
  });

  it("reports a readable attribute of an event that was changed on the way, and keeps the sealed copy's value", () => {
    const changed = arrived();
    expect(changed.events[0]!.attributes["exception.type"]).toBe("TimeoutError");
    changed.events[0]!.attributes["exception.type"] = "RelabelledError";
    changed.events[0]!.attributes["collector.zone"] = "eu-1";
    const opened = openSpan(changed, holding);
    expect(opened.attributes[SEAL_DIFFERENCES]).toEqual(["event:0:attribute:exception.type"]);
    expect(opened.events[0]!.attributes["exception.type"]).toBe("TimeoutError");
    expect(opened.events[0]!.attributes["exception.message"]).toContain("no answer from");
    expect(opened.events[0]!.attributes["collector.zone"]).toBe("eu-1");
  });

  it("says so when the sealer removed content that was added to the span after it was sealed", () => {
    // The sealer marks such a span beside its bundle (format section 5): the bundle opens, and what was added is gone.
    const marked = arrived();
    marked.attributes["sessionist.sealed.removed"] = "error";
    const opened = openSpan(marked, holding);
    expect(opened.attributes[SEAL_LABEL]).toBe("opened");
    expect(opened.attributes[SEAL_DIFFERENCES]).toEqual(["content_removed_after_sealing"]);
    expect(opened.attributes["sessionist.sealed.removed"]).toBe("error");
    expect(opened.attributes["gen_ai.input.messages"]).toContain("Where is my order?");
  });

  it("labels content the sealer removed after a failure as removed, and keeps the sealer's word for why", () => {
    const failed = span(spanSample("js/span-removed-no-key.json").sealed);
    failed.attributes["sessionist.sealed.removed"] = "error";
    const kept = openSpan(failed, holding);
    expect(kept.attributes[SEAL_LABEL]).toBe("removed");
    expect(kept.attributes["sessionist.sealed.removed"]).toBe("error");
    expect(kept.attributes).not.toHaveProperty([SEAL_REASON]);
  });
});

describe("the encrypted value of a step that stays sealed", () => {
  const sample = spanSample("js/span.json");

  it("is kept in the step's payload and named as relocated, and the attributes keep the structure", () => {
    const arrived = span(sample.sealed);
    const value = arrived.attributes["sessionist.sealed"];
    expect(typeof value).toBe("string");
    const events = eventsFromSpan(arrived, holdingNothing);
    const carrying = events.filter((event) => event.payload?.sealed !== undefined);
    expect(carrying.length).toBeGreaterThan(0);
    for (const event of events) expect(event.attrs).not.toHaveProperty(["sessionist.sealed"]);
    for (const event of carrying) {
      expect(event.payload).toEqual({ sealed: value });
      expect(event.attrs["sessionist.relocated_attrs"]).toEqual(["sessionist.sealed"]);
      expect(event.attrs["sessionist.payload_source"]).toBe("sealed");
      expect(event.attrs["sessionist.sealed.v"]).toBe(1);
      expect(event.attrs["sessionist.sealed.key"]).toBe(TEST_KEYS.key_id);
      expect(event.attrs["sessionist.sealed.bytes"]).toBe(2669);
      expect([event.attrs[SEAL_LABEL], event.attrs[SEAL_REASON]]).toEqual(["sealed", "no_key"]);
    }

    const record = log(spanSample("js/log.json").sealed);
    const fromLog = eventsFromLogRecord(record, holdingNothing);
    expect(fromLog).toHaveLength(1);
    expect(fromLog[0]!.payload).toEqual({ sealed: record.attributes["sessionist.sealed"] });
    expect(fromLog[0]!.attrs).not.toHaveProperty(["sessionist.sealed"]);
  });

  it("leaves an opened step and a step that was never sealed exactly as they are", () => {
    const opened = normalizeSpan(openSpan(span(sample.sealed), holding));
    expect(eventsFromSpan(span(sample.sealed), holding)).toEqual(opened);
    const plain = normalizeSpan(span(sample.bundle!.span));
    for (const event of plain) expect(sealedValueToPayload(event)).toBe(event);
    expect(eventsFromSpan(span(sample.bundle!.span), holding)).toEqual(plain);
  });

  it("is stored whole, is read back whole, and is not indexed for search", () => {
    const dir = mkdtempSync(join(tmpdir(), "sessionist-sealed-payload-"));
    const db = openDb(dir);
    try {
      const arrived = span(sample.sealed);
      const value = String(arrived.attributes["sessionist.sealed"]);
      const events = eventsFromSpan(arrived, holdingNothing);
      const store = new SessionStore(db, dir);
      store.createSession({ id: "sess-kept-sealed", startedAt: events[0]!.ts, service: "demo", meta: {} });
      store.appendEvents("sess-kept-sealed", events);

      const stored = listEvents(db, "sess-kept-sealed", { limit: 50 }).events;
      const at = stored.find((event) => event.hasPayload)!;
      expect(JSON.stringify(stored.map((event) => event.attrs))).not.toContain(value.slice(0, 40));
      expect(getEventPayload(db, dir, "sess-kept-sealed", at.seq)).toEqual({ sealed: value });

      // A run of letters and digits from the encrypted value finds nothing; the step's name still does.
      const word = /[A-Za-z0-9]{12,}/.exec(value)![0];
      expect(searchSessions(db, word).sessions).toEqual([]);
      expect(searchSessions(db, at.name.split(/\s+/)[0]!).sessions.map((session) => session.id)).toEqual(["sess-kept-sealed"]);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the keys held on this machine", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "sessionist-keys-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env["SESSIONIST_DATA_DIR"];
  });

  it("makes a key in a folder and a file only the user can read, and reads it back", () => {
    const made = createKey(dir, new Date("2026-12-19T10:00:00Z"));
    expect(made.publicKey).toMatch(/^sessionist_pk1_[A-Za-z0-9_-]{43}$/);
    expect(made.hashSecret).toMatch(/^sessionist_hs1_[A-Za-z0-9_-]{43}$/);
    expect(made.privateKey).toMatch(/^sessionist_sk1_[A-Za-z0-9_-]{43}$/);
    expect(keyIdOf(publicKeyOf(privateKeyBytes(made)))).toBe(made.keyId);
    if (process.platform !== "win32") {
      expect(statSync(keysDir(dir)).mode & 0o777).toBe(0o700);
      expect(statSync(join(keysDir(dir), `${made.keyId}.json`)).mode & 0o777).toBe(0o600);
    }
    const second = createKey(dir, new Date("2026-12-20T10:00:00Z"));
    expect(loadKeys(dir).map((held) => held.keyId)).toEqual([second.keyId, made.keyId]);
    expect(loadKeys(dir)[1]).toEqual(made);
  });

  it("leaves out a file that is not a key, and a key whose halves do not belong together opens nothing", () => {
    const made = loadKeys(dir)[0]!;
    writeFileSync(join(keysDir(dir), "notes.json"), "{}");
    writeFileSync(join(keysDir(dir), "broken.json"), "not json");
    const other = generateKeyPair();
    const mismatched = { v: 1, key_id: "x", created: "2026-12-21T00:00:00Z", public_key: `sessionist_pk1_${other.publicKey.toString("base64url")}`, hash_secret: made.hashSecret, private_key: made.privateKey };
    writeFileSync(join(keysDir(dir), "mismatched.json"), JSON.stringify(mismatched));
    expect(loadKeys(dir)).toHaveLength(3);
    const ring = new KeyRing(dir);
    expect(ring.get(keyIdOf(other.publicKey))).toBeUndefined();
    expect(ring.get(made.keyId)?.equals(privateKeyBytes(made))).toBe(true);
  });

  it("finds a key made while the sink is running, looking again at most every two seconds", () => {
    let now = 0;
    const fresh = mkdtempSync(join(tmpdir(), "sessionist-ring-"));
    try {
      const ring = new KeyRing(fresh, () => now);
      expect(ring.get("0000000000000000")).toBeUndefined();
      const made = createKey(fresh);
      now = 1000;
      expect(ring.get(made.keyId)).toBeUndefined();
      now = 2500;
      expect(ring.get(made.keyId)?.equals(privateKeyBytes(made))).toBe(true);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it("holds no key and says so once when the keys folder cannot be read, and never fails what arrives", () => {
    const fresh = mkdtempSync(join(tmpdir(), "sessionist-ring-"));
    try {
      writeFileSync(keysDir(fresh), "not a folder");
      expect(keysFolderProblem(fresh)).toBe("ENOTDIR");
      expect(loadKeys(fresh)).toEqual([]);
      let now = 0;
      const said: string[] = [];
      const ring = new KeyRing(fresh, () => now, (line) => said.push(line));
      const kept = openSpan(span(spanSample("js/span.json").sealed), ring);
      expect([kept.attributes[SEAL_LABEL], kept.attributes[SEAL_REASON]]).toEqual(["sealed", "no_key"]);
      now = 5000;
      expect(ring.get(TEST_KEYS.key_id)).toBeUndefined();
      now = 10000;
      expect(ring.get(TEST_KEYS.key_id)).toBeUndefined();
      expect(said).toHaveLength(1);
      expect(said[0]).toContain("ENOTDIR");
      expect(said[0]).toContain(keysDir(fresh));
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it("`key show` says the keys folder cannot be read, and does not say that no key is held", () => {
    const fresh = mkdtempSync(join(tmpdir(), "sessionist-cli-"));
    process.env["SESSIONIST_DATA_DIR"] = fresh;
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void out.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => void err.push(args.join(" ")));
    const before = process.exitCode;
    try {
      writeFileSync(keysDir(fresh), "not a folder");
      keyCommand("show", false);
      expect(process.exitCode).toBe(1);
      expect(err.join("\n")).toContain("cannot be read (ENOTDIR)");
      expect(out.join("\n")).not.toContain("No key is held here yet");
    } finally {
      process.exitCode = before;
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it("opens a span sealed to a key the ring holds", () => {
    const fresh = mkdtempSync(join(tmpdir(), "sessionist-ring-"));
    try {
      const body = { v: 1, key_id: TEST_KEYS.key_id, created: "2026-12-19T00:00:00Z", public_key: TEST_KEYS.public_key, hash_secret: `sessionist_hs1_${Buffer.alloc(32).toString("base64url")}`, private_key: TEST_KEYS.private_key };
      createKey(fresh);
      writeFileSync(join(keysDir(fresh), `${TEST_KEYS.key_id}.json`), JSON.stringify(body));
      const opened = openSpan(span(spanSample("python/span.json").sealed), new KeyRing(fresh));
      expect(opened.attributes[SEAL_LABEL]).toBe("opened");
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  it("`key create` prints the two values for the agent and never the private key; `key show` prints them again", () => {
    const fresh = mkdtempSync(join(tmpdir(), "sessionist-cli-"));
    process.env["SESSIONIST_DATA_DIR"] = fresh;
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => void lines.push(args.join(" ")));
    try {
      keyCommand("show", false);
      expect(lines.join("\n")).toContain("No key is held here yet");
      lines.length = 0;

      keyCommand("create", false);
      const made = loadKeys(fresh)[0]!;
      const text = lines.join("\n");
      expect(text).toContain(`SESSIONIST_SEAL_PUBLIC_KEY=${made.publicKey}`);
      expect(text).toContain(`SESSIONIST_SEAL_HASH_SECRET=${made.hashSecret}`);
      expect(text).toContain(join(keysDir(fresh), `${made.keyId}.json`));
      expect(text).not.toContain("sessionist_sk1_");
      lines.length = 0;

      keyCommand("show", true);
      const shown = JSON.parse(lines.join("\n")) as Record<string, string>[];
      expect(shown).toHaveLength(1);
      expect(shown[0]).toEqual({ keyId: made.keyId, created: made.created, publicKey: made.publicKey, hashSecret: made.hashSecret, file: join(keysDir(fresh), `${made.keyId}.json`) });
      expect(JSON.stringify(shown)).not.toContain("sessionist_sk1_");
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });
});

describe("the label in the MCP timeline", () => {
  it("shows on a step that arrived sealed without asking for attributes, and on no other", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sessionist-mcp-sealed-"));
    const db = openDb(dir);
    try {
      const store = new SessionStore(db, dir);
      store.createSession({ id: "sess-sealed", startedAt: "2026-01-01T00:00:00.000000000Z", service: "demo", meta: {} });
      store.appendEvents("sess-sealed", [
        makeEvent({ ts: "2026-01-01T00:00:01.000000000Z", attrs: { [SEAL_LABEL]: "opened" } }),
        makeEvent({ ts: "2026-01-01T00:00:02.000000000Z", attrs: { [SEAL_LABEL]: "sealed", [SEAL_REASON]: "no_key" } }),
        makeEvent({ ts: "2026-01-01T00:00:03.000000000Z", attrs: { [SEAL_LABEL]: "removed" } }),
        makeEvent({ ts: "2026-01-01T00:00:04.000000000Z" }),
      ]);
      store.finalizeSession("sess-sealed", "idle_gap");
      const server = createMcpServer({
        source: db,
        dataDir: dir,
        version: "test",
        info: { otlpPort: 4318, apiPort: 4319, sink: async () => undefined, service: () => ({ supported: false, platform: "test" as NodeJS.Platform, installed: false }), command: "npx sessionist", updateCommand: "npx sessionist update" },
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: "test-agent", version: "0.0.0" });
      await client.connect(clientTransport);
      const result = await client.callTool({ name: "get_session", arguments: { sessionId: "sess-sealed" } });
      const timeline = JSON.parse((result.content as { text: string }[])[0]!.text) as { events: Record<string, unknown>[] };
      expect(timeline.events.map((event) => [event["seal"], event["sealReason"]])).toEqual([
        ["opened", undefined],
        ["sealed", "no_key"],
        ["removed", undefined],
        [undefined, undefined],
      ]);
      expect(timeline.events[0]).not.toHaveProperty("attrs");
      const description = (await client.listTools()).tools.find((tool) => tool.name === "get_session")?.description ?? "";
      expect(description).toContain("`seal`");
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
