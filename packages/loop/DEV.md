# Loop: development guide

The working spec for building Loop. It sums up the design and the decisions made so far, and gives the rules the recurring build loop follows. [DESIGN.md](DESIGN.md) has the full design; [PROGRESS.md](PROGRESS.md) is the log of what was built and how it was verified.

## 1. What Loop is

A desktop app for running a **digital team** on a project. It is an OpenCode client, built on OpenCode's own Rune desktop app, so it runs on macOS, Windows and Linux.

- **Project:** a git repository plus the files that describe its purpose and design.
- **Agents:** any number per project, spawned one at a time or many at once (for example 1 CEO and 20 quant developers). Each has:
  - a permanent ID (`#5f61aa`) that appears on its card, its commits and its output;
  - a role, read from `<rolesDir>/<role>.md`;
  - a task, inputs and an output file;
  - a schedule interval, optional event triggers, and a permission profile;
  - its own git worktree and branch, or the shared repository;
  - a model from any provider OpenCode connects to, switchable at any time.
- **The team works in between:** agents run on their schedules, read each other's outputs, commit on their own branches, and the user watches the whole team, opens any agent's conversation and steers it.
- **Out of scope now:** user login. **Planned later:** a metrics dashboard (benchmarks per project, agent and model). Keep recording run data for it.
- **Goal:** publish as an open-source tool with a standalone desktop app.

## 2. Architecture today

```
 OpenCode desktop (Rune) ── Loop plugin (plugins/loop/) ──HTTP──┐
 Loop web UI (src/ui.html) ────────────────────────────HTTP──┤
 Loop CLI (src/cli.ts) ─────────────────────────────────────┤
                                                             ▼
                        Loop server (Node 24+, zero dependencies, src/)
                        store (node:sqlite) · scheduler · runner · API
                                         │ spawns per run
                                         ▼
     opencode run --session ses_loop_<id> --model … --agent loop-<name> --format json --auto
                                         │
                                         ▼
              OpenCode background service: models, sessions, tools
```

| File | What it does |
|---|---|
| `src/store.ts` | SQLite store: projects, agents, runs, settings; column migrations |
| `src/runner.ts` | One run: worktree, commit author, permission agent file, prompt, `opencode run`, events, output publishing, stop |
| `src/scheduler.ts` | Schedules, event triggers, concurrency limit, the scheduler switch |
| `src/loop.ts` | Shared operations: create projects and agents, sync from base, changes and merge |
| `src/thread.ts` | An agent's conversation, read from its OpenCode session; sending messages |
| `src/server.ts` | HTTP API and the web UI |
| `src/roles.ts` | Role file templates and default permissions by role |
| `plugins/loop/` | Team view for OpenCode desktop (Rune JavaScript plugin) |
| `desktop/` | `package-mac.sh` packages the Loop-branded Rune desktop as `Loop.app`; `assets/` holds the icon |

## 3. Decisions so far

| Decision | Why |
|---|---|
| Drive OpenCode through its CLI (`opencode run`) and API (`opencode api`), out of process | Works with the user's installed OpenCode and its signed-in providers today; no Bun needed |
| One OpenCode session per agent (`ses_loop_<id>`) | The agent keeps its memory across runs, and any OpenCode client can open its conversation |
| One worktree and branch per writing agent (`loop/<project>/<agent>`) | Removes the edit conflicts the team had with many chats in one folder |
| Agents share knowledge through git and a shared outputs folder | No chat between agents; written records any agent or person can read |
| Permission profiles enforced by OpenCode (read-only, builder, full) | Advisory roles (CEO, lawyer, …) can't edit code or run commands; verified with real runs |
| Agent IDs in commit authors and a `Loop-Agent:` trailer | Shows which agent did which work, even after merging |
| Scheduler starts paused, switch remembered | Many agents on paid models shouldn't start by accident |
| Steering: a message joins a running agent's run, or starts a run when idle | Uses OpenCode's `session.prompt`; verified mid-run |
| **Desktop: Rune**, not Electron or Tauri | Loop is a full OpenCode client. OpenCode moved to Rune (from Tauri, then Electron) and ships embeddable crates (`session-view`, `opencode-kit`, composer, terminal, review) that would take months to rebuild in a web view. The installed OpenCode.app 2.6.7 is Rune (verified from its binary). |
| Desktop path in three steps | 1) Rune plugin in OpenCode desktop (no Rust changes); 2) Loop-branded standalone build of the forked desktop with the Loop server bundled; 3) move orchestration into OpenCode core so the desktop is a pure OpenCode client |
| Electron shell discarded | Written, never installed, removed once Rune was chosen |

Open decisions for the user:
- The open-source license and project name (OpenCode is MIT; "Loop" may clash with existing products).
- Whether Loop lives in its own repository or stays in the OpenCode fork.

## 4. How to run and verify

- **Server and web UI:** `cd packages/loop && node src/cli.ts serve` → http://127.0.0.1:7420, scheduler off until switched on. `--no-scheduler` for development.
- **Safe test state:** set `LOOP_HOME` to a scratch folder, and `LOOP_OPENCODE` to a stub script that prints JSON events, so no real agents run. Real runs use a cheap model (`github-copilot/claude-haiku-5.5`).
- **OpenCode desktop from source** (`packages/desktop`): `OPENCODE_RUNE_BUNDLE_I18N=1 cargo build --profile dev-fast -p opencode-desktop --no-default-features --features knobs`; the binary is `target/dev-fast/opencode-desktop`.
- **With the Loop plugin:** `target/dev-fast/opencode-desktop --live --plugin-dir ../loop/plugins/loop --plugin-hot` (from `packages/desktop`). The dev-fast build takes about 5 minutes the first time.
- **Loop-branded build** (own target folder, so the OpenCode build stays): `CARGO_TARGET_DIR=target-loop OPENCODE_RUNE_TIPS=off OPENCODE_RUNE_START=home OPENCODE_RUNE_TAB_LAYOUT=vertical OPENCODE_RUNE_HOME=plugin OPENCODE_RUNE_BUNDLE_I18N=1 OPENCODE_RUNE_PRODUCT_NAME=Loop OPENCODE_RUNE_DATA_ID=rune-loop OPENCODE_RUNE_UPDATER=off OPENCODE_RUNE_WINDOW_TITLE=Loop OPENCODE_RUNE_BUNDLE_ID=io.github.chenlucan.loop OPENCODE_RUNE_URL_SCHEME=loop OPENCODE_RUNE_WORDMARK=loop OPENCODE_RUNE_SITE_URL=https://github.com/chenlucan/loop OPENCODE_RUNE_DOCS_URL=https://github.com/chenlucan/loop#readme OPENCODE_RUNE_ISSUES_URL=https://github.com/chenlucan/loop/issues/new OPENCODE_RUNE_BUNDLED_PLUGINS=$PWD/../loop/plugins OPENCODE_RUNE_LOOP_SERVER=$PWD/../loop/src/cli.ts OPENCODE_RUNE_LOOP_NODE=$(command -v node) cargo build --profile dev-fast -p opencode-desktop --no-default-features --features knobs` (about 3.5 minutes fresh). Headless runs don't create the data folder; open the window for a few seconds to check folders.
- **Headless check:** `opencode-desktop --live --plugin-dir ../loop/plugins/loop --realtime --frames 660 --at 10 --snap out.png --tree out.json --script steps.json`. `--realtime` lets network calls finish; `--at` picks the second to capture (without it the first frame is captured). Script steps are JSON, for example `[{"t": 3, "type": "key", "name": "b", "cmd": true}]` opens Home. Clicks take `"key": "<element key>"` plus `"wait_s"` (or `"x"`/`"y"`; `"at"` is ignored). The plugin keys each card with the agent's ID and its buttons `<id>:run`, `<id>:stop` and `<id>:open`. Text entry is unreliable headlessly: `"paste"` and `"type"` steps go to whichever field holds focus, and clicking another field didn't reliably move focus, so check dialogs by snapshot and by what reaches the server. For Run now and Stop without model calls, start a stub Loop server on 7420 (the plugin tries it first) with `LOOP_OPENCODE` pointing at a script that sleeps. `--plugin-index` lists loaded plugins and their contributions.
- Never start the scheduler with real agents unattended during development, and never run more than one real agent at a time for a check.

## 5. Loop iteration rules

Every 10 minutes the build loop runs one iteration:

1. Read this file and the end of `PROGRESS.md`.
2. Take the first unchecked item in section 6. If it is blocked on the user (a decision, a download, an account), skip it, say so once, and take the next one.
3. Implement it in the smallest way that works. Follow the repository's AGENTS.md files (for `packages/desktop`: CommonJS plugins, no tests, explicit state machines).
4. Verify it by running it: a stub run, a browser check, a headless `--snap`/`--tree`, or one cheap real run. Say what was not verified.
5. Tick the item, add a dated entry to `PROGRESS.md` with what changed and how it was verified, and update this file if a decision changed.
6. After changing the Loop plugin, compare it with the user's installed copy (`~/Library/Application Support/rune-opencode.stable/plugins/loop`) and offer to refresh it; never restart the user's OpenCode or close their Loop window without asking.
7. Commit nothing unless the user asks. If no unblocked item is left, stop the loop and say what needs the user.

## 6. Next

- [x] Rune plugin: build OpenCode desktop from source, load `plugins/loop/` with `--plugin-dir`, and check the Team view renders on Home (`--snap`, `--tree`). The sidebar section is registered but not yet seen: the default top-tabs layout has no sidebar.
- [x] Rune plugin: opening an agent shows its `ses_loop_<id>` session in OpenCode's conversation view (verified through the new ⌘⇧L command, "Loop: Open latest agent conversation"). Card clicks and Run now/Stop use the same calls but are not verified: scripted clicks don't land in headless runs, while keys do.
- [x] Rune plugin: when an agent's conversation is open, OpenCode's composer selects the agent's Loop permission agent (`loop-<name>`), so a message typed there runs with the agent's profile. Agents on the `full` profile keep OpenCode's default.
- [x] Rune plugin: verify clicks headlessly. Script clicks take an element `key` (or `x`/`y`), not `at`; card clicks, Run now and Stop are verified.
- [x] Rune plugin: the scheduler switch, and an "Add agents" dialog (role, count, interval, model, permissions, task) that spawns agents through the Loop server.
- [x] Rune plugin: agent settings (role file, task, inputs, output, interval, model, triggers, permissions) in a dialog.
- [x] Loop desktop, research: list every place the Rune desktop carries OpenCode branding or endpoints (name, bundle ID, icons, wordmark, data dirs, URL schemes, updater, telemetry, catalog URLs, bundled CLI, packaging scripts), whether a branding or channel switch exists, and the risks; write the plan for a Loop-branded build into DESIGN.md.
- [x] Loop desktop: `OPENCODE_RUNE_DATA_ID` build variable for the data folder, single-instance lock and logs (defaults keep OpenCode's values). Windows' `install.rs` `folder_of` and `win-install` `FAMILY` still say OpenCode; handle them with the Windows build.
- [x] Loop desktop: turn the updater and What's New off for Loop builds, and skip importing OpenCode's old data.
- [x] Loop desktop: a Loop-branded macOS dev build (data ID, updater off, bundle ID, URL scheme `loop`) with the Loop plugin built in (`OPENCODE_RUNE_BUNDLED_PLUGINS`), checked headlessly with `--snap`.
- [x] Loop desktop: replace the wordmark (`OPENCODE_RUNE_WORDMARK=loop`).
- [x] Loop desktop: About website link and Help menu links (`OPENCODE_RUNE_SITE_URL`, `OPENCODE_RUNE_DOCS_URL`, `OPENCODE_RUNE_ISSUES_URL`). OpenCode's credits, trademark and MIT license stay on the About page on purpose.
- [x] Loop desktop: interface strings name the app Loop (`OPENCODE_RUNE_PRODUCT_NAME=Loop`, swapped when locales are packed), keeping OpenCode's products, the OpenCode server and the About credits.
- [x] Loop desktop: open on Home (Team view) instead of a chat (`OPENCODE_RUNE_START=home`; user request).
- [x] Loop desktop: translations follow English per message (a message whose English keeps an OpenCode phrase keeps its translation as written).
- [x] Loop desktop: feedback links follow `OPENCODE_RUNE_ISSUES_URL`; tips off with `OPENCODE_RUNE_TIPS=off`.
- [x] Loop desktop: the app starts the Loop server itself (`OPENCODE_RUNE_LOOP_SERVER`, `OPENCODE_RUNE_LOOP_NODE`, `OPENCODE_RUNE_LOOP_PORT`), reuses one already running, and the server exits when the app does.
- [x] Loop desktop: a local `Loop.app` for this Mac (`desktop/package-mac.sh` -> `desktop/build/Loop.app`): Loop name, bundle ID, `loop://` scheme and icon, the plugin in `Resources/plugins`, the server in `Resources/loop`.
- [x] Loop desktop: `Loop.app` opened as a real window: macOS registers it as "Loop" (`dev.loop.desktop`, since renamed `io.github.chenlucan.loop`), its window belongs to "Loop", and it started its own server from the bundle (`Loop.app/Contents/MacOS/../Resources/loop/src/cli.ts`). The window title text can't be read without Screen Recording permission.
- [x] Loop desktop, distributable 1: self-contained release build (`desktop/package-mac-release.sh`, wrapping OpenCode's `build-app.sh` with Loop's variables; `release-quick` by default) that runs without this checkout.
- [x] Loop desktop, distributable 2: Node.js v26.5.0 (official macOS arm64 build, SHA-256 checked) bundled at `Contents/Resources/node`; the app starts the server with it.
- [x] Loop desktop, distributable 3: `desktop/sign-mac.sh` signs with the keychain's Developer ID (hardened runtime, timestamp, entitlements in `desktop/entitlements/`), makes `Loop.dmg` and signs it; notarization is the user's step (commands printed).
- [ ] Loop desktop: notarize `Loop.dmg` (user: store notarytool credentials once, then run the printed `notarytool submit` and `stapler staple`).
- [x] Loop desktop, distributable 4: `.github/workflows/loop-desktop.yml` (manual) builds macOS (signed and notarized when secrets exist), Linux and Windows portable archives, each with the plugin, server and a checksummed Node.js; Windows names follow `OPENCODE_RUNE_FAMILY`, `OPENCODE_RUNE_PUBLISHER` and `OPENCODE_RUNE_DATA_ID`. Written, not run.
- [ ] Loop desktop: run the `loop-desktop` workflow once on GitHub (needs the branch pushed, which the user decides) and fix what fails; then Windows installer and Linux packages.
- [x] Dashboard, web UI: runs, success rate, cost, tokens and average time per project, agent, model and day (`GET /api/metrics?project=&days=`; Dashboard button in the web UI).
- [x] Dashboard, desktop: Team/Dashboard switch on Home in the Rune plugin (tiles, by agent, by model, period choice), from `/api/metrics`.
- [x] Loop desktop: sidebar layout by default (`OPENCODE_RUNE_TAB_LAYOUT=vertical`): the team list stays in the resizable sidebar while an agent's session opens beside it (user request).
- [x] Loop desktop: one sidebar: Home keeps its single-column layout (project picker in the search field, Settings and Help at the foot) at every width in the sidebar layout (user request).
- [ ] Loop desktop: Rune debug assertion "paint keep: unchanged cur_topo diverged from tree.topo()" crashed the dev-fast Loop.app once; not reproduced in two 2-minute headless runs on the live Team view and dashboard. It is a Rune-internal consistency check (`rune-runtime-paint` `keep/topo.rs`, `debug_assert`), absent from release builds, which users run. If it recurs, capture `RUST_BACKTRACE=1` and report it to `anomalyco/rune`.
- [x] OpenCode core (user approved): design written in DESIGN.md section 3b (maps Loop onto Automation, Worktree, Agent; one experimental `team` group behind a `team` flag; six PRs).
- [x] Projects, teams and the board (user request, 2026-12-25): teams (launch with N agents per role and starting work, pause, resume, delete), work items with history, agents take or plan items and report them in their replies, progress for the whole Loop, a project and a team; CLI `team create`, `item add`, `board`; desktop Home with Progress, Board, Teams and Costs and the Launch team and Add work dialogs; web UI teams, board and forms. Design in DESIGN.md "Project, team and board".
- [x] Dashboard, Projects, Teams and Sessions (user feedback, 2026-12-25: "momentum" and "Add work" were unclear; wanted new, list and edit for projects and teams): project descriptions; New and Edit project with a folder picker; project and team pages; New and Edit team; Sessions list; sidebar sections; "work items" renamed tasks everywhere, agents' prompt included (replies may say Task or Item).
- [x] Tickets (user request, 2026-12-25): "tasks" renamed tickets in the desktop app, web UI, CLI (`ticket add`, `tickets`; `item add` and `board` still work), docs and the agents' instructions (`Ticket:` and `New ticket:`; `Task:` and `Item:` still read).
- [x] Project → team → agent flow (user feedback, 2026-12-25): (OpenCode project adoption since removed: Loop projects exist only when created in Loop); sidebar lists projects and `project / team`; agents only as cards on team pages; Home shows only Loop and stays on Home (`OPENCODE_RUNE_HOME=plugin`); dialog fields can be clicked and typed in (dialogs no longer memoized).
- [x] Project, team and agent model (user direction, 2026-12-25): a project is any folder (git preferred; plain folders share it, no git); no OpenCode project import; eight predefined roles (dev, reviewer, ci, quant-researcher, quant-dev, trader, pnl-reporter, devops) with role files and defaults, plus custom roles; role pickers in New team (rows of role, count, interval) and Add agents; dialog bodies scroll with buttons in view.
- [x] Deleting stops runs; purpose-file patterns; Choose button (user feedback, 2026-12-25): deleting a project, team or agent stops its runs in progress first (idle sessions cost nothing); purpose files accept files, folders and patterns such as `docs/*.md`; the New project folder field shrinks so Choose stays in the dialog.
- [ ] Agent communication within and between teams: open design question, options in DESIGN.md; the user is still thinking about it.
- [x] Tickets are GitHub issues (user direction, 2026-12-25): opt-in per project with a GitHub remote; labels loop, loop:doing, loop:blocked, team:<name>; minute pull, immediate push through `gh`. Tested against a stand-in `gh`; not yet against a real repository.
- [x] Management view (user feedback, 2026-12-25): team health cards on the Dashboard, "Needs you", one primary button plus ⋯ per page, compact agent cards, ticket list; unmatched purpose-file patterns save with a note.
- [x] GitHub issues on a real repository: LoopDev uses chenlucan/loop (user switched it on, 2026-12-25); connect runs in the background, sync every 15s.
- [ ] Web UI: bring it in line with the desktop's management view (team cards, ticket list, GitHub switch).
- [x] Repackage the release Loop.app with teams and the board (done on the user's requests).
- [ ] Board: reorder items (drag or up/down), edit an item's title and detail, and assign an item to a team from the board.
- [ ] Desktop: a per-team page (its agents, items and activity), reached from the team's row on Progress.
- [ ] OpenCode core PR 1 (needs the user: answer DESIGN.md 3b's open questions first, and say whether it targets upstream or the fork): `team` flag, Team and Member schemas and storage.

### Phase 2: close the loop (ROADMAP.md, 2026-12-25)

- [ ] Sync edge cases from the review: reconnecting after a disconnect should push Loop's state (and forget issue numbers if the repository changed); a run's report shouldn't overwrite a ticket a person changed during the run.

- [x] Agents' work ships as pull requests (opt-in per project, needs GitHub issues): one branch per ticket from the base branch on GitHub; when the agent reports done, Loop pushes the branch and opens a PR that closes the issue; the ticket is "In review" (label `loop:review`) until the PR merges (done) or is closed unmerged (blocked). Checked with stand-in gh and opencode and a local origin; not yet on a real repository.
- [x] Review and merge gate: a reviewer's run reviews one open PR (its code checked out in the reviewer's worktree, the diff in the brief) and ends with `Review: approve|changes`; Loop posts it on GitHub (as a comment when GitHub refuses a review of the account's own PR); changes send the ticket back to its dev on the same branch; merge rule per project: a person merges (Needs you lists approved PRs) or Loop merges once approved and CI passed. Checked with stand-ins; not yet on a real repository.
- [x] Budgets and quiet runs: daily budget per team (its agents stop starting, "Out of budget"); quiet runs skip agents with nothing waiting and nothing new (one new ticket wakes one dev); a credit error pauses the provider's agents until resumed, a rate limit for 15 minutes; both under Needs you. Checked with a stand-in opencode and a scheduler on 1-minute agents.
- [ ] Roles v2 and team templates: tech-lead, researcher, brainstorm, ticket-proposer roles; Product, Research and Quant research templates in New team.
- [ ] Outcomes and a daily digest: PRs merged per day, cost per merged PR, ticket-to-merge time, CI pass rate; a daily digest per project on the Dashboard.
- [ ] Fewer collisions: flag a new ticket that looks like an open one; tickets name the folder they touch, and two agents don't work the same folder at once.
