# Sessionist docs

## Connect

Sessionist reads the current OpenTelemetry GenAI conventions (v0.1.0): `gen_ai.operation.name`
for structure (`invoke_agent`, `chat`, `execute_tool`) and `gen_ai.input.messages` /
`gen_ai.output.messages` span attributes for content. Point the exporter at
`http://127.0.0.1:4318` (protobuf or JSON). It also reads the shapes listed in
[also-accepted.md](also-accepted.md), one today: content sent as a JSON string. Spans
from older content-capture generations and from other namespaces are preserved verbatim
as passthrough steps, never dropped and never interpreted.

Runs whose content was encrypted in the agent's process are opened as they arrive when the
key is held here: [sealed-runs.md](sealed-runs.md).

The install is two steps:

```
npx sessionist          # starts the sink; offers once to attach your coding agent
/sessionist-connect     # in the agent's repo
```

Step one registers the MCP server with Claude Code (at user scope, by calling that
tool's own CLI rather than editing its config), installs the skill, and offers to start
the sink at login, all after asking.

What it registers, in both places, is one launcher script that Sessionist owns:
`~/.sessionist/bin/sessionist`, run as `/bin/sh <launcher> serve` by the login service
and `/bin/sh <launcher> mcp` by the coding agent. The launcher is the only file that
records where the package is installed (a node and the package's entry, or the package
runner), so the unit file and the coding agent's config never change after they are
written, and a move to another Node version or another install location can break only
a file Sessionist can repair. When the install it records is gone, the launcher tries
whatever the caller's PATH has, and the copy started that way rewrites it; when there is
nothing, it prints the missing path and the command to run, and exits non-zero.
`sessionist setup` always points the launcher at the install it is run from.
`sessionist update` repairs a launcher whose install is gone and moves a setup made
before 0.2.0 onto the launcher, but never takes a working launcher away from the install
it names.

Node 22.16 or newer. The store is Node's built-in SQLite, so the package has no native
code: nothing is prebuilt, downloaded or compiled at install, and no Xcode or Python
toolchain is ever involved. The floor is 22.16 because Node's bundled SQLite carried no
full-text search (FTS5) before that release, and no 23.x release has it; on any Node
that cannot run it, every command prints one sentence naming the version found, the
version needed, and how an existing install moves, and exits.

Starting at login matters because the sink is otherwise a plain foreground process: a
span sent while it is stopped is lost, and the refusal shows up in your agent rather
than here. `sessionist service install` writes a LaunchAgent on macOS or a systemd user
unit on Linux, enables lingering on Linux so the service survives logout on a headless
machine, and relaunches on crash but never after a deliberate stop. `service status`
separates installed, loaded, and listening, naming the sink's version and PID when it
answers and the process holding a port when it does not. An install checks its own
outcome: a started service is reported as listening or as loaded with nothing answering.
A sink the login service itself started is replaced when what it runs has changed, and
left running when nothing has; a port held by a sink the service did not start, or by
something else, is named, and the service is registered without being started. Windows
has no equivalent and says so.

The offer is made only when a terminal is attached. In a coding agent's shell, CI, or a
pipe there is nobody to ask, so nothing is attached and the sink says so and keeps
serving in the foreground. A coding agent should run `npx -y sessionist setup` instead:
it attaches everything, starts the sink at login, and exits. `sessionist --yes` attaches
without asking and keeps serving; `setup --print` emits the config block for a coding
agent with no CLI of its own; `--no-setup` skips the offer. A declined prompt is
remembered. `sessionist --help`, `--version`, and `<command> --help` answer and exit
without touching the ports.

Two ways to wire the agent itself:

- **Let the coding agent do it.** Run `/sessionist-connect` in the agent's repo. It adds one
  exporter to whatever already owns OpenTelemetry there, asks before enabling content
  capture, runs the agent once, and verifies the session over MCP. There is no Sessionist
  SDK to install; when the framework's own telemetry needs a package, the skill names it and
  asks first. It never creates a second tracer provider and leaves an already-connected repo
  alone. `sessionist skill print` emits the text for coding agents
  that store skills elsewhere.
- **By hand.** Add the exporter URL yourself. For eve, set a trace policy that captures
  content; eve stamps the conversation id already.

Reading a session needs no skill: `sessionist mcp` carries the reading order as its own MCP
instructions.

- eve: a dedicated quickstart is in progress (`quickstart-eve.md`).

## Formats

- [session-file-format.md](session-file-format.md) — the portable
  `*.session.jsonl` artifact (`sessionist/v1`). A public contract with a
  byte-identical round-trip guarantee.
- [../fixtures/README.md](../fixtures/README.md) — the test corpus: 22 OTLP
  recordings generated from the GenAI conventions, MIT like the rest, so any
  tool can test against them.

## Privacy

- [verify-offline.md](verify-offline.md) — the two requests Sessionist makes
  on its own, how to confirm with a firewall or socket monitor that it makes
  no others, and what `--offline` guarantees.
- [usage-stats.md](usage-stats.md) — the daily usage report: every
  field, how to print it, how to turn it off, and what the site does with it.
