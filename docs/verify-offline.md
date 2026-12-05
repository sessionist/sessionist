# Verify it yourself: what Sessionist connects to, and what it never does

"Your sessions never leave your machine" is a checkable claim, not a slogan.
Two ways to check it: read the source (it's all here, open source under MIT), or watch
the process's actual network behavior. This page is the second way.

## What you should observe

Every command, `sessionist` (serve), `setup`, `service`, `update`, `list`, `open`,
`export`, `import`, `mcp`, `skill`, `config` and `usage`, performs **zero network egress
on its own behalf**, with two exceptions, described below, that the sink makes once a day
each and that you can turn off. Neither carries a session. The sockets you will see are:

| Socket | Direction | What it is |
|---|---|---|
| `127.0.0.1:4318` LISTEN | inbound, loopback only | OTLP receiver (your agent connects to it) |
| `127.0.0.1:4319` LISTEN | inbound, loopback only | Query API + player |
| loopback client connections to the two ports above | local | your browser, the CLI probing the local sink, your agent's exporter |
| one `GET` to `registry.npmjs.org`, from the sink | outbound, at most once a day | the update check: is a newer version published? No body, no custom headers, nothing about you. Off with `sessionist config set updateCheck off` or `--offline`. |
| one `POST` to `www.sessionist.ai`, from the sink | outbound, at most once a day, never in the first day | the usage report, since 0.2.0: counts and a random install id, never anything from a run. `sessionist usage` prints it. Off with `sessionist config set usageStats off`, `DO_NOT_TRACK=1` or `--offline`. |

Both listeners bind `127.0.0.1` explicitly — they are not reachable from
other machines.

A browser on this machine can reach them, though, and the pages in it come from
everywhere. Neither listener answers a page from another site: the API sends no
cross-origin grant and refuses a request whose `Origin` or `Host` is not this machine,
and the receiver refuses one whose `Origin` is not. To check it:

```sh
# A page elsewhere asking: expect 403 and no access-control-allow-origin header.
curl -i -H "Origin: https://example.com" http://127.0.0.1:4319/api/sessions

# A domain pointed at this machine: expect 403.
curl -i -H "Host: example.com:4319" http://127.0.0.1:4319/api/sessions
```

## How it is enforced, not just promised

The process does not rely on inspection to keep its outbound requests to those two. On
startup it installs a guard at the one place every
outbound socket in Node passes through: a connection to any address that is not this
machine fails with an ordinary connection error naming the host, before the name is
even looked up. So a dependency that tried to phone home, or a future feature someone
forgot to gate, fails loudly instead of succeeding quietly. The guard is on for every
command; there is no flag to turn it on.

The first request the process makes on its own is the update check. Once a day the
sink asks the npm registry for the package's public document, and reads two things
from it: which version is newest, and whether the publisher has deprecated the version
that is running. It is a `GET` with no body and no custom headers, to an address that
names only the package, so the registry learns nothing it does not already learn from
every `npx sessionist`, including which version you run. The answer is kept in the
config file, so a restart does not ask again, and a failed attempt also waits a day.
A deprecation notice is shown, never acted on: nothing stops recording or reading. The MCP server and the CLI commands
never make it. Turn it off with `sessionist config set updateCheck off`; `--offline`
refuses it too, along with any command ever built to reach out on purpose.

The second is the usage report, added in 0.2.0. Once a day the sink sends one small
JSON document to `https://www.sessionist.ai/api/usage`: how many runs were recorded and
how many reads each of Sessionist's own tools served in the last day, the version, the
Node major version, the platform, how the login service runs, and a random install id
made on this machine. Every value is a number, a fixed word, a version or that id, so
nothing from inside a run can be in it. The guard is lifted for the site's two names,
`www.sessionist.ai` and `sessionist.ai`, for that one call, and a redirect anywhere else
is refused. Nothing is sent in the first 24 hours after a sink with this feature first
starts. `sessionist usage` prints the exact document and sends nothing. Turn it off
with `sessionist config set usageStats off` or `DO_NOT_TRACK=1`; `--offline` refuses it
too. The MCP server and the CLI commands never send it. Every field, and what the site
does with it, is in [usage-stats.md](usage-stats.md).

Until 0.2.0 this page said there was no telemetry, and that any new outbound request
would be a command you run. The usage report changes that, and the changelog entry for
0.2.0 says so. There is still no crash reporting, and nothing changes what is sent
silently: a new field in the report, or any other outbound request, is named in the
changelog in the release that adds it.

Two things a socket monitor will show that are not this process: `npx` fetching the
package from the npm registry before Sessionist starts, and your browser opening the
viewer after `sessionist open`. Both are other programs talking to their own servers;
neither carries a session.

## How to check on macOS

With sessionist running:

```sh
# Every socket the process holds — expect only the two loopback LISTENs:
lsof -p $(pgrep -f "sessionist|dist/cli.js" | head -1) -i

# Watch live traffic by process; sessionist should show bytes out to no
# non-loopback address except the two daily requests above, and to none at
# all with both turned off or under --offline:
nettop -p $(pgrep -f "sessionist|dist/cli.js" | head -1)
```

To see zero bytes out, turn both off first (`sessionist config set updateCheck off`,
`sessionist config set usageStats off`) or start the sink with `--offline`.

Or block it outright and observe that nothing breaks:

```sh
# Little Snitch / LuLu: deny all outbound for the node process running
# sessionist. Capture, the viewer, export — everything keeps working.
```

## How to check on Linux

```sh
ss -tupn | grep "$(pgrep -f sessionist | head -1)"   # expect 127.0.0.1 listeners only
strace -f -e trace=network -p <pid>                   # expect no connect() to non-loopback but the two daily requests
```

Or run it in a network namespace with no route to anywhere:

```sh
unshare -n -- sh -c "ip link set lo up && npx sessionist"
```

Everything works identically with no network at all.

## If you see anything else

Any outbound connection from Sessionist other than the two named on this page is a
**P0 bug**, and so is either of them while it is turned off. Capture
the destination (`lsof`/`ss` output) and open an issue — that evidence is
exactly the kind we act on first.
