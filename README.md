# Loop

**Run a team of AI agents on your project.** Loop is a desktop app and server for bootstrapping a digital team: give a project its purpose and design files, spawn agents with roles (a CEO, twenty quant developers, a reviewer, a lawyer...), and let each one work on its own schedule, in its own git worktree, with any model you have access to. Click an agent to read its conversation and steer it.

Loop is built on [OpenCode](https://github.com/anomalyco/opencode), the open source coding agent, and uses it for everything an agent does: models and providers, tools, permissions, sessions and the conversation view.

> Loop is early. Expect rough edges and breaking changes.

## What an agent has

| | |
|---|---|
| **ID** | A short ID such as `#6cbe77`, shown on its card and written into every commit it makes |
| **Role** | Reads `roles/<role>.md` by default (for example `roles/CEO.md`) |
| **Schedule** | Runs every N minutes, after a teammate's output changes, or on demand |
| **Tickets, inputs, output** | The ticket it works on, which files to read, and the output file it keeps up to date for the team |
| **Worktree and repo** | Its own branch `loop/<project>/<agent>`, so agents don't overwrite each other |
| **Model** | Any model from any provider OpenCode supports, switchable at any time |
| **Permissions** | `readonly` (for roles such as CEO, lawyer, reviewer), `builder`, or `full` |

**Project, team, tickets.** A project is what you build: a repository and its purpose and design files. A team is who builds it: agents with roles and a shared mission, launched, paused and measured together. Tickets are the project's pre-defined work: leads and reviewers plan them, the others take the next ticket on each run and report it done, in progress or blocked. The app has four sections: Dashboard (progress, blockers and cost for all projects, a project or a team), Projects and Teams (new, list, edit) and Sessions (every agent's conversation, one click away).

## Get started

You need:
- **Node.js 24** or newer. Loop's server has no dependencies, so there's no `npm install`.
- **The OpenCode CLI**, signed in to the providers you want to use. See [OpenCode's installation guide](https://github.com/anomalyco/opencode#installation), then check with `opencode models`.
- **git.**

```bash
cd packages/loop

# A project is a git repo plus the files that describe its purpose and design.
node src/cli.ts project create momentum --repo ~/code/momentum \
  --context docs/vision.md,docs/architecture.md

# Launch a team: one lead every hour, twenty quant developers every 30 minutes,
# and the tickets they start with (one per line, "title :: detail").
node src/cli.ts team create momentum research --mission "Find signals worth trading" \
  --member lead:1:60 --member quant-dev:20:30 --items work.txt

# Start the server and web UI at http://127.0.0.1:7420, then turn the scheduler on.
node src/cli.ts serve
```

See [packages/loop/README.md](packages/loop/README.md) for every command, setting and file location.

## Desktop app

The Loop desktop app is OpenCode's desktop app (written in Rust on the Rune UI framework) built as Loop: Loop's name and wordmark, its own data folder, no OpenCode updater, the Team view and dashboard on Home, and the Loop server started inside the app.

To build it on macOS you need Rust, in addition to the requirements above:

```bash
packages/loop/desktop/package-mac.sh && open packages/loop/desktop/build/Loop.app
```

For a self-contained, signed release build (Node.js bundled), see [packages/loop/desktop](packages/loop/desktop). Windows and Linux builds come from the [Loop desktop workflow](.github/workflows/loop-desktop.yml).

## Safety

Agents run unattended through `opencode run --auto`, which approves every action their permission profile doesn't deny. A `builder` agent can run shell commands as your user. Worktrees keep agents off each other's files, not off your machine, so run builders in a container or a dedicated machine before leaving Loop running unattended.

## How this repository is organized

This repository is a fork of OpenCode. Loop adds to it, and keeps OpenCode's code so it can follow OpenCode's updates.

| Path | What |
|---|---|
| [`packages/loop`](packages/loop) | Loop: server, CLI, web UI, desktop plugin and packaging |
| [`packages/loop/DESIGN.md`](packages/loop/DESIGN.md) | How Loop works, and where it's going |
| [`packages/desktop`](packages/desktop) | OpenCode's desktop app, with build-time switches that let it be built as Loop |
| everything else | OpenCode, as upstream |

The `README.*.md` translations, `CONTRIBUTING.md` and the other root files describe OpenCode and are kept as they are upstream.

## Contributing

Issues and pull requests are welcome at [github.com/chenlucan/loop](https://github.com/chenlucan/loop/issues). Changes to OpenCode itself, rather than to Loop, are best proposed [upstream](https://github.com/anomalyco/opencode).

## License

MIT, like OpenCode. See [LICENSE](LICENSE). Loop is not affiliated with or endorsed by the OpenCode project.
