# Sealed runs

A sealer is a small package that runs inside your agent's process. Before a span or a log
record is exported, it encrypts the content (prompts, model output, tool arguments and results)
to a public key, and leaves the structure readable: names, timing, parent and child, token
counts, model names. Every exporter your agent has then sends the sealed form. Only the holder
of the private key can read what was said.

Sessionist holds that private key on your machine and opens sealed runs as they arrive.

## Set it up

**1. Make a key pair.**

```
npx sessionist key create
```

This keeps the private key in the data folder (`~/.sessionist/keys/`, readable by you only) and
prints two values for the agent's environment:

```
SESSIONIST_SEAL_PUBLIC_KEY=sessionist_pk1_...
SESSIONIST_SEAL_HASH_SECRET=sessionist_hs1_...
```

`sessionist key show` prints them again. The private key is never printed.

**2. Add the sealer to the agent.**

Python (`pip install sessionist`):

```python
from sessionist.seal import install

install()  # after your tracer provider and your logger provider are set up
```

JavaScript (`npm install @sessionist/seal`):

```ts
import { SealingSpanProcessor } from "@sessionist/seal";

// where your setup lists its span processors, after the others
spanProcessors: [...yourOtherProcessors, new SealingSpanProcessor()]
```

Each package's own README covers log records, what happens with no key, and the versions of the
OpenTelemetry SDK it works with.

**3. Run the agent** with the two values set, exporting to Sessionist as before.

## What you see

Every step that arrived sealed carries the attribute `sessionist.seal`. The viewer shows it as a
badge, and the MCP timeline (`get_session`) shows it as `seal` on the step.

| `sessionist.seal` | What it means |
|---|---|
| `opened` | This machine held the key. The step reads as the agent set it: content, status message, and the original conversation id. |
| `sealed` | The content is still encrypted and is not readable here. The step shows structure only, and `sessionist.seal_reason` says why. The encrypted value is kept as the step's payload (`payload.sealed`), named in `sessionist.relocated_attrs` like any content that moved there, so it is never in the step's attributes. |
| `removed` | The sealer could not seal the content, so it removed it before sending. It cannot be recovered. `sessionist.sealed.removed`, the attribute the sealer sent, says which it was: `no_key` (the sealer had no public key) or `error` (sealing that step failed). |

`sessionist.seal_reason`, on a step that stayed sealed:

| Value | Why it did not open |
|---|---|
| `no_key` | No key with that id is held on this machine. |
| `did_not_open` | The key held here did not open it: the value was cut short on the way, moved from another span, or sealed to a different key. |
| `unknown_version` | It was sealed in a format version this release does not read. |
| `malformed` | It opened, but what it held could not be read as a span. |

When something between the agent and Sessionist changed a sealed span on the way (renamed it,
shifted its time, rewrote an attribute that stays readable), the span still opens, and
`sessionist.seal_differences` lists what differed from the sealed copy, for example `name`,
`attribute:gen_ai.request.model` or `event:0:attribute:exception.type`. The sealed copy is what
the agent set. Where an attribute differs, the opened step shows the sealed copy's value; its
name, times and other structure are shown as they arrived. An attribute, an event or a link that
was added on the way is kept, after the agent's own. `content_removed_after_sealing` in that
list means a span processor in the agent put content on the span after the sealer had sealed it,
and the sealer removed it: the step reads as the agent's span stood when it was sealed.

## Things to know

- **A run stored while its key was missing stays sealed.** Recorded steps are never edited, so
  adding the key afterwards does not open a run that is already stored. Runs that arrive after
  the key is in place open.
- **Back up the key file.** Without it, runs sealed to that key cannot be opened by anyone.
- **Several keys can be held.** `key create` adds one and replaces none; each sealed step names
  the key it was sealed to. A key made while Sessionist is running is found without a restart.
- **A sealed step keeps its place in the run.** Its name, timing and position are readable, and
  with the hashing secret set its conversation is too, so a run that is not opened here is still
  one run with the right shape.
- **What stays readable is a fixed list.** It is in the sealers' repository, with the format:
  [readable.json](https://github.com/sessionist/seal/blob/main/format/readable.json) and
  [format/README.md](https://github.com/sessionist/seal/blob/main/format/README.md).
- **Sessionist only opens.** It contains no code that seals, and it does not depend on either
  sealer package.
