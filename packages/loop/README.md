# Loop

Run many role-based OpenCode agents on schedules. Each agent has a role file, a task, inputs, an output file, an interval, a model, and its own git worktree. See [DESIGN.md](DESIGN.md) for how it works.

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

```bash
cd packages/loop

# 1. A project is a git repo plus the files that describe its purpose and design.
node src/cli.ts project create momentum --repo ~/code/momentum \
  --context docs/vision.md,docs/architecture.md --model github-copilot/claude-sonnet-5.5

# 2. One CEO every hour, twenty quant developers every 30 minutes.
#    Role files roles/CEO.md and roles/quant-dev.md are created in the repo if missing; edit them.
node src/cli.ts agent add momentum --role CEO --every 60
node src/cli.ts agent add momentum --role quant-dev --count 20 --every 30

# 3. Try one agent by hand.
node src/cli.ts agent run quant-dev-1

# 4. Start the server and the web UI at http://127.0.0.1:7420 (or use the desktop app above),
#    then turn the scheduler on with the switch in the header.
node src/cli.ts serve
```

In the web UI, click any agent to change its role file, task, inputs, output, interval or model, run it now, pause it, and read its output, last reply and past runs.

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
