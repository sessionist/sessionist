# Agent guide

For coding agents working in this repository.

Using Sessionist does not require this repo: `npx -y sessionist setup` installs it as a
login service and attaches your coding agent, `npx sessionist` runs it in a terminal, and
[llms.txt](llms.txt) is the usage guide. Everything below is for changing the code.

## What this is

A local OpenTelemetry sink a coding agent can read. An agent's OTLP exporter points at
`localhost`; Sessionist stores every run as a session in SQLite and exposes it to coding
agents over a read-only MCP server and to people in a web viewer. A session can be written
out as a file and imported into another store. It reads one wire format, the current OpenTelemetry GenAI semantic
conventions, and adapts to no framework.

## Rules that bind code

- **Never invent data.** A field absent from the telemetry is absent. No placeholder values,
  no defaulted counts, no synthesized timestamps.
- **Never drop data.** Unrecognized spans and attributes are preserved verbatim as
  passthrough events.
- **Sessions are immutable.** No code path edits, reorders, or deletes committed events.
  Derived data goes in the `annotations` table under a namespaced source.
- **No gates, and two named requests.** No accounts, license checks, or upsell UI. The only
  pointers out of the tool are two links in the viewer's footer, to the support page and to
  the Pro page, and the support address in `--help`; neither link describes a product, and
  nothing else is added. The sink
  makes two outbound requests of its own, each at most daily and each with an off switch: an
  update check against the npm registry, and a usage report whose fields are a
  closed list of counts and fixed words (`src/usage/report.ts`, `docs/usage-stats.md`).
  Nothing from inside a session may ever be added to that report, and a new field is a
  `schema` bump and a changelog line. Everything else is refused; `--offline` disables all
  egress.
- **Core knows wire formats, not clients.** Nothing recognizes or special-cases a particular
  framework, prompt template, or chat client.
- **No content policy.** Nothing inspects, filters, or restricts what a session contains.
- **MCP mirrors the Query API.** Tools are read-only and stay at one-to-one parity with
  `src/api/query.ts`; no new tool without a reason.
- **License headers** (`MIT`) on every source file; the whole repository is MIT.
  The mark is unregistered: never emit (R) or claim registration, and never grant the name or
  mark in code or docs; TRADEMARK.md governs them.

## Layout

```
src/receiver    OTLP endpoint (protobuf and JSON)
src/normalize   dialects; one file each, registered in index.ts
src/assemble    session grouping
src/store       SQLite schema, migrations, blob spillover
src/api         Query API, the only read path
src/mcp         MCP server over the Query API
src/exporters   session-file
src/cli         commands, setup, service
src/service     start-at-login units (launchd, systemd --user)
src/install     the launcher: the one file the login service and the coding agent both run
skills/         the sessionist-connect skill, shipped in the package
player/         React viewer; talks to the Query API only
fixtures/spec   test corpus, generated — never edit by hand
tools/spec-emitter  generates the corpus from the pinned conventions
```

Dialects are a registry: a small interface, a directory of implementations, an index that
registers them. Adding one never requires editing core pipeline code. There is one export
format, the session file, so `src/exporters` holds it and no registry.

## Commands

```
npm install
npm run typecheck
npm test            # headers, server build, full suite
npm run build       # CLI + viewer + skill into dist/
npm run fixtures    # regenerate fixtures/spec from tools/spec-emitter
npm run dev -- …    # run the CLI from source
```

The login service on a development machine runs this checkout's `dist/`, through the
launcher, not the npx cache, so a restart alone never brings new code. To move the running
sink onto the working tree: `npm run build`, then `node dist/bin.js update` (a release has
already built, so only the second step is needed after one). The viewer offers the same
restart as one action once the version in `package.json` beside `dist/` is newer than the
running sink; before a build it shows the command instead. `update` never takes a working
launcher away from another install; `node dist/bin.js setup` is what points the service and
the coding agent at this checkout. Build with `npm run build`, never `npm run build:server`
on its own: that one empties `dist/`, viewer and skill included.

`scripts/rehearse-upgrade.mjs` installs, upgrades and moves the package under a real
supervisor. It registers the real login service on the real ports, so it is for a machine
that can be thrown away (a fresh virtual machine, a hosted runner) and refuses anywhere else.
Nothing runs it automatically.

## Testing

- The specification is the oracle. The corpus under `fixtures/spec/` is generated by the spec
  emitter from the pinned conventions commit; adding a convention feature means adding a
  scenario, regenerating, and stating the expected reading in `tests/normalize.test.ts`.
  [fixtures/README.md](fixtures/README.md) documents the layout, every scenario, and the
  regeneration rules; the corpus is MIT like everything else, so other tools can test against it.
- Hand-assembled OTLP bytes are forbidden; the SDK encodes.
- Framework recordings are not test inputs. If a framework deviates from the convention,
  file an issue against the framework; never change the reader to fit it.
- The fidelity property must hold over every scenario; the malformed batches must degrade
  gracefully; the session file must round-trip byte-equal.
- Tests never touch the developer's machine: no real `claude` CLI, no real `launchctl`, no
  writes outside a temp directory.

## Comments

One-sentence file headers. Comments state a technical constraint a maintainer needs, in one
or two lines; no history, no rationale essays, no references to planning documents.

## Definition of done

`npm run typecheck` and `npm test` pass. No new runtime dependency without a stated reason.
Any change to the session file format, the Query API shapes, or the annotations model is a
public-contract change: flag it, never slip it in. Anything a user or a reading agent could
notice gets a line under Unreleased in `CHANGELOG.md`, and its Contracts line is updated when
the Node range, the store schema, the session file format, or the MCP tool list changes.

## Do not touch without asking

- `fixtures/spec/` by hand (regenerate), `tools/spec-emitter/schema/` (re-pinning the
  conventions is its own deliberate commit), `src/receiver/otlp/gen/` (generated).
- `LICENSE`, `TRADEMARK.md`, `package.json` publish fields.
