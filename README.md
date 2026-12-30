<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/sessionist-lockup-white.png">
    <img src="docs/assets/sessionist-lockup-black.png" width="420" alt="sessionist">
  </picture>
</p>

**A flight recorder for your agent.**

Sessionist records every run your agent makes, on your machine, as it happens: every prompt, every reply, and what every tool returned, exactly as sent. That is the part most traces leave out. Your coding agent reads the recording over MCP and answers from what actually happened.

```
npx sessionist          # starts the recorder; offers to attach your coding agent
/sessionist-connect     # in your agent's repo: points it here, verifies one run
```

That's it. The next run is recorded as your agent makes it. Node 22.16 or newer (22.16+ or 24+); on anything older it says so in one sentence and stops. No native code, so nothing compiles on install.

If a coding agent is doing the install, have it run `npx -y sessionist setup` instead. That attaches everything, starts the recorder at login, and exits; a bare `npx sessionist` in an agent's shell is a foreground process that stops when the agent moves on. `npx sessionist --yes` does the same and keeps serving.

> **You:** why did the weather agent answer the way it did in its last run?
>
> **Your coding agent:** It called `get_weather` for Paris because the system prompt required a tool call for conditions. The tool returned `rainy` and `57` with no unit preference, and the second model call turned those two fields into "It's rainy in Paris, 57°F." If that's wrong for Paris, the tool is wrong, not the model.

Four tool calls. No re-running the agent, no guessing from the code.

## How it works

Your agent, or the framework under it, already emits OpenTelemetry. Point its exporter at `localhost:4318`. Sessionist stores each run as a session in SQLite on your machine and serves it two ways: to your coding agent over MCP, and to you in a local viewer.

No SDK. Recording uses your agent's own OpenTelemetry exporter, so no Sessionist code runs inside your agent unless you add the [sealer](#sealed-runs). Your runs stay on your machine unless you send them.

It reads the current OpenTelemetry GenAI conventions (v0.1.0), the format the official instrumentations and modern agent frameworks emit, plus a short published list of [also-accepted shapes](docs/also-accepted.md). Anything else is kept verbatim as a plain step, never dropped and never guessed at. The recording is immutable: there is no edit button, because the point is evidence.

## Your coding agent

Any MCP client can read recordings. `sessionist setup` registers the server with Claude Code; `sessionist setup --print` gives the config block for other agents. The server hands the agent its own reading instructions on connect, so there is nothing to install to read.

One skill ships with the package: `/sessionist-connect` finds whatever already owns telemetry in your agent's repo, adds one exporter pointed at the recorder, asks before turning on content capture, runs the agent once, and reads the session back to prove it landed. It installs a package only when your framework's own telemetry needs one, asks first, and leaves an already-connected repo alone.

The same skill is also a Claude Code plugin, for finding Sessionist where you find other tools: `claude plugin marketplace add sessionist/sessionist`, then `claude plugin install sessionist@sessionist`. The plugin is the skill and nothing else; it finds no recorder, offers `setup`, and `setup` does the rest. If you ran `npx sessionist`, you already have it.

Handed the reader by itself, from a registry or a config block, your coding agent is told when no recorder is running and what starts one.

## Keeping it recording

The recorder is a plain process, and a run that happens while it is stopped is lost. `sessionist service install` starts it at login instead, a LaunchAgent on macOS or a systemd user service on Linux. It relaunches after a crash but never after you stop it on purpose. `sessionist service status` tells you whether it is installed, loaded, and actually answering, which are three different things.

Updates arrive on their own: `npx sessionist` resolves the newest release each time it starts, so the reader your coding agent starts is current at every new session, and the recorder is current from its next start. `npx sessionist update` restarts the recorder now and refreshes the skill; it refuses while a run is recording unless you pass `--now`. When the reader and the recorder are different versions, the reader tells your coding agent, which tells you. A global install (`npm i -g sessionist`) gets new code from `npm i -g sessionist@latest`, then the same `sessionist update`.

The login service and your coding agent both start Sessionist through one small launcher script that Sessionist owns, `~/.sessionist/bin/sessionist`, so nothing outside that file knows where the package is installed. Moving to a new Node version, or reinstalling somewhere else, can break only that file, and `sessionist update` run from the new install repairs it, restarts the recorder, and checks that it answers. If the old install is still there and still works, `update` leaves the service on it and says so; `sessionist setup`, run from the install you want, switches. One limit: a coding agent started from the Dock has no shell PATH, so after a Node move that deletes the old install its reader cannot start until `sessionist update` has run once.

Upgrading from a release before 0.2.0: `sessionist update` moves that setup onto the launcher and keeps every recorded session.

## The viewer

A timeline of the whole run with errors marked, a step inspector showing each step's exact input and output, and a diff of what changed in the model's context since the previous call. Live sessions append as they happen. Any step deep-links.

## Privacy

Your runs stay on your machine: nothing you record is ever sent anywhere. The recorder and the viewer listen on this machine only, and neither answers a page from another site open in your browser. The process refuses any connection to an address that is not this machine, by construction, before a name is even looked up, with two exceptions the recorder makes on its own, each once a day.

- **A version check.** It asks the npm registry whether a newer version exists, a read-only request that sends nothing about you. Off with `sessionist config set updateCheck off`.
- **A usage report**, since 0.2.0. It goes to sessionist.ai and carries how many runs were recorded and how many reads each of Sessionist's tools served in the last day, the Sessionist version, the Node major version, the platform, how the login service runs, and a random install id made on your machine. It never carries anything from inside a run, and no field in it can hold free text. `sessionist usage` prints the exact document before it is sent, and nothing is sent in the first day. Off with `sessionist config set usageStats off` or `DO_NOT_TRACK=1`. Every field, and what the site does with it: [docs/usage-stats.md](docs/usage-stats.md).

`--offline` refuses both, and anything else that would ever reach out on purpose. If any of this changes in a future release, it will be documented here first, never quietly. You can check it yourself with a firewall or socket monitor: [docs/verify-offline.md](docs/verify-offline.md). The session file format is public and versioned, with a byte-equal round trip, so your data is yours in a format you can read with `cat`. What can reach the recorder, and how to report a vulnerability: [SECURITY.md](SECURITY.md).

## Sealed runs

An optional sealer encrypts prompts, replies, tool arguments and tool results inside your agent's process, so every other tool your agent exports to receives the run without its content, and Sessionist opens it on your machine with a key from `sessionist key create`. It is a separate open-source package, `sessionist` on PyPI and `@sessionist/seal` on npm: setup is in [docs/sealed-runs.md](docs/sealed-runs.md), and the format and the source are at [sessionist/seal](https://github.com/sessionist/seal).

## Pro

**Sessionist Pro is coming:** debug production runs without handing over your prompts. Prompts, replies and tool results are encrypted inside your agent's process, stored in a bucket you own, and opened only on your machine. The recorder, the viewer, the sealer and everything your coding agent reads stay open source. [Join the waitlist](https://sessionist.ai/pro).

## Who makes it

Sessionist is independent, with no investors. It answers to the people who use it, and to nothing else.

## Contributing and support

Open source, closed development: the source is public so you can audit exactly what a tool that records your prompts is doing, and we don't accept code pull requests. What we want is a bug report with the run attached: the session file from `sessionist export <id>`, or the raw OTLP batch if you captured one, which the test harness replays against the reader. If a framework emits something the conventions do not define, the fix belongs upstream, and we will say so with the attribute names. More in [CONTRIBUTING.md](CONTRIBUTING.md).

Questions, feedback, and a private route for anything you cannot post in public: [sessionist.ai/support](https://sessionist.ai/support).

[MIT](LICENSE). The Sessionist name and mark are covered separately by [TRADEMARK.md](TRADEMARK.md).

MIT © 2026 Sessionist.
