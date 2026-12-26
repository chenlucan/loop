# Loop: design

Loop is a desktop app for running a digital team on a project. On one side is the project: a git repository and the files that describe its purpose and design. On the other side are models from any provider OpenCode connects to. In between is the team: any number of agents, each with an ID, a role, a task, inputs, an output, a schedule, permissions and a model. Loop runs them on their schedules. The user watches the whole team from one screen, opens any agent's conversation to read what it did and steer it, and spawns more agents in one step.

Out of scope for now: user login. Planned but not built yet: a metrics dashboard (section 3).

## 1. What we have: OpenCode

OpenCode already does the hard part of running a coding agent:

| Need | What OpenCode provides | How Loop uses it |
|---|---|---|
| Models and providers | `@opencode/ai`: about 38 providers, plus subscription sign-ins (GitHub Copilot, ChatGPT, Google AI plan, Claude Agent), API keys, local models (Ollama, LM Studio, vLLM) and OpenAI-compatible gateways | Loop never talks to a model. It passes `--model provider/model` and lists choices with `opencode models` |
| The agent loop | Event-sourced sessions on SQLite; one model call per step; tools for reading, editing, shell, search; compaction when context fills | One OpenCode session per Loop agent. Each scheduled tick adds a message to that session, so the agent remembers earlier ticks |
| A runner | `opencode run --session <id> --model <m> --format json --auto <message>` runs one prompt, creates the session if needed, and streams JSON events (`step_start`, `text`, tool events, `step_finish` with cost and tokens) | Loop starts one `opencode run` process per tick, in the agent's working folder, and records the events |
| A background service | One `opencode` server per machine owns sessions and credentials; `opencode run` connects to it | Loop shares the user's existing service, so providers the user connected work for every agent |
| Worktrees | `git worktree` support in OpenCode and in git | Loop creates one worktree per writing agent itself, so its paths and branch names stay predictable |

What OpenCode does not have, and Loop adds: projects that group agents, roles as files, schedules per agent, declared inputs and outputs, a fleet view, and a scheduler that keeps many agents running without stepping on each other.

## 2. What we are building

```
             browser (fleet view, agent zoom)        loop CLI
                         │  HTTP + JSON                  │
                         ▼                               ▼
   ┌─────────────────────────────── loop server (Node) ──────────────────────────────┐
   │  API ── Store (node:sqlite: projects, agents, runs)                             │
   │   │                                                                             │
   │  Scheduler ── every 15 s: find due agents, respect concurrency limit            │
   │   │                                                                             │
   │  Runner ── prepare workspace (git worktree) ── build prompt ── spawn            │
   │              opencode run --session ses_loop_<agent> --model <m> --format json  │
   │            ── parse JSON events ── save run, log, output                        │
   └─────────────────────────────────────────┬───────────────────────────────────────┘
                                             │ child processes
                                             ▼
                       opencode background service (models, sessions, tools)
```

### Concepts

**Project.** A named piece of work tied to one git repository, with a short description of what it is.
- `repo`: path to the git repository.
- `baseBranch`: the branch worktrees start from (default: the repo's current branch).
- `contextFiles`: files that describe the project's purpose and design, for example `docs/vision.md` and `docs/architecture.md`. Every agent is told to read them.
- `rolesDir`: where role files live, default `roles/` inside the repo. Role files are versioned and reviewed like code.

**Project, team and tickets: what each one is.** These are three separate things, because they answer different questions:

| | Answers | Holds |
|---|---|---|
| **Project** | *What* are we building? | One repository, its purpose and design files, its ticket list, the agents' outputs |
| **Team** | *Who* works on it? | A group of agents in a project with a shared mission, launched, paused and measured together |
| **Tickets** | *How far* along is it? | The project's pre-defined work and its history |

A project has one list of tickets and one or more teams. Merging project and team would work for one team per repository, but not for a research team and a build team on the same code, or a reviewer team that checks another team's work. So they stay separate, but a new project starts with a team named `core`, and the first team you launch replaces it while it's still empty. With one team, you never have to think about the difference.

**Team.** `name`, `mission` (sentences every member reads at the top of each run) and its agents. **New team** creates the team, N agents of each role ("lead 1 60", "quant-dev 3 30": role, how many, every how many minutes) and the work it starts with, in one step. A team can be paused and resumed as a unit. Deleting a team deletes its agents and returns its unfinished tickets to the tickets, for any team.

**Ticket.** One piece of pre-defined work, as a team would file in GitHub: `title`, optional `detail`, `status` (`todo`, `doing`, `blocked`, `done`), the team it belongs to (or any team), the agent working on it, and the latest note (what was delivered, or what is in the way). Every change is recorded with who made it, which is what the activity feed shows.

**How agents use tickets.** Each agent has a ticket mode (`itemMode` in the code), from its role:
- **take** (builders: developers, analysts...): when a scheduled run starts, the agent keeps the ticket it has in progress, or takes the first open ticket for its team, then for any team. Taking is atomic, so two agents starting at once get different tickets. The run's reply ends with `Ticket: done — …`, `Ticket: in progress — …` or `Ticket: blocked — …` (the earlier wordings `Task:` and `Item:` are still read), which Loop applies to the ticket.
- **plan** (CEO, CTO, PM, leads, reviewers, architects, and every read-only agent): sees the whole ticket list and proposes the work the team should do next.

Any agent may propose tickets with lines like `New ticket: <title> :: <detail>` in its reply (at most five per run, duplicates of open tickets ignored). Proposals join the agent's team's ticket list. So a lead plans, developers deliver, reviewers check and propose fixes, and the user steers by adding, reordering, reopening or unblocking tickets.

**Project, team and agent, as the user sees them.**
- **Project:** a folder you pick, best a git repository. In a git repository each agent works in its own worktree on its own branch; in a plain folder agents share the folder and are told not to use git. Loop doesn't import OpenCode's projects: a Loop project exists only when you create it in Loop.
- **Team:** picks a project; a project can have several teams.
- **Agent:** a model and a role. Loop offers a short list of roles, each with a starter role file and defaults: **dev**, **reviewer**, **ci**, **quant-researcher**, **quant-dev**, **trader** (recommends, never places orders), **pnl-reporter** and **devops**. Any other role name works as a custom role.

| Role | Permissions | Tickets | Runs every |
|---|---|---|---|
| dev | builder | takes | 30 min |
| reviewer | read-only | plans (files fixes) | 60 min |
| ci | builder | plans (files failures) | 30 min |
| quant-researcher | builder | takes | 60 min |
| quant-dev | builder | takes | 30 min |
| trader | read-only | plans | 60 min |
| pnl-reporter | builder | plans (files anomalies) | daily |
| devops | builder | takes | 60 min |

**Managing by team health.** The Dashboard is a grid of team cards, one per team, colored by health, so a glance says where to look:

| Health | When | Color |
|---|---|---|
| Blocked | a blocked ticket, or a failed run in the last day | red |
| Needs attention | open tickets, but nothing moved in a day | amber |
| Working | an agent is running or a ticket is in progress | green |
| On track | tickets moving, nothing running right now | green |
| Idle | no open tickets | grey |
| Paused | no agents, or all paused | grey |

Each card shows the team's roles (with icons), a progress bar, what's in progress and to do, tickets done this week, and either its blocker or its latest news. Blockers from every team gather under "Needs you" below the cards. Pages keep one primary button; the rest is in a "⋯" menu. Agent cards show role, state and current work, open the agent's session when clicked, and keep their actions in "⋯". Tickets are a list: open ones first (in progress, blocked, to do), then the latest done.

**Tickets as GitHub issues.** A project whose folder has a GitHub remote can switch its tickets to GitHub issues (the project page offers it; switching is explicit, because it posts as the account `gh` is signed in with):
- Issues labeled `loop` are the project's tickets. Open is to do, `loop:doing` in progress, `loop:blocked` blocked, closed done; `team:<name>` is the team.
- Loop checks every 15 seconds for issues changed since its last check (one cheap request when nothing changed): new issues become tickets, and edits or closes made on GitHub win. Webhooks would be instant but need a public address, which a desktop app doesn't have.
- Connecting answers at once and files the existing tickets in the background, one project queue, so clicking twice can't file them twice. The project page shows the progress, then "synced Ns ago" or the error.
- Changes made in Loop go to GitHub at once, in order per project: new tickets and agents' proposals become issues ("Filed by quant-dev-1 #f0e5b0 in Loop"), taking a ticket adds `loop:doing` and a comment naming the agent, a blocked or done report becomes a comment (and closes the issue when done), and deleting a ticket closes its issue as "not planned".
- Agents never call GitHub; they keep writing `Ticket: …` lines, and Loop does the rest.
- Switching off keeps the issues and stops syncing.

**Open question: how agents talk to each other.** Hard, so not built yet. What exists today: every agent's latest output is readable by all (the shared outputs folder), tickets carry work and notes between agents, and `triggerAfter` runs an agent when another's output changes. Options to discuss:
- **Team channel:** one running log per team that every member reads at the start of a run and may append to, with `@agent` or `@role` mentions that wake the one mentioned. Simple and visible; can get noisy.
- **Direct messages:** an agent sends a message to another agent's session, as the user's chat does today; the receiver sees it on its next run. Precise; harder to follow from outside.
- **Handoffs through tickets only:** no chat at all; agents talk by filing, commenting on and assigning tickets (GitHub issues, once tickets live there). Auditable and already half-built; slow for quick questions.
- **Between teams:** tickets addressed to another team, and each team's lead (or a liaison role) reading the other teams' outputs and channels.
- **Rituals:** a scheduled stand-up run where each team's lead summarizes, and a weekly review across teams.

The likely first step is tickets for work plus a team channel for coordination, since both are visible to the humans watching the dashboard.

**Home is Loop's.** Loop builds set `OPENCODE_RUNE_HOME=plugin`: Home shows only the plugin's four sections (no OpenCode search box or session list), and pressing Home while on Home stays there instead of switching to the previous tab or a new session.

**The app's four sections.** Home has the four sections; the sidebar lists them too, with every project under Projects and every team (`project / team`) under Teams. Agents appear as cards on their team's page.
- **Dashboard:** progress over the last 7 days for all projects, one project or one team (picked at the top), with blockers, team progress, activity, and runs, models and cost.
- **Projects:** the list (name, description, progress), **New project** (name, what it is, repository folder with a folder picker, purpose and design files, base branch, default model), and each project's page: **Edit** (description, files, base branch, model; the name and repository stay, because worktrees and branches are named after them), **Delete** (refused while an agent runs; the repository and branches stay), **Add tickets**, **New team**, its teams and its tickets.
- **Teams:** the list (shown as `project / team`, with mission, agents and progress), **New team** (project, name, mission, agents as "role count every", model, tickets to start with), and each team's page: **Edit** (name, mission), **Delete**, **Pause or resume**, **Add tickets**, **Add agents**, its agents (run, settings including moving to another team, delete) and its tickets.
- **Sessions:** every agent's OpenCode session, newest activity first, filtered by project or team; click one to read and steer.

Work tickets are called **tickets** in the interface, the CLI and the agents' instructions, because that's how teams already track work in GitHub. An agent's own `task` field is labeled **standing instructions**, so the two don't collide. In the code and API they are still `item`.

**Progress is the main view.** Loop is watched at the level of the team and the project, not the individual chat:
- **Loop:** every project's progress bar, tickets finished this week, teams, agents, cost.
- **Project:** done, in progress, blocked (with each blocker and an action) and to do; tickets finished and cost per finished ticket this week; every team's progress; the activity feed.
- **Team:** its own progress, agents running and paused, and cost.

Conversations are still one click away, from an agent's card or a ticket, for when something needs a closer look.

**Role.** A markdown file, `<rolesDir>/<role>.md`, that says who the agent is, what it cares about and what it must not do. Adding an agent with role `CEO` reads `roles/CEO.md` by default. If the file doesn't exist, Loop creates it from a starter template the user can edit.

**Agent.** One worker in a project.

| Field | Meaning | Default |
|---|---|---|
| `name` | Display name, unique in the project | `<role>-<n>` |
| `role` | Role name | required |
| `roleFile` | Path of the role file | `<rolesDir>/<role>.md` |
| `task` | What to do on each run | from the role file |
| `inputs` | Files or folders to read first, on top of the project's context files | none |
| `output` | File the agent must write or update on each run | `loop/out/<name>.md` |
| `intervalMinutes` | How often it runs; 0 means only when started by hand | 60 |
| `model` | `provider/model` from `opencode models`; can change at any time | the project default |
| `workspace` | `worktree`: its own git worktree and branch `loop/<name>`; `repo`: works in the repo folder directly | `worktree` |
| `repo` | A different repository for this agent | the project's repo |
| `enabled` | Whether the scheduler runs it | true |

**Agent ID.** Every agent has a short, permanent ID such as `#5f61aa`, shown next to its name (`quant-dev-3 #5f61aa`) everywhere: cards, conversation, logs. The ID makes it clear which work belongs to which agent:
- **Branch:** `loop/<project>/<agent>`.
- **Commits:** in an agent's own worktree, git's author is set to `quant-dev-3 (Loop #5f61aa)` with email `loop-5f61aa@agents.loop`, and every commit message ends with the trailer `Loop-Agent: quant-dev-3 #5f61aa`. So `git log --author='#5f61aa'` or a search for the trailer finds an agent's work, even after it is merged.
- **Output file:** starts with the agent's name and ID.
- **Current work:** each reply starts with `Working on: <ticket, PR, file or topic>`, and the card shows that line, so the fleet view says what every agent is doing right now.
- **OpenCode session:** `ses_loop_<id>`.

**Run.** One tick of one agent: when it started and ended, status (`running`, `done`, `failed`), model used, cost and tokens, the agent's final reply, and the full event log.

### How a run works

1. The scheduler finds agents that are enabled, not running, and due (`last start + interval ≤ now`). It starts at most `LOOP_CONCURRENCY` runs at once (default 4) and queues the rest.
2. The runner prepares the workspace. For `worktree` agents it creates `~/.loop/worktrees/<project>/<agent>` on branch `loop/<agent>` the first time, then reuses it.
3. It builds the message: the role file's text, the project context files and inputs to read, the task, the output path, and the time since the last run. The prompt says what to do; the agent reads the files itself.
4. It spawns `opencode run` in the workspace with the agent's model and a stable session ID, `ses_loop_<agentId>`, so the agent keeps its history between runs.
5. It reads the JSON events as they arrive, stores them under `~/.loop/runs/<runId>.jsonl`, and records the run's result, cost and tokens.
6. The UI shows the agent's output file, read from its workspace.

### Talking to an agent

Clicking an agent's card opens its conversation: the agent's OpenCode session, rendered as a chat thread.
- Every scheduled run appears as a collapsed "Scheduled run" message (the full prompt opens on click), followed by the agent's replies and its tool calls (file reads, edits, shell commands) with their status.
- A message box at the bottom lets the user steer the agent:
  - **If the agent is running**, the message is added to the live run with OpenCode's `POST /api/session/<id>/prompt`; OpenCode delivers it at the next safe point, so the agent changes course mid-run.
  - **If it is idle**, Loop starts a run whose prompt is the user's message, with the agent's usual folder, model and permissions. It is recorded like any run, with the note "Message from you".
- The thread refreshes while the agent works. Settings, output file, runs, changes and role file stay one click away, in tabs beside the conversation.

### Why agents don't conflict

- Each writing agent has its own worktree and branch. Twenty quant developers produce twenty branches, never edits to one folder.
- Every agent writes its own output file.
- Agents share knowledge through git: the base branch, the project files and each other's output files. Merging a branch is a human decision for now.

### Safety, for now

`opencode run --auto` approves every permission that isn't explicitly denied. Loop runs agents in worktrees so an agent can only damage its own branch, but agents can still run shell commands as the user. Before running Loop unattended on shared machines, add deny rules to the role's OpenCode agent config, or run Loop inside a container. This is noted, not solved, in version 1.

### Interfaces

**Desktop app.** Loop is a full OpenCode client, not only a dashboard, so its desktop app is built on OpenCode's own Rune desktop (`packages/desktop`), which runs on macOS, Windows, Linux and, compiled to WebAssembly, in the browser.
- Rune's crates are made to be embedded: `session-view` renders full OpenCode transcripts, `opencode-kit` is the client and data model, and `composer-input`, `review`, `terminal`, `opencode-code-view` and `opencode-pickers` cover the rest. Loop reuses them instead of rebuilding a session timeline, composer, permission prompts and diffs.
- Step 1 (now): a Rune plugin (`plugins/loop/`, JavaScript, no Rust changes) adds Loop's Team view to OpenCode desktop's Home screen and sidebar. It reads projects and agents from the Loop server, and clicking an agent opens its session (`ses_loop_<id>`) in OpenCode's own conversation view, where the user reads and steers it.
- Step 2: ship a standalone, Loop-branded build of the forked OpenCode desktop with the Team view built in (name, icon, bundle ID, update endpoints), and the Loop server bundled.
- Step 3: move Loop's orchestration (agents, schedules, triggers, worktrees, permissions) into OpenCode core as server-side features, so the desktop app is a pure OpenCode client and the Node Loop server goes away.
- The earlier macOS-only Swift wrapper is gone; `desktop/package-mac.sh` packages the Loop-branded Rune build as `Loop.app`.

**Web UI** at `http://127.0.0.1:7420` (the same UI the desktop app shows, also reachable from a browser):
- Fleet view: every project and its agents as cards with role, model, schedule, status, last run and next run.
- Agent view: edit role, task, inputs, output, interval and model; run now; pause; see past runs, the last reply, the output file and the event log.
- Project view: create a project, add one agent or many at once (for example 20 `quant-dev` agents).

**CLI** (`node packages/loop/src/cli.ts`):
- `loop serve`: start the server, scheduler and UI.
- `loop project create <name> --repo <path> [--context a.md,b.md] [--model m]`
- `loop agent add <project> --role <role> [--count n] [--every 30] [--model m] [--task …]`
- `loop agent run <agent>`: run one agent now and print its reply.
- `loop list`: projects and agents.

**HTTP API** (JSON): `GET/POST /api/projects`, `GET/PATCH/DELETE /api/agents/:id`, `POST /api/projects/:id/agents`, `POST /api/agents/:id/run`, `GET /api/agents/:id/runs`, `GET /api/runs/:id/log`, `GET /api/agents/:id/output`, `GET /api/models`.

### Technology choices

- **Node 26 with no dependencies.** It uses Node's built-in TypeScript type stripping, `node:sqlite`, `node:http` and `child_process`. It runs without installing anything, and it doesn't need Bun.
- **OpenCode out of process.** Loop drives the installed `opencode` binary. This keeps Loop small and works with the user's existing sign-ins today. Later, Loop can switch to running `@opencode/sdk` in-process (the "transparent harness" fork plan) behind the same runner interface.
- **State in `~/.loop`** (`LOOP_HOME` overrides it): `loop.db`, `runs/`, `worktrees/`.

### Loop desktop build plan

A branding audit of `packages/desktop` (2026-12-25) found a partial switch and a list of hardcoded sites.

**What a build variable already sets** (read with `option_env!` at `cargo build` time, and by the packaging scripts): window title (`OPENCODE_RUNE_WINDOW_TITLE`), bundle ID, which is also the Windows app ID and the Linux window class (`OPENCODE_RUNE_BUNDLE_ID`), URL scheme (`OPENCODE_RUNE_URL_SCHEME`), app name, executable and icon in the macOS bundle (`OPENCODE_RUNE_APP_NAME`, `OPENCODE_RUNE_EXECUTABLE`, `OPENCODE_RUNE_ICON`), and the background service file (`OPENCODE_RUNE_SERVICE_FILE`). They must be exported before `cargo build`; without them a build silently comes out as "OpenCode Dev".

**What is hardcoded and must be patched:**

| Site | Today | Why it matters for Loop |
|---|---|---|
| `apps/desktop/src/workspace/system/dirs.rs` `APP_ID`, `DEBUG_APP_ID`, logs prefix | `rune-opencode`, `opencode-rune` | Loop would share OpenCode's settings, tabs, plugins and database |
| `crates/win-install/src/product.rs` `FAMILY`, `PUBLISHER`, `HOMEPAGE`, exe names | `anomaly.opencode-rune`, "OpenCode" | The single-instance lock would hand Loop's launch to a running OpenCode |
| `features/updater/src/config.rs` feed URL, Apple team, team bundle ID | `opencode.ai/update`, `5NZ4Q7NXJ4` | The updater runs on every channel, even `local`; it must not offer or install OpenCode |
| `plugins/updater/whatsnew.js` | `opencode.ai/changelog.json` | Shows OpenCode's changelog |
| `dirs.rs` `official()`, `servers/sidecar/cli.rs` `find_official_*` | OpenCode's old Electron data and installed apps | Loop would import OpenCode's profile |
| Wordmark: `surfaces/egg.rs`, `features/egg/src/view.rs`, `shell/view/splash.rs` | "opencode" pixel geometry | Visible OpenCode logo |
| About page, app menu, tips, feedback and docs links, ~55 i18n strings | opencode.ai, anomalyco/opencode | Visible OpenCode identity and links |

**Kept on purpose:** the bundled OpenCode CLI and background service (Loop is an OpenCode client, so it may share the user's `opencode serve --service`); OpenCode's default theme name; the browser and office engines (downloaded from opencode.ai, optional, can be built without).

**Approach:** extend the existing `OPENCODE_RUNE_*` build variables, read with `option_env!` at each hardcoded site and defaulting to today's OpenCode values, rather than a new module. It matches how upstream already does white-label settings, so the patches could be proposed upstream. So far: `OPENCODE_RUNE_DATA_ID` names the data, debug and log folders (and so the single-instance lock), stops loading OpenCode's shared `rune-opencode/plugins` and stops importing OpenCode's old app data; `OPENCODE_RUNE_UPDATER=off` turns the updater off at build time. What's New skips `local` builds, which white-label builds are. That keeps the fork's patch to roughly 10–15 files touched in one way, eases upstream rebases, and could be proposed upstream as a white-label switch.

**Order of work:**
1. Brand module, then the data folder and single-instance lock, so Loop never touches OpenCode's data.
2. Updater and What's New off for Loop builds.
3. No import from OpenCode's old data; CLI from the bundle or PATH.
4. Build variables for name, bundle ID, URL scheme (`loop`) and icon, with the channel left as `local` so no stable/dev special cases apply.
5. Wordmark, About, menus, links and strings.
6. The Loop plugin built in, and the Loop server started by the app.

**Risks to watch:** a Loop build made with channel `stable` or `dev`, or with an `ai.opencode.desktop*` bundle ID, could be replaced by an OpenCode update (update signatures are off and only the Apple team is checked); another URL scheme turns off the Console sign-in return flow, which Loop must handle itself; every upstream rebase carries the patches.

## 3. Later: metrics dashboard

Not built yet, but the data model is ready for it. Every run already records agent, model, start and end time, status, cost and tokens, and every commit carries the agent's ID. A dashboard would add:
- **Per project:** runs, cost and merged commits over time; open agent branches; how long work waits for review.
- **Per agent:** success rate, cost per run, how often its branch gets merged, time from first commit to merge.
- **Per model:** the same numbers grouped by model, to compare models on the same roles and tasks (cost against merged work, failure rate, speed).
- **Benchmarks:** fixed tasks run on a schedule against several models, scored by tests, so model choices rest on evidence.

Until then, nothing in Loop should drop this data: keep runs, logs and the attribution rules above.

## 3b. Later: Loop orchestration in OpenCode core

Today Loop's server sits beside OpenCode and drives it through the `opencode` CLI and API. The goal is for the team features to live in OpenCode core, so any OpenCode client (the Loop desktop, the TUI, the SDK, the fork's embedders) can run a team, and the Loop server shrinks to nothing.

**What core already has, and what Loop maps onto it:**

| Loop today | OpenCode core today | Fit |
|---|---|---|
| Interval schedule, Run now, pause | `Automation` with `every` / `cron` / `at` triggers, `run`, `pause`, `resume` (`/api/experimental/automation`), SQLite-leased scheduler, timeouts, run count, last outcome | Good: an agent's schedule is an automation |
| One long-lived conversation per agent (`ses_loop_<id>`) | Prompt action `to: { session }` | Good |
| `triggerAfter` (run when another agent's output changes) | `event` trigger, but only for MCP server events | Gap: needs an internal event source |
| Per-agent worktree on `loop/<project>/<agent>` | `Worktree` API (`create`, `list`, `remove`, `refresh`) | Good: a member owns one worktree |
| Role file, permission profile (`readonly` / `builder` / `full`) | Agents (`Agent.ID`, config agents with permissions) | Good: a member runs as an agent |
| Model per agent, switchable | Model on the prompt target and session | Good |
| Agent ID, commit author, `Loop-Agent:` trailer | none | Gap |
| Shared outputs folder, publish on change | none | Gap |
| Claims board | none | Gap: new durable state |
| Team grouping, counts, spawn N | none | Gap |
| Metrics | `usage` group, per-session cost and tokens | Partial |

**Proposed shape: one experimental `team` group, built from those parts.**

- A **Team** belongs to a Project and lists its purpose files.
- A **Member** is the only new aggregate: `{ id (mem_…), teamID, name, role, roleFile, agent, model, sessionID, worktree, automationID, output, inputs, triggerAfter }`. Creating a member creates its worktree, its session (running as its agent) and its automation, in one call. Deleting it removes them.
- **Claims** are a durable table keyed by (team, normalized key) with holder and expiry, written through events like the rest of core.
- **Run prompts** are composed in core (role, purpose files, inputs, claims, teammates' recent work), replacing `runner.ts`.
- **Output changes** publish a core event, which a new internal automation trigger (`{ type: "member-output", member }`) listens for. That closes the `triggerAfter` gap without MCP.
- **Attribution:** the member's worktree gets its own commit identity and trailer, set when the worktree is created.

**Rules from `AGENTS.md` this follows:**
- Routes at `/api/experimental/team/...`, identifiers `experimental.team.*`, description "Experimental: may change without compatibility guarantees", SDK at `client.experimental.team.*`, regenerated with `bun run generate`.
- A `team` flag in `packages/schema/src/config/flag.ts`, read with `Flag.enabled("team")`: on in dev builds, off in releases until shipped.
- Schema → Core and Protocol → Server dependency direction; durable events minimal; no waiting on plugins in handlers.

**Order of work, one PR each:**
1. Flag plus `Team` and `Member` schemas and storage, with create, list and delete (no scheduling yet).
2. Member creation wires the worktree, session, agent and automation.
3. Core-composed run prompts and member output publishing.
4. Claims table and API, and claims in prompts.
5. The internal `member-output` automation trigger.
6. Loop desktop plugin switches from the Loop server to `client.experimental.team`; the Loop server keeps working against older OpenCode versions until removed.

**Open questions for the team:**
- Should a member's automation own a fresh session per run (core's `subagent` target) or one long-lived session (Loop's model)? Loop's long-lived session is what makes steering natural; core's per-run sessions keep context small.
- Should claims be general core state (useful for any multi-session work), or team-only?
- Upstream or fork-only: this touches public API, so upstreaming needs OpenCode maintainers' agreement.

## 4. Build order

1. Store and CLI: projects, agents, role templates.
2. Runner: worktree, prompt, `opencode run`, event parsing, run records.
3. Scheduler: intervals, concurrency, restart safety (runs left `running` at startup are marked failed).
4. HTTP API and web UI: fleet view, agent view, add many agents.
5. End-to-end check on a sample project with a CEO and several quant developers.
6. Later: merge helpers, deny-by-default role permissions, event triggers, in-process SDK.

## Pull requests (Phase 2, step 1)

- Opt-in per project ("Finished tickets become pull requests"), only when its tickets are GitHub issues. Turning it on asks first: Loop pushes branches and opens pull requests as the account `gh` is signed in with.
- One branch per ticket, `loop/<project>/ticket-<issue>-<slug>`, cut from the base branch as it is on GitHub (the project's base branch if GitHub has it, else the repository's default). The agent's worktree switches to it for the run; work left uncommitted is committed on the previous branch first. Agents' report files stay out of commits.
- Agents never push. When an agent reports `Ticket: done`, Loop pushes the branch and opens a pull request titled after the ticket, with "Closes #N", or reuses the open one. A branch with no commits beyond the base (research, docs written elsewhere) stays plain done.
- Ticket statuses gain **In review** (`review`, label `loop:review`). Loop checks open pull requests with each GitHub sync: merged → done (and the issue closes), closed unmerged → blocked with the reason. Pushing or opening failing → blocked with the error.

## Review and merge gate (Phase 2, step 2)

- A **reviewer** agent's run, in a project with pull requests, reviews one open pull request that has no verdict for its latest commit (two reviewers never take the same one). Loop fetches it, checks its code out (detached) in the reviewer's worktree, and puts the changed files and the diff (up to 60,000 characters) in the brief. The reviewer ends with `Review: approve — …` or `Review: changes — …`.
- Loop posts the verdict on the pull request as a GitHub review. GitHub refuses an approval or change request on the account's own pull request (Loop opened it as that account), so the verdict then goes in as a comment, and Loop records it on the ticket (`review`, `reviewedHead`) either way.
- **Changes** send the ticket back to the agent who made it (in progress, "Changes requested by …"); its next run continues on the same branch, and its next `Ticket: done` pushes to the same pull request and asks for a new review.
- **Merge rule**, per project: *a person merges* (default; approved pull requests are listed under Needs you and open on GitHub), or *Loop merges* once a reviewer approved and every check passed (or there are none), squashing and deleting the branch. Either way a merged pull request makes the ticket done and closes its issue.

The sidebar now lists Projects with their teams nested under them; Home is Loop's Dashboard, and OpenCode's own Sessions list shows the agents' sessions, so Loop's Dashboard, Teams and Sessions entries are gone (user feedback, 2026-12-26).

## Budgets and quiet runs (Phase 2, step 3)

Before the scheduler starts a due agent, `Budget.hold` (src/budget.ts) may hold it back, and the card says why. Runs a person starts (Run now, chat) are never held.

- **Out of budget.** A team can have a daily budget in dollars. Once its agents' runs since local midnight cost that much, none of them start until the next day. Cost is known when a run ends, so runs already going can take the team past its budget.
- **Provider paused.** A run that fails with a credit error pauses every agent on that provider (the first part of the model, such as `openrouter`) until a person clicks Resume under Needs you. A rate-limit error pauses them for 15 minutes (`LOOP_RATE_LIMIT_PAUSE_MIN`). A run on that provider that works (Run now) lifts the pause.
- **Quiet.** With the project's quiet-runs switch on (the default), an agent is skipped when its last run finished, nothing waits for it, and nothing it reads has changed since. What counts as waiting: a ticket to take for devs, a pull request to review for reviewers. What counts as changed: each run stores a mark of what the agent reads. Agents that take tickets mark only the base branch's commit, so they wake for a ticket, not for other agents' news; one new ticket wakes one of them. Agents that plan also mark the last ticket change by someone else and other agents' published outputs. A failed or stopped last run is never quiet, and a trigger from a followed agent always runs.

## Roles v2 and team templates (Phase 2, step 4)

- **New roles:** tech lead, researcher, brainstorm and ticket proposer. All four are read-only planners: they read everything, write only their output file, and work through tickets.
- **The tech lead sorts the board.** Its brief lists each open ticket with a reference (`#<issue>` when it is a GitHub issue, otherwise its Loop ID) and the team's devs. It may answer with `Priority: <ref>, <ref>, …` (those to-do tickets go first, in that order), `Close: <ref> — <why>` (closes a to-do or blocked ticket as done with the reason) and `Assign: <ref> -> <agent>` (keeps a to-do ticket for one dev while that dev is enabled). Tickets someone is working on are left alone, and only roles named tech-lead, lead or team-lead may use these lines. Merging stays with the project's merge rule.
- **Templates** (`GET /api/templates`): Product team (tech lead, 3 devs, reviewer, ticket proposer), Research team (2 researchers, brainstorm, reviewer) and Quant research (2 quant researchers, quant dev, reviewer; research only). New team's "Start from" fills in the roles and, if empty, the name and mission; everything stays editable.
