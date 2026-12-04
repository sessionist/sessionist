# The usage report: what Sessionist sends about itself, and how to stop it

Since 0.2.0 the recorder sends one small report a day, so the project can tell how many
installs are in use, on which versions, and which of its tools get used. It is on by default.
Earlier releases sent nothing.

It never carries anything you recorded. Your runs stay on your machine.

## See it, and turn it off

```sh
sessionist usage                        # whether it is on, and the exact document the next report would carry
sessionist config set usageStats off    # stop it; `on` starts it again
```

`sessionist usage` sends nothing. Three things turn reports off, and any one is enough:

- `sessionist config set usageStats off`.
- `DO_NOT_TRACK=1` in the environment of any `sessionist` command. The first command that sees it
  writes `usageStats off` to the config and says so, because the login service that sends the
  report does not inherit your shell's variables. It stays off until you turn it on again.
- `--offline`, which refuses every outbound request.

Nothing is sent in the first 24 hours after a recorder that has this feature first starts, so there
is time to turn it off before any report leaves. That holds for an upgrade from an earlier release
and for an install your coding agent ran for you.

## Every field

One JSON document, sent by the recorder only. The reader your coding agent starts and the other
commands never send one.

```json
{
  "schema": 1,
  "version": "0.2.0",
  "node": 22,
  "platform": "darwin",
  "arch": "arm64",
  "install": "npx",
  "sessions": 12,
  "reads": { "get_session": 5, "list_sessions": 3 },
  "installId": "3f1c9a52-7b0e-4d6a-9c41-2e8f5a7d1b90"
}
```

| Field | What it is | Possible values |
|---|---|---|
| `schema` | The version of this field list, not of Sessionist. | `1` |
| `version` | The Sessionist version that is running. | a release version, or `unknown` |
| `node` | The major version of Node. | a whole number |
| `platform` | The operating system family. | `darwin`, `linux`, `win32`, `other` |
| `arch` | The processor family. | `arm64`, `x64`, `other` |
| `install` | How the login service starts the recorder. | `npx`, `fixed`, `none`, `unsupported` |
| `sessions` | How many runs were recorded in the last 24 hours. | a whole number |
| `reads` | How many times each of Sessionist's own tools answered your coding agent in the last 24 hours. | a count per tool name from the fixed list below |
| `installId` | A random id made on this machine when the first report is sent. | a UUID |

The tool names `reads` can carry are Sessionist's own: `list_sessions`, `get_session`,
`get_event_payload`, `search_sessions`, `export_session`, `reads_summary`, `sessionist_info`, and
`other` for anything else.

Every value is a number, one of the fixed words above, a version, or the id. There is no field that
takes free text, and the code checks each value against its fixed list before it is used, so the
report cannot carry:

- anything from inside a run: prompts, replies, tool calls, tool results, spans;
- session ids, service names, agent names, model names, or the names of your agent's tools;
- the name of your coding agent;
- file paths, host names, user names, or the location of your store.

The test suite builds a report from a store holding every recorded scenario, plus reads under
invented names, and fails if any string from them appears in it.

## The install id

It is a random UUID, made by this machine, kept in `~/.sessionist/config.json`. It is not derived
from your hardware, your account, or anything else about you. It exists so that thirty reports
from one install are counted as one install and not thirty, which is the only way to count installs
in use or how long they stay in use.

It is a persistent identifier: reports from the same install can be linked to each other by it.
Turning reports off deletes it. Turning them on again makes a new one, as a new install.

## Where it goes, and what happens there

The report is an HTTPS `POST` to `https://www.sessionist.ai/api/usage`, the project's own site. The
recorder allows that request to reach the site's two names, `www.sessionist.ai` and
`sessionist.ai`, and nothing else.

The site accepts only the field list above and refuses anything else. It passes an accepted report
to the analytics service the project uses (PostHog, as of 0.2.0) as one event with no person
profile and with location lookup off.

Like any server, the site sees the address a request comes from. It does not read that address,
store it with the report, or pass it on, so the report in the analytics service carries no address
of yours and no location. The site's host keeps ordinary request logs, as it does for every page
view; those are separate from the report.

A failed send is one line in the service log and is not retried until the next day.

## If this changes

Adding, removing or changing a field raises `schema`, and is named in the changelog in the release
that does it. Nothing is added to this report quietly, and nothing from inside a run is ever added
to it.
