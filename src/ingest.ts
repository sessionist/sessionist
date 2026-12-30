// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// From what the receiver decoded to what the assembler stores, in one place so that the sink
// and the tests run the same steps: open what arrived sealed when its key is held here, let the
// dialects read it, and keep a value that stayed sealed in the step's payload.

import { normalizeLogRecord, normalizeSpan } from "./normalize/index.js";
import type { NormalizedEvent } from "./normalize/types.js";
import type { RawLogRecord, RawSpan } from "./receiver/raw-span.js";
import type { KeyLookup } from "./sealed/keys.js";
import { openLogRecord, openSpan } from "./sealed/open.js";
import { sealedValueToPayload } from "./sealed/payload.js";

export function eventsFromSpan(span: RawSpan, keys: KeyLookup): NormalizedEvent[] {
  return normalizeSpan(openSpan(span, keys)).map(sealedValueToPayload);
}

export function eventsFromLogRecord(log: RawLogRecord, keys: KeyLookup): NormalizedEvent[] {
  return normalizeLogRecord(openLogRecord(log, keys)).map(sealedValueToPayload);
}
