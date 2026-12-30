# Changelog

Every release, newest first. The public repository is a snapshot of each release with no history between them, so this file is the record. Each entry ends with a **Contracts** line naming what a client depends on: the Node range, the store schema (`PRAGMA user_version`), the session file format, and the MCP tool list. When one of them changes, that line says so in the release that changed it.

## Unreleased

## 0.2.2 — 2026-12-30

### Changed

- Sessionist now reads the OpenTelemetry GenAI semantic conventions at their first release, v0.1.0 (it read the conventions as of 2026-10-30 before). What that changes in a recorded run:
  - A workflow bracket is named from `gen_ai.agent.name`, where v0.1.0 puts the name. `gen_ai.workflow.name`, which v0.1.0 no longer defines, is kept as an attribute and the bracket falls back to the span's name.
  - `invoke_runner` is read as a bracket, like `invoke_agent` and `invoke_workflow`.
  - `realtime_inference` is read as a model call. `user_speech` and the two realtime session records are kept as plain steps.
  - The six per-operation exception log records (`gen_ai.client.inference.exception`, `gen_ai.client.embeddings.exception`, `gen_ai.client.fetch_response.exception`, `gen_ai.client.invoke_agent.exception`, `gen_ai.invoke_agent.exception`, `gen_ai.execute_tool.exception`) become error steps, as the general `gen_ai.client.operation.exception` record does.
- The `/sessionist-connect` skill also starts on a request that describes the job without naming Sessionist, such as "add tracing to my agent" or "record my agent's runs", when no other tracing backend is named. `sessionist update` refreshes an installed copy.
- The skill installs the packages a framework's own OpenTelemetry integration needs (the Vercel AI SDK's is a separate package, for one), after naming them and asking. It stops, as before, when a framework has no integration that emits the GenAI conventions, and it still never upgrades a package without asking.
- Content sent as a JSON string is still read, now as the one entry in a published list of also-accepted shapes, `docs/also-accepted.md`. v0.1.0 requires content as a structured value; frameworks in current release still send strings. A step read this way carries `sessionist.also_accepted: ["json-string-content"]`, and its content is complete. The entry has a stated exit condition and will be removed in a later minor release once that condition is met, with a line here.

### Added

- Sealed runs. A sealer in the agent's process (`sessionist` on PyPI, `@sessionist/seal` on npm) encrypts the content of spans and log records to a public key before they are exported, and Sessionist opens them as they arrive when it holds the private key. `docs/sealed-runs.md` has the setup.
  - `sessionist key create` makes the key pair and a hashing secret, keeps the private key in the data folder (`keys/`, readable by the user only), and prints the two values for the agent's environment. `sessionist key show` prints them again. The private key is never printed.
  - A step that arrived sealed carries `sessionist.seal`: `opened` (it reads as the agent set it), `sealed` (still encrypted, with `sessionist.seal_reason` saying why: `no_key`, `did_not_open`, `unknown_version` or `malformed`) or `removed` (the sealer could not seal the content, for want of a key or after a failure, and removed it). A span that was changed on its way still opens, and `sessionist.seal_differences` lists what differed from the sealed copy; an attribute, an event or a link added on the way is kept.
  - A step that stays sealed keeps its encrypted value as its payload (`payload.sealed`), not in its attributes, so reading a run's attributes never returns ciphertext and the usual size caps apply to it. It is not indexed for search.
  - The MCP timeline of `get_session` shows `seal`, and `sealReason` with it, on such a step without `include_attrs`. The viewer shows a badge on the run and on the step.
  - A run stored while its key was missing stays sealed; recorded steps are never edited.
- `docs/also-accepted.md`: every shape Sessionist reads beyond the pinned conventions, each with its reason and the condition under which it stops being read.

### Fixed

- A log record's body is always stored. In 0.2.1 and earlier, a body sent with a `gen_ai.client.operation.exception` record or a `gen_ai.client.inference.operation.details` record was not stored. It is now the step's payload, or the attribute `otel.body` when the record's own attributes made the payload. Runs recorded earlier are unchanged.
- The reader's notices reach a coding agent that keeps only the start of a server's instructions. Claude Code keeps the first 4,096 characters; the reading guide filled nearly all of that and the notices came after it, so a version note, an install note, the usage note or the no-recorder note was cut off after a few words. The notices now come first, and the guide is shorter, so any one of them arrives whole with the whole guide after it. The no-recorder note was also, and still is, in `sessionist_info` and an empty `list_sessions`.

**Contracts:** Node >= 22.16 within 22 or >= 24, store schema 4, session file `sessionist/v1`, seven MCP tools, the registered command and the launcher format, all unchanged. The server's `instructions` string puts any notice before the reading guide. The conventions version read is v0.1.0. `sessionist.also_accepted` is a new step attribute, additive, so a session file written by this release is read by earlier ones. `sessionist.seal`, `sessionist.seal_reason` and `sessionist.seal_differences` are new step attributes, and `seal` and `sealReason` are new members of a step in the `get_session` timeline, present only on a step that arrived sealed; all additive. A payload may have a third member, `sealed`, on a step that arrived sealed and was not opened, with `sessionist.payload_source` set to `sealed`; `otel.body` is a new step attribute; both additive. `key` is a new command.

## 0.2.1 — 2026-12-05

**Security fix. Update to this release.** In releases 0.1.0 through 0.2.0, a web page open in a browser on the same machine could read the recorder's local API, recorded runs included, and could post to the receiver. This release closes both. Nothing was reachable from the network. After upgrading the package, `sessionist update` restarts the recorder on this version; `sessionist_info` or the viewer's version number confirms it.

### Fixed

- The local API no longer grants any other site the right to read its answers: the `access-control-allow-origin: *` header is gone from every response. A request that names a page from another site in `Origin` is refused with 403 before anything is read, and so is a request whose `Host` is not `127.0.0.1` or `localhost`, which is how a domain pointed at your machine arrives. This covers the viewer's pages and the activity stream as well as the API. The viewer is served from the same address it reads, so nothing about using it changes.
- The receiver refuses telemetry posted by a page from another site, with 403. An exporter sends no `Origin` and is unaffected, and the receiver does not check `Host`, so an agent in a container that reaches your machine under another name still records.
- If you read the local API from a script through a name other than `127.0.0.1` or `localhost`, for instance from a container, it now answers 403. Address it by either name, or send `Host: localhost`; a script can set that header and a browser cannot.

### Added

- `SECURITY.md`: what can reach the recorder, what the recorder can reach, how to check both, and how to report a vulnerability privately.
- `CONTRIBUTING.md`, and an issue form that asks for the run. Code pull requests are not accepted, as before; the form asks for the exported session file, and says first that issues are public and a session file carries your prompts.
- The connect skill can be installed as a Claude Code plugin. The repository carries a marketplace file, so `claude plugin marketplace add sessionist/sessionist` followed by `claude plugin install sessionist@sessionist` gets the same `sessionist-connect` skill that `sessionist setup` installs, for people who find tools through plugins. It is the skill only: it finds no recorder, offers `setup`, and `setup` does the rest. If you have already run `setup`, you have the skill and do not need the plugin.

### Changed

- The store's folder is private to your account. `~/.sessionist` is created so that only its owner can open it, and an existing one is set that way the first time this release opens it. A folder chosen with `SESSIONIST_DATA_DIR` is created the same way; one you made yourself keeps the permissions you gave it.
- The viewer has a footer with two links: "Report a problem", to `sessionist.ai/support`, and "Learn about Pro", to `sessionist.ai/pro`. `sessionist --help` ends with the support address.
- The reader says when there is no recorder. A coding agent can be handed the MCP server by itself, from a registry or a pasted config block, with no recorder running beside it; reading works, so nothing told it that no run was being recorded. Now, when nothing answers on the recorder's port, the reader's instructions say so on connect and name what starts one: `sessionist setup`, or `sessionist update` when the login service is installed but silent. It tells the agent to ask you first, because starting a recorder installs a login service and begins the daily usage report. `sessionist_info` carries the same paragraph as `sinkNote`, and so does `list_sessions` when the store is empty. A store that holds anything is answered exactly as before.
- The package can be listed in the official MCP registry. `server.json` at the repository root describes the reader (`sessionist mcp`, over stdio) under the name `ai.sessionist/sessionist`, and `package.json` carries the same name as `mcpName`, which is how the registry verifies the listing belongs to the package. Nothing about how the reader runs has changed. The package's homepage is now `https://sessionist.ai`.

### Removed

- The HTML replay: `sessionist export <id> --html`, which wrote one `.session.html` file carrying the whole viewer and the run, to open in a browser with nothing installed. A run is now shared as the session file and viewed by importing it: `sessionist export <id>` writes the `.session.jsonl` file, and `sessionist import <file>` on the other machine puts it in that store, where the viewer and a coding agent read it like any other run. **A replay you already have still imports**: `sessionist import file.session.html` unwraps the session file inside it, byte-equal, as before. A replay written by an earlier release also keeps opening in a browser by itself, since it carries its own copy of the viewer.
- The eval-case export: `sessionist export <id> --eval`, the `eval-generic` exporter that `export_session` offered, and `docs/eval-export.md`. It wrote a run as a regression case with the expected output left empty, and nothing else in Sessionist read or produced that format.
- With one format left, `sessionist export` and `export_session` no longer take a choice of one. `--html` and `--eval` are not flags any more, and like any flag the command does not know they are ignored: `sessionist export <id> --html` writes the `.session.jsonl` file and prints its name. `export_session` has no `exporter` argument; a client that still sends one gets the session file. The `.session.jsonl` file and `import` are unchanged.

**Contracts:** Node >= 22.16 within 22 or >= 24, store schema 4, session file `sessionist/v1`, seven MCP tools, the registered command and the launcher format, all unchanged. `export_session` loses its `exporter` argument and always returns the session file; the `sessionist-eval/v1` format and the `.session.html` container are no longer written. `sessionist export` writes the session file only. `import` still reads a `.session.html` written by an earlier release. `sessionist_info` and `list_sessions` gain the optional `sinkNote`. The local HTTP API sends no `access-control-allow-origin` header and answers 403 to a request with a non-loopback `Origin` or `Host`; the receiver answers 403 to a non-loopback `Origin`. Response bodies are unchanged. The default store folder has mode 0700.

## 0.2.0 — 2026-12-04

**An install that survives a Node upgrade.** This release changes how Sessionist is registered on your machine, so that moving to another Node version or reinstalling somewhere else can no longer leave a login service or a coding agent pointing at a path that is gone. One command, `sessionist update`, repairs everything and checks its own result, and the viewer stays up while the install is replaced under it. Releases before this one are deprecated.

**Upgrading from 0.1.x.** Get the new package, then run `update` once: `npm i -g sessionist@latest && sessionist update` for a global install, `npx -y sessionist update` otherwise. It moves the login service and the coding agent's registration onto the launcher described below, restarts the recorder, and keeps every recorded session. Until you run it, an existing setup keeps working exactly as it did, and both the reader and the viewer tell you it is waiting.

**Also new: a daily usage report, on by default.** Once a day the recorder sends counts, its version, your platform and a random identifier to `www.sessionist.ai`, never anything from a run. Earlier releases said "no telemetry", so this is a change. `sessionist usage` prints exactly what would be sent, and `sessionist config set usageStats off` stops it. Nothing is sent in the first 24 hours, and every field is listed in `docs/usage-stats.md`.

### Changed

- One launcher, and registrations that never change. `sessionist setup` writes a small shell script that Sessionist owns, `~/.sessionist/bin/sessionist`, and registers that script with the login service (`/bin/sh <launcher> serve`) and with Claude Code (`/bin/sh <launcher> mcp`); `setup --print` emits the same for other agents. The launcher is the only file that records where the package is installed. Previously the unit file and the coding agent's config each held an absolute path to `node` and to `dist/cli.js`, which under a version manager contain the Node version, so every Node move broke two files owned by other programs, and three commands each repaired a different part.
- `sessionist update` repairs everything in one command, and checks its own result. It repairs a launcher whose install is gone with the install it is run from; moves a setup made before this release onto the launcher; re-points a user-scope registration that names anything but the launcher, putting the old one back if the new one cannot be added; restarts the recorder; and exits non-zero unless the recorder answers at this version or newer. It never switches a working service to a different install: when the launcher names another install that still runs, `update` restarts that one, says so, and names `sessionist setup` as the switch.
- `sessionist setup` and `sessionist service install` replace a recorder the login service itself started when what it runs has changed, and leave it running when nothing has. Previously they deferred to any recorder answering on the port, so a running service could not be re-pointed, and the message blamed a recorder started from a shell. A recorder the service did not start is still never fought for the port.
- A launcher whose install is gone tries whatever is on the caller's PATH, and the copy started that way rewrites the launcher. A coding agent started from a shell therefore gets its reader back at the next session after a Node move, with no command run; a login service retrying the launcher comes back by itself once it is repaired. With no PATH to try (a login service, a coding agent started from the Dock), the launcher prints the missing path and the command to run and exits 127.
- Every command says in one sentence when Node is too old, naming the version found and how an existing install moves, and exits 1. Previously Node 20 crashed with a stack trace on every command, `--version` included; only 22.0 to 22.15 got a message.
- The daily registry check asks for the package's public document instead of its newest version, and also reads whether the publisher has deprecated the version that is running. The request still has no body and no custom headers, and its address names only the package, so the registry still learns nothing about you, including which version you run. A deprecation notice is shown in the viewer, by the reader and in `sessionist_info`; nothing stops recording or reading.
- The reader tells your coding agent, without being asked, when the recorder is older than 0.2.0, when the install the service runs is gone, and when the service is still registered the old way, each with the command that fixes it. The viewer shows the same beside the version whether or not a newer release exists.
- The login service's unit sets one variable, `SESSIONIST_SERVICE`, so a recorder can say the supervisor started it; `/api/health` carries it as `service`.
- Printed advice names the command for this install (`sessionist`, `npx -y sessionist`, or this install's own node and entry), never the launcher.
- The viewer's tab says what it shows. The session list is "Sessionist Viewer"; a session is its service name, when it started to the minute, "recording" while it is still open, and "error" when it ended that way, with the product name last so a crowded tab strip keeps the part that tells two runs apart. An exported `.session.html` file carries the same title. Previously every tab read "sessionist".
- The recorder sends one usage report a day, on by default, to know how many installs are in use, on which versions, and which tools get used, which downloads cannot tell us.
  - **What is sent:** how many runs were recorded and how many reads each of Sessionist's own tools served in the last 24 hours, the Sessionist version, the Node major version, the platform and processor family, how the login service runs, and a random install identifier made on your machine. Nothing from inside a run, no session id, no service, agent, model or tool name of yours, no path, no host name.
  - **Where:** an HTTPS POST to `www.sessionist.ai`, the project's own site, which accepts only that field list and passes it to an analytics service without the sender's address.
  - **Stop it:** `sessionist config set usageStats off`, or `DO_NOT_TRACK=1` in the environment of any `sessionist` command (which writes the same setting), or `--offline`, which now refuses the usage report as well as the update check. Turning it off deletes the install identifier.
  - **When it starts:** nothing is sent in the first 24 hours after a recorder with this feature first starts, whether that is a fresh install, an upgrade, or an install your coding agent ran with `-y`. Until the first report has gone, the reader tells your coding agent that reports are on and how to stop them, and `setup`, the recorder's banner and the connect skill say the same.
  - **New:** the `sessionist usage` command, which prints whether reports are on and the exact document the next one would carry, and sends nothing; the `usageStats` config key; and a `usage` block in `/api/health` and `sessionist_info`. The viewer's version tooltip says whether reports are on.
  - The README, `--help`, the package description, `llms.txt` and `docs/verify-offline.md` no longer say "no telemetry"; they name the two requests the recorder makes and the switch for each.

### Fixed

- The viewer stays up when the install is replaced under a running recorder. The recorder read the viewer's files from disk on every request, so a reinstall elsewhere left the API and the MCP tools working from memory while every page load answered "player not built". The files are now read once at start.
- `sessionist service status` checks that the script the service runs still exists, not only the program, and names the first path that is gone.
- The login service follows `SESSIONIST_DATA_DIR` when it is set at setup, since the launcher records its store; previously the service always used `~/.sessionist` while the CLI used the variable.
- Replacing a loaded service waits for the old job to leave the supervisor and release the port before loading the new one, and tries the load once more if it is refused.
- The skill and `llms.txt` named a registration command that differed from the one `setup` runs.

**Contracts:** Node >= 22.16 within 22 or >= 24 (23.x is refused; it was never able to run the store). Store schema 4, session file `sessionist/v1`, seven MCP tools, all unchanged. The package's executable is `dist/bin.js` (was `dist/cli.js`). The registered command is `/bin/sh ~/.sessionist/bin/sessionist <serve|mcp>`; the launcher's `KEY='value'` lines are format 1. `/api/health` gains `service`, `install` (`problem`: `missing-command` or `needs-migration`, and `command`) and `update.deprecated`; `update.reason` gains `missing-command` and `needs-migration`. `sessionist_info` gains `installNote`, `sink.service`, `sink.install`, and in `service` the fields `shape`, `target`, `launcher` and `missing`. Config gains `updateDeprecated` and `updateDeprecatedVersion`. The daily request changes from `GET registry.npmjs.org/sessionist/latest` to `GET registry.npmjs.org/sessionist`. A second daily request is added: `POST https://www.sessionist.ai/api/usage`, the usage report at `schema` 1. `/api/health` gains `usage` (`enabled`, then `lastSentAt` or `firstReportAfter`, or `reason`: `config`, `offline` or `dnt`); `sessionist_info` gains `sink.usage` and `usageNote`; `serve --json` and `setup --json` gain `usageStats`. Config gains `usageStats`, `installId`, `usageNoticeAt`, `usageAttemptedAt` and `usageSentAt`. New command: `usage`.

## 0.1.6 — 2026-12-01

### Changed

- New brand mark: the letter S as five rounded bars in orange, in the viewer's top bar and favicon, in the HTML export's favicon, and in the README lockup. The wordmark beside it is now bold. The viewer's colours are otherwise unchanged.

**Contracts:** Node >= 22.16, store schema 4, session file `sessionist/v1`, seven MCP tools, all unchanged.

## 0.1.5 — 2026-11-27

### Changed

- A sink whose login service runs a fixed path (a global install, a checkout) can now update itself from the viewer when the package on disk beside the script the service runs is newer than the running process, since a restart then starts that code. Previously only a service run from the npx cache could; a global install after `npm i -g sessionist@latest`, or a checkout after a build, was told to run the command it had just run. When disk and process agree, the command is still shown. `/api/health` `update.onDisk` carries the on-disk version in that case.

**Contracts:** Node >= 22.16, store schema 4, session file `sessionist/v1`, seven MCP tools, all unchanged. `/api/health` `update` gains the optional `onDisk` field.

## 0.1.4 — 2026-11-26

### Changed

- The process refuses any connection to an address that is not this machine, by construction: every outbound socket is checked at the one place Node opens them, before the name is looked up, and a refusal is an ordinary connection error naming the host. Previously zero egress was true by inspection of the code, and `--offline`, documented as a hard guarantee, was accepted and did nothing. The flag remains accepted and now means one more thing: the update check below, and any command built to reach out on purpose, are refused too.

### Added

- The one request the sink makes on its own: once a day it asks the npm registry for the newest published version, a read-only GET with no body and no custom headers, so the registry learns nothing it does not already learn from `npx sessionist`. The answer is kept in config, so a restart does not ask again; a failed attempt also waits a day. Off with `sessionist config set updateCheck off`, or with `--offline`. The check never runs from the MCP server or a CLI command, and never before the ports are bound.
- The viewer shows a newer release beside the sink's version and offers the one action that gets there: a restart of the login service, which from the npx cache starts the newest release. It refuses while a run is recording, in the same words as `sessionist update`, with "restart anyway" as the override. Where a restart would not bring new code (a global install, a checkout, no login service), it shows the command to run instead, and never says "up to date", since a check can be a day old.
- `POST /api/update`, the first endpoint that changes anything: it requires the viewer's own header and a loopback origin, so a page on another site cannot restart your sink, and it sends no CORS header. `/api/health` carries `update` (`checksEnabled`, `checkedAt`, `latest`, `available`, `canSelfUpdate`, and a `reason` and `command` when the sink cannot update itself), and `sessionist_info` passes it through.

### Fixed

- `docs/verify-offline.md` named a command that was removed in October and an update check that was never built. It now describes the guard, and the two connections a socket monitor will show that are not this process: `npx` fetching the package, and the browser opening the viewer.

**Contracts:** Node >= 22.16, store schema 4, session file `sessionist/v1`, seven MCP tools, all unchanged. `/api/health` gains `update`; `POST /api/update` is new, the only non-GET route; config gains `updateCheck` (default on), `updateCheckedAt` and `updateLatest`. The egress promise changes from "no update pings" to one daily read-only request to the npm registry, off by config or `--offline`.

## 0.1.3 — 2026-11-26

### Changed

- `sessionist setup` and `sessionist service install` check their own outcome. A service told to start is reported as listening, with the sink's port, version and PID, or as loaded with nothing answering and where to look. When a port is already held, the service is registered but not started, and the report names the process holding the port: a Sessionist sink started from a shell, with the warning that nothing records after it exits until the next login and how to hand over now; or a stranger, with the config key to change. Previously a bind-failing service was retried forever and a deferred one said only "will start at your next login".
- `sessionist setup` re-points a user-scope MCP registration that names a different install (another path, or `npx` beside a global copy), so the reader and the sink are the same build, and says what it was. A matching registration is left alone, and so is one at project or local scope.
- `sessionist mcp` exits when its client closes the pipe or goes away, so a session that ends without cleaning up leaves no orphan server holding the store.
- `sessionist service status` names the sink's version and PID when listening, and the process holding either port when not.
- The store uses Node's built-in SQLite (`node:sqlite`). The package has no native code any more: nothing is prebuilt, downloaded or compiled at install, so an Xcode or Python toolchain is never involved. Node 22.16 or newer is required (was 20): Node's bundled SQLite gained full-text search (FTS5) in 22.16.0, and the search table needs it. On an older Node the sink and the MCP server refuse to start with a message naming the version. Node 20 reached end of life in April 2026. Existing stores open unchanged; fixture replay throughput is the same as before.
- `list_sessions` answers carry `store`: how many sessions the whole store holds and when the newest started. An empty page under a filter now reads differently from an empty store.
- Every step with relocated content now carries `sessionist.relocated_attrs`, the exact attribute keys that were moved into the payload. The existing `sessionist.payload_source` is a category, not a key: it reads `gen_ai.input.messages` whenever any of input messages, output messages, system instructions or tool definitions moved, so a span carrying only output messages was labelled as input messages. The exact list was computed and then discarded; it is now stored. Older sessions keep only the category. No placeholder values are put into `attrs`.
- The MCP instructions and the `get_session` description say where content attributes go: into the step's payload, with `sessionist.relocated_attrs` listing the keys. A content key missing from `attrs` was relocated, not left uncaptured.

### Added

- `sessionist_info`, a seventh MCP tool: this reader's version and PID, whether the sink is listening and on which version and PID, where the store is and how many sessions and events it holds at which schema version, whether the login service is installed and loaded, the MCP servers that read the store in the last 24 hours by client and PID with whether each is still alive and which is this one, and the version note when reader and sink differ. Everything the terminal banner shows, for a client that cannot see the terminal. Not counted in reads. `/api/health` carries the same store block plus the sink's PID and ports, so the viewer and the MCP server read the same facts.
- The reads table records the PID of the MCP server that answered (store schema 4, one added column). A reader on an older sink's store still counts its reads, without the PID, since a reader never migrates a store it does not own.
- This changelog, shipped in the package so an installed copy can be asked what changed. Publishing a version without an entry here is refused.

### Removed

- The `better-sqlite3` dependency, the only native module. Runtime dependencies go from four to three.

**Contracts:** Node >= 22.16 (was >= 20). Store schema 4 (was 3): `reads.pid INTEGER`, additive; a schema-3 store opens unchanged under the new MCP server. Session file `sessionist/v1`; events gain the attr `sessionist.relocated_attrs` (additive, in the open `sessionist.*` namespace). MCP tools: `sessionist_info` added, the six others unchanged; the `list_sessions` response gains the `store` field. `/api/health` gains `pid`, `otlpPort`, `apiPort` and `store`.

## 0.1.2 — 2026-11-21

### Added

- `sessionist update` restarts the login service on the newest release and refreshes the installed `/sessionist-connect` skill, printing the sink's version before and after. It refuses while a session is still recording unless `--now` is passed, since a restart drops what arrives meanwhile.
- When the MCP server and the sink are different versions, the MCP server says so in the instructions it hands the coding agent, naming both versions and the fix. Nothing is said when they agree or the sink is not running, and nothing is checked anywhere but localhost.

### Changed

- The MCP server never migrates an existing store; the sink that owns the file may be an older version still writing to it.

No registry check, no self-restart, no telemetry: `npx sessionist` already resolves the newest release each time it starts, so the MCP server is current at every coding-agent session and the sink is current from its next start.

**Contracts:** Node >= 20. Store schema 3. Session file `sessionist/v1`. MCP tools unchanged.

## 0.1.1 — 2026-11-20

### Fixed

- `--help`, `-h`, `--version` and `-v` answer before anything binds a port, and each command answers `--help` with its own usage; `sessionist --help` no longer starts serving.
- With no terminal attached, `npx sessionist` says that it is a foreground sink and names `setup`, which attaches the reader, starts the sink at login, and exits; `--yes` attaches without asking and keeps serving.
- The login service unit runs the absolute `npx` with `-y` and carries a PATH, so the sink starts at login from the npx cache.

### Changed

- The viewer shows a run whose process never set `service.name` as "unnamed service" (the OpenTelemetry SDK's `unknown_service:<executable>` fallback), with the value as sent in a tooltip and the agent's own name beside it when the framework sent one. The stored value is unchanged.
- The connect skill checks that the agent's process sets `OTEL_SERVICE_NAME`, or `service.name` on its resource, alongside the exporter edit.

**Contracts:** Node >= 20. Store schema 3. Session file `sessionist/v1`. MCP tools unchanged.

## 0.1.0 — 2026-11-08

First release.

- OTLP receiver on `127.0.0.1:4318`: traces and logs, protobuf and JSON, gzip accepted. Reads the current OpenTelemetry GenAI conventions; everything else is kept verbatim as passthrough steps.
- SQLite store under `~/.sessionist`, write-once events, full-text search over payloads, large payloads spilled to content-addressed blobs.
- Viewer on `127.0.0.1:4319`: timeline, step inspector, context diff between model calls, live updates, and the reads odometer.
- MCP server over stdio with six read-only tools: `list_sessions`, `get_session`, `get_event_payload`, `search_sessions`, `export_session`, `reads_summary`. The reading order ships as the server's instructions.
- `sessionist setup` registers the MCP server with Claude Code, installs the `/sessionist-connect` skill, and starts the sink at login (launchd on macOS, systemd user unit on Linux).
- `sessionist export`: the `.session.jsonl` file (lossless, byte-equal round trip), a self-contained `.session.html` replay, and a generic eval case. `sessionist import` reads the first two back.
- `--offline` hard-disables all network egress. No telemetry, no accounts, no update pings.

**Contracts:** Node >= 20. Store schema 3. Session file `sessionist/v1`. MCP tools: the six above.
