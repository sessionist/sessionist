# Contributing

Sessionist is open source, with closed development. The source is public so you can audit exactly what a tool that records your prompts is doing, and so you can fork it under the [MIT licence](LICENSE). Development happens in one place, by the maintainer.

## Code pull requests are not accepted

A pull request with code will be closed with thanks and without review. This is not a judgement of the change. One author holds the copyright, there is no contributor agreement, and that is what keeps the licence simple for everyone who uses the tool.

## What helps

- **A bug report with the run attached.** [Open an issue](https://github.com/sessionist/sessionist/issues/new/choose) and attach the session file: `sessionist list` shows recent runs, and `sessionist export <id>` writes one. If you captured the raw OTLP batch your agent sent, attach that too. The batch is the evidence, and the test harness replays it against the reader. Issues are public and a session file carries your prompts, so attach only what can be seen by anyone.
- **Something you cannot post publicly.** The private route is on the [support page](https://sessionist.ai/support).
- **A question, an idea, or what did not work for you.** [Discussions](https://github.com/sessionist/sessionist/discussions).
- **A security problem.** Report it privately; [SECURITY.md](SECURITY.md) says how.

## When a framework is the cause

Sessionist reads the current OpenTelemetry GenAI conventions and adapts to no framework. If a framework emits something the conventions do not define, the fix belongs in that framework. We will say so in the issue, with the attribute names, so you have something exact to file upstream.

## Conduct

There is no code of conduct document. GitHub's terms apply, and the maintainer removes anything that is not about making the tool better.
