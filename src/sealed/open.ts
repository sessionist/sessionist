// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// The opening step: between the receiver and the dialects, a span or log record that arrived
// sealed is put back as the agent set it, when this machine holds the key it was sealed to.
//
// The sealed format is our own, defined in the sealers' repository (format/README.md there,
// section 6 for opening). It is not a dialect and not a framework reading: a sealed span is an
// ordinary span whose content was encrypted before it was exported, and once opened it goes to
// the dialects like any other.
//
// Nothing is dropped and nothing is invented. A span that cannot be opened is passed on exactly
// as it arrived. Every span that arrived sealed is labelled, so a reader always knows:
//
//   sessionist.seal              "opened"   opened here; the attributes are the agent's own
//                                "sealed"   still sealed; sessionist.seal_reason says why
//                                "removed"  the sealer could not seal the content and removed it;
//                                           sessionist.sealed.removed, as sent, says which:
//                                           "no_key" or "error"
//   sessionist.seal_reason       "no_key" | "did_not_open" | "unknown_version" | "malformed"
//   sessionist.seal_differences  what differed between the span that arrived and the sealed
//                                copy of it, when anything did
//
// The label and the reason are also put on each of the span's events, because a dialect makes a
// step of its own from some of them (an exception, for one) and that step must say it too.

import { decodeLogsJson, decodeTracesJson } from "../receiver/decode-json.js";
import type { AttrValue, Attrs, RawLogRecord, RawSpan, RawSpanEvent, RawSpanLink } from "../receiver/raw-span.js";
import { open } from "./hpke.js";
import type { KeyLookup } from "./keys.js";

export const SEAL_LABEL = "sessionist.seal";
export const SEAL_REASON = "sessionist.seal_reason";
export const SEAL_DIFFERENCES = "sessionist.seal_differences";

const SEALED = "sessionist.sealed";
const SEALED_VERSION = "sessionist.sealed.v";
const SEALED_KEY = "sessionist.sealed.key";
const SEALED_BYTES = "sessionist.sealed.bytes";
const REMOVED = "sessionist.sealed.removed";

/** The four attributes that carry a bundle. They are dropped once the bundle is opened. */
const CARRIERS: ReadonlySet<string> = new Set([SEALED, SEALED_VERSION, SEALED_KEY, SEALED_BYTES]);
const FORMAT_VERSION = 1;
const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);
/** A conversation id the sealer replaced with a keyed hash: the one difference that is expected. */
const CONVERSATION_ID = "gen_ai.conversation.id";
const HASH_FORM = /^h1:[0-9a-f]{64}$/;

type Reason = "no_key" | "did_not_open" | "unknown_version" | "malformed";

/** The bundle as parsed JSON, or the reason the span stays sealed. Only decryption can refuse a well-formed value. */
function openBundle(attributes: Attrs, kind: "span" | "log", traceId: string, spanId: string, keys: KeyLookup): Record<string, unknown> | Reason {
  if (attributes[SEALED_VERSION] !== FORMAT_VERSION) return "unknown_version";
  const keyId = attributes[SEALED_KEY];
  const value = attributes[SEALED];
  if (typeof keyId !== "string" || typeof value !== "string") return "malformed";
  const privateKey = keys.get(keyId);
  if (privateKey === undefined) return "no_key";

  let plaintext: Buffer;
  try {
    const info = Buffer.from(`sessionist.sealed/${FORMAT_VERSION} ${kind} ${traceId} ${spanId}`, "ascii");
    plaintext = open(privateKey, info, Buffer.from(value, "base64"));
  } catch {
    return "did_not_open"; // cut short, moved from another span, or sealed to a different key
  }
  try {
    const bundle = JSON.parse(plaintext.toString("utf8")) as unknown;
    if (bundle === null || typeof bundle !== "object" || Array.isArray(bundle)) return "malformed";
    if ((bundle as Record<string, unknown>)["v"] !== FORMAT_VERSION) return "malformed";
    return bundle as Record<string, unknown>;
  } catch {
    return "malformed";
  }
}

/**
 * The attributes of the opened form: the bundle's, in the bundle's order, then any that arrived
 * and are not in the bundle, which were added after sealing.
 */
function merge(inside: Attrs, arrived: Attrs): Attrs {
  const out: Attrs = { ...inside };
  for (const [key, value] of Object.entries(arrived)) {
    if (!CARRIERS.has(key) && !Object.hasOwn(out, key)) out[key] = value;
  }
  return out;
}

const same = (a: AttrValue | undefined, b: AttrValue | undefined): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Names of readable attributes whose value outside differs from the sealed copy. `where` places
 *  them: empty for the span or log record itself, `event:<index>:` or `link:<index>:` otherwise. */
function attributeDifferences(inside: Attrs, arrived: Attrs, where = ""): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(arrived)) {
    if (CARRIERS.has(key) || !Object.hasOwn(inside, key) || same(inside[key], value)) continue;
    if (key === CONVERSATION_ID && typeof value === "string" && HASH_FORM.test(value) && typeof inside[key] === "string") continue;
    out.push(`${where}attribute:${key}`);
  }
  return out;
}

/**
 * The events of the opened span. Each event of the sealed copy takes the event that arrived with
 * the same name and time, when there is one, and that event's attributes are put back as a
 * span's are. An event of the sealed copy that did not arrive was dropped on the way, and the
 * sealed copy stands. An event that arrived and is not in the sealed copy was added after
 * sealing; it is kept, after the sealed copy's events, as an added attribute is.
 */
function putBackEvents(inside: RawSpanEvent[], arrived: RawSpanEvent[], differences: string[]): RawSpanEvent[] {
  const left = [...arrived];
  const out = inside.map((sealed, index) => {
    const at = left.findIndex((event) => event.name === sealed.name && event.timeUnixNano === sealed.timeUnixNano);
    if (at === -1) return sealed;
    const match = left.splice(at, 1)[0]!;
    differences.push(...attributeDifferences(sealed.attributes, match.attributes, `event:${index}:`));
    return { ...match, attributes: merge(sealed.attributes, match.attributes) };
  });
  return [...out, ...left];
}

/** The links of the opened span, by the same rule as its events, matched by the ids they point at. */
function putBackLinks(inside: RawSpanLink[], arrived: RawSpanLink[], differences: string[]): RawSpanLink[] {
  const left = [...arrived];
  const out = inside.map((sealed, index) => {
    const at = left.findIndex((link) => link.traceId === sealed.traceId && link.spanId === sealed.spanId);
    if (at === -1) return sealed;
    const match = left.splice(at, 1)[0]!;
    differences.push(...attributeDifferences(sealed.attributes, match.attributes, `link:${index}:`));
    return { ...match, attributes: merge(sealed.attributes, match.attributes) };
  });
  return [...out, ...left];
}

function labelled(attributes: Attrs, label: string, more: Attrs = {}): Attrs {
  return { ...attributes, [SEAL_LABEL]: label, ...more };
}

/** A span's events with their span's label, so a step a dialect derives from one event carries it too. */
function labelledEvents(events: RawSpanEvent[], label: string, more: Attrs = {}): RawSpanEvent[] {
  return events.map((event) => ({ ...event, attributes: labelled(event.attributes, label, more) }));
}

export function openSpan(span: RawSpan, keys: KeyLookup): RawSpan {
  const arrived = span.attributes;
  if (!Object.hasOwn(arrived, SEALED)) {
    return Object.hasOwn(arrived, REMOVED) ? { ...span, attributes: labelled(arrived, "removed"), events: labelledEvents(span.events, "removed") } : span;
  }
  const stays = (reason: Reason): RawSpan => ({
    ...span,
    attributes: labelled(arrived, "sealed", { [SEAL_REASON]: reason }),
    events: labelledEvents(span.events, "sealed", { [SEAL_REASON]: reason }),
  });

  const bundle = openBundle(arrived, "span", span.traceId, span.spanId, keys);
  if (typeof bundle === "string") return stays(bundle);
  let inside: RawSpan | undefined;
  try {
    inside = decodeTracesJson(JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [bundle["span"]] }] }] }))[0];
  } catch {
    inside = undefined;
  }
  if (inside === undefined || inside.traceId !== span.traceId || inside.spanId !== span.spanId) return stays("malformed");

  const differences: string[] = [];
  if (inside.name !== span.name) differences.push("name");
  if (inside.kind !== span.kind) differences.push("kind");
  if (inside.parentSpanId !== span.parentSpanId) differences.push("parent");
  if (inside.startTimeUnixNano !== span.startTimeUnixNano) differences.push("start_time");
  if (inside.endTimeUnixNano !== span.endTimeUnixNano) differences.push("end_time");
  if ((inside.status?.code ?? 0) !== (span.status?.code ?? 0)) differences.push("status_code");
  differences.push(...attributeDifferences(inside.attributes, arrived));

  // "events" and "links" say that their number, names, times or ids differ from the sealed copy.
  // A readable attribute of one that was changed on the way is reported by its place.
  const sameEvents = inside.events.length === span.events.length && inside.events.every((event, i) => event.name === span.events[i]?.name && event.timeUnixNano === span.events[i]?.timeUnixNano);
  if (!sameEvents) differences.push("events");
  const events = putBackEvents(inside.events, span.events, differences);
  const sameLinks = inside.links.length === span.links.length && inside.links.every((link, i) => link.traceId === span.links[i]?.traceId && link.spanId === span.links[i]?.spanId);
  if (!sameLinks) differences.push("links");
  const links = putBackLinks(inside.links, span.links, differences);
  // A sealer that was handed more content for a span it had already sealed removed that content
  // and said so beside the bundle (format section 5). The opened span says it too.
  if (Object.hasOwn(arrived, REMOVED)) differences.push("content_removed_after_sealing");

  const opened: RawSpan = {
    ...span,
    attributes: labelled(merge(inside.attributes, arrived), "opened", differences.length > 0 ? { [SEAL_DIFFERENCES]: differences } : {}),
    events: labelledEvents(events, "opened"),
    links,
  };
  const message = inside.status?.message;
  if (message !== undefined && message !== "") opened.status = { code: span.status?.code ?? inside.status?.code ?? 0, message };
  return opened;
}

export function openLogRecord(log: RawLogRecord, keys: KeyLookup): RawLogRecord {
  const arrived = log.attributes;
  if (!Object.hasOwn(arrived, SEALED)) {
    return Object.hasOwn(arrived, REMOVED) ? { ...log, attributes: labelled(arrived, "removed") } : log;
  }
  const stays = (reason: Reason): RawLogRecord => ({ ...log, attributes: labelled(arrived, "sealed", { [SEAL_REASON]: reason }) });

  const bundle = openBundle(arrived, "log", log.traceId ?? ZERO_TRACE_ID, log.spanId ?? ZERO_SPAN_ID, keys);
  if (typeof bundle === "string") return stays(bundle);
  let inside: RawLogRecord | undefined;
  try {
    inside = decodeLogsJson(JSON.stringify({ resourceLogs: [{ scopeLogs: [{ logRecords: [bundle["logRecord"]] }] }] }))[0];
  } catch {
    inside = undefined;
  }
  if (inside === undefined || inside.traceId !== log.traceId || inside.spanId !== log.spanId) return stays("malformed");

  const differences: string[] = [];
  if (inside.timeUnixNano !== log.timeUnixNano) differences.push("time");
  if (inside.observedTimeUnixNano !== log.observedTimeUnixNano) differences.push("observed_time");
  if (inside.severityNumber !== log.severityNumber) differences.push("severity_number");
  if (inside.severityText !== log.severityText) differences.push("severity_text");
  if (inside.eventName !== log.eventName) differences.push("event_name");
  differences.push(...attributeDifferences(inside.attributes, arrived));

  const opened: RawLogRecord = {
    ...log,
    attributes: labelled(merge(inside.attributes, arrived), "opened", differences.length > 0 ? { [SEAL_DIFFERENCES]: differences } : {}),
  };
  if (inside.body !== undefined) opened.body = inside.body;
  return opened;
}
