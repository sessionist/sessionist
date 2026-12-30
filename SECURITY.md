# Security

Sessionist records your agent's prompts, replies and tool results, so what the process can reach, and what can reach it, is the product. This page states both, says how to check each claim yourself, and says how to report a problem.

## What can reach Sessionist

- **Two listeners, on this machine only.** The OTLP receiver on `127.0.0.1:4318` and the viewer with its API on `127.0.0.1:4319`. Nothing on your network can connect to either.
- **Not a page in your browser.** A browser on your machine can reach those ports, and the pages in it come from everywhere. The API grants no other site the right to read its answers, and refuses any request whose `Origin` or `Host` is not this machine. The receiver refuses telemetry posted by a page from another site.
- **Any program running as you.** There is no password on the local API, and the store is ordinary files under `~/.sessionist`, a folder only your account can open, with no encryption added by Sessionist. A program that already runs under your account can read your recordings, as it can read any file of yours. Sessionist does not defend against that. The private key for [sealed runs](docs/sealed-runs.md) is one of those files, under `keys/` in that folder, and a run that was opened with it is stored readable like any other. A folder you choose with `SESSIONIST_DATA_DIR` is created the same way; one you made yourself keeps the permissions you gave it.
- **Your coding agent, when you attach it.** It reads through a read-only MCP server, a timeline or one step at a time, with large bodies capped. What it reads goes to its model, like any file it opens. Every read is counted by size, and the viewer shows the total.

## What Sessionist can reach

The process refuses any connection to an address that is not this machine, at the socket layer, before a name is looked up. Two requests are exempt. The recorder makes each at most once a day, and each has an off switch:

- **A version check** against the npm registry: read-only, no body, nothing about you. Off with `sessionist config set updateCheck off`.
- **A usage report** to sessionist.ai: counts, the version, the platform, how the login service runs, and a random install id made on your machine. Never anything from a run, and no field can hold free text. `sessionist usage` prints the exact document. Off with `sessionist config set usageStats off` or `DO_NOT_TRACK=1`.

`--offline` refuses both.

## Check it yourself

- [docs/verify-offline.md](docs/verify-offline.md): the sockets you should see, how to watch them on macOS and Linux, and two commands that show a page from another site being refused.
- [docs/usage-stats.md](docs/usage-stats.md): every field of the usage report and what the site does with it.
- The source. It is all here, under MIT.

Any outbound connection other than the two above, either of those two while it is turned off, or any answer to a page from another site is a bug of the highest priority.

## What is not in scope

- **What your agent's telemetry contains.** Sessionist records what is sent to it. Whether prompt content is in the telemetry is a setting in your agent's framework.
- **A program already running under your account**, as above.
- **What your coding agent's provider does** with what the agent reads.

## Supported versions

The newest release. Fixes go into the next release and are not backported. `sessionist update` moves a running recorder to the version installed.

## Reporting a vulnerability

Report it privately: [open a security advisory](https://github.com/sessionist/sessionist/security/advisories/new). Please do not open a public issue for it.

Say what you observed and how to reproduce it. The output of `lsof` or `ss` for a connection, or the exact request for something that answered when it should not have, is the most useful evidence. Do not attach a session that contains anything private.

You will get a reply within two days. A fix ships as a new release, and its changelog entry names the fix and the versions it applies to.
