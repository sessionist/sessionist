// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Sessionist

// A step that stays sealed still carries the encrypted value itself, `sessionist.sealed`. It is
// content, the agent's prompts and results in encrypted form, and it can be megabytes. So it is
// kept the way all content is kept: out of the step's attributes and in its payload, where a
// read is capped and a body loads only when asked for. `sessionist.relocated_attrs` names it, as
// it names every attribute that moved. The other three carrier attributes (the format version,
// the key id and the size) stay in the attributes: they are structure.
//
// Nothing is dropped: the value is in the payload exactly as it arrived.

import type { NormalizedEvent } from "../normalize/types.js";

const SEALED = "sessionist.sealed";

/** `sessionist.payload_source` on a step whose only payload is the encrypted value. */
export const SEALED_PAYLOAD_SOURCE = "sealed";

export function sealedValueToPayload(event: NormalizedEvent): NormalizedEvent {
  const value = event.attrs[SEALED];
  if (typeof value !== "string") return event;
  const attrs = { ...event.attrs };
  delete attrs[SEALED];
  const listed = attrs["sessionist.relocated_attrs"];
  attrs["sessionist.relocated_attrs"] = [...(Array.isArray(listed) ? (listed as unknown[]) : []), SEALED];
  if (attrs["sessionist.payload_source"] === undefined) attrs["sessionist.payload_source"] = SEALED_PAYLOAD_SOURCE;
  return { ...event, attrs, payload: { ...event.payload, sealed: value } };
}
