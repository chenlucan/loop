# Loop

Run teams of role-based OpenCode agents on a project's tickets. Each agent has a role file, a task, inputs, an output file, an interval, a model, and its own git worktree. See [DESIGN.md](DESIGN.md) for how it works.

## Requirements

- Node 24 or newer. No `npm install`: Loop has no dependencies.
- The `opencode` CLI, signed in to the providers you want (`opencode auth`, or `/connect` inside OpenCode). Check with `opencode models`.

## Desktop app (macOS)

```bash
packages/loop/desktop/package-mac.sh && open packages/loop/desktop/build/Loop.app
```

Loop's desktop app is OpenCode's Rune desktop built as Loop (see DESIGN.md, "Loop desktop build plan"). It opens on the Team view, starts the Loop server itself (or uses one already running on port 7420), and stops it on quit. This is a local development package: it needs this checkout, Rust and Node.js on the machine.

Click an agent's card to open its conversation in OpenCode's conversation view and steer it; ⌘N opens a plain chat.

## Quick start

A **project** is what you build: a repository, a description and its purpose and design files. A **team** is who builds it: agents with roles and a mission. **Tickets** are the project's pre-defined work, which agents take, finish, block on and propose. (`momentum` below is just an example project name.)

```bash
cd packages/loop

# 1. A project: a git repo plus the files that describe its purpose and design.
node src/cli.ts project create momentum --repo ~/code/momentum --description "A momentum trading strategy" \
  --context docs/vision.md,docs/architecture.md --model github-copilot/claude-sonnet-5.5

# 2. Launch a team: one lead every hour, twenty quant developers every 30 minutes, and the work they start with
#    (work.txt: one ticket per line, "title :: detail").
node src/cli.ts team create momentum research --mission "Find signals worth trading" \
  --member lead:1:60 --member quant-dev:20:30 --items work.txt

# 3. Add more tickets at any time, and see where things stand.
node src/cli.ts ticket add momentum "Risk report :: daily drawdown and exposure" --team research
node src/cli.ts tickets momentum

# 4. Start the server and the web UI at http://127.0.0.1:7420 (or use the desktop app above),
#    then turn the scheduler on with the switch in the header.
node src/cli.ts serve
```

Loop offers eight roles with starter role files: dev, reviewer, ci, quant-researcher, quant-dev, trader (recommends, never trades), pnl-reporter and devops; any other name works as a custom role. Reviewers, CI, traders, PnL reporters and read-only roles plan: they read the tickets and propose new ones. Everyone else takes the next open ticket for their team on each run and reports it done, in progress or blocked. The Dashboard shows a card per team, colored by how it's doing (blocked, needs attention, working, on track, idle, paused), with blockers under "Needs you". A project with a GitHub remote can keep its tickets as GitHub issues labeled `loop`. The desktop app has four sections in the sidebar: Dashboard (progress for all projects, a project or a team), Projects and Teams (new, list, edit) and Sessions (every agent's conversation).

## Where things go

| What | Where |
|---|---|
| Database | `~/.loop/loop.db` |
| Each writing agent's worktree | `~/.loop/worktrees/<project>/<agent>`, on branch `loop/<project>/<agent>` |
| Latest output of every agent, readable by all agents | `~/.loop/projects/<project>/out/<agent>.md` |
| Full event log of each run | `~/.loop/runs/<run>.jsonl` |
| The agent's OpenCode session (memory across runs) | `ses_loop_<agent id>`, visible in OpenCode's session list |

Set `LOOP_HOME` to keep state elsewhere.

## Settings

| Variable | Default | Meaning |
|---|---|---|
| `LOOP_HOME` | `~/.loop` | State folder |
| `LOOP_CONCURRENCY` | `4` | Most agents running at once |
| `LOOP_RUN_TIMEOUT_MIN` | `30` | A run is stopped after this many minutes |
| `LOOP_OPENCODE` | `opencode` | Path to the OpenCode CLI |

## Permissions

Each agent has a permission profile, enforced by OpenCode through an agent file Loop writes before every run:

| Profile | May | Default for |
|---|---|---|
| `readonly` | Read any file, browse the web, write only its own output file. No shell commands. | CEO, CTO, CFO, COO, BD, lawyer, legal, PM, product-manager, ticket-manager, reviewer, analyst |
| `builder` | Edit files and run commands, but not change OpenCode config (`.opencode/`) | every other role |
| `full` | Whatever OpenCode allows by default | agents created before profiles existed |

## Warning

Agents run with `opencode run --auto`, which approves every action their profile doesn't deny. A builder can still run any shell command as your user; worktrees keep agents off each other's files, not off your machine. Run builders in a container before leaving Loop unattended on a machine that matters.
