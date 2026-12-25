# Orca vs OpenCode comparison

Dec 24, 2026 · @L

## Summary

Orca and OpenCode are not competitors: they sit at different layers, and Orca already runs OpenCode as one of about 47 agents it supports. OpenCode is a **harness**, the agent itself: model connections, the agent loop, prompts and tools. Orca is a **workbench above harnesses**: it starts other people’s CLI agents in isolated worktrees, watches them, lets you review their diffs, and reaches them from Slack, Linear, GitHub or your phone. Orca has no model layer, agent loop or edit tools of its own.

**Use OpenCode when** you need to own what the agent does: which models it calls, what the system prompt says, which tools it has, what it may touch, and how it runs inside your product. That is the transparent harness library your team is building, so OpenCode stays the base to fork.

**Use Orca when** you want to run many agents, from any vendor, side by side and supervise them: parallel worktrees, remote machines, bots that open pull requests, review and handoff. You don’t change any agent’s behaviour; you manage the work around them.

**Use both when** you want a workbench over your own harness. Orca already speaks ACP, the Agent Client Protocol, and OpenCode already serves it (`opencode acp`). So your forked harness can appear in Orca, or any other ACP client, with little extra work.

For the fork, the most useful things to borrow from Orca are ideas at the boundary between a harness and its host. They are its status hooks, its ACP client, worktree-per-task isolation, and its coordinator-and-workers orchestration driven by a CLI plus skills.

## At a glance

Both are MIT-licensed, TypeScript-first, and among the fastest-moving open-source repos in this space. Orca ships an app; OpenCode ships an agent, plus an SDK that runs it in-process.

|  | Orca | OpenCode |
| --- | --- | --- |
| What it is | Desktop “agent IDE” and orchestrator for other people’s CLI agents | Coding agent harness: models, agent loop, prompts, tools |
| Owner | Stably AI ([stablyai/orca](https://github.com/stablyai/orca)) | Anomaly ([anomalyco/opencode](https://github.com/anomalyco/opencode)) |
| Version checked | 1.4.214 in `package.json`, last tag v1.4.321 (2026-12-23) | 2.6.7 (2026-12-22) |
| Started | 2026-03-16 | 2025-03-21 (v2 architecture since 2026-04) |
| Commits | 36,383 | 32,200 |
| Distinct authors | 1,255 | 1,112 |
| Runtime | Electron 45, Node 24, React 19 | Bun 1.4, Effect 4 |
| Agent loop | None: delegates to about 47 CLI agents | Its own, event-sourced on SQLite |
| Model layer | None (one direct call: optional OpenAI speech-to-text) | `@opencode/ai`, 38 providers |
| File and shell tools | None of its own | `read`, `edit`, `write`, `patch`, `shell` and more |
| How others use it | The app, the `orca` CLI, skills, plugins | The CLI and TUI, an HTTP API, ACP, `@opencode/sdk` in-process |
| Clients | Desktop, iOS and Android apps, Slack/Linear/GitHub bots | Terminal UI, Rust desktop and web app, ACP editors |
| Hosted services it relies on | Auth, mobile relay, push, connectors (orca.dev domains) | Model catalog (`models.opencode.ai`), optional paid gateways |

## Ecosystem position

Orca is a workbench and OpenCode is a harness, one layer apart in the coding-agent stack. Orca competes with other ways of supervising agents; OpenCode competes with Claude Code, Codex and the other harnesses Orca can run.

![Coding-agent stack](images/orca-ecosystem-stack.png)

*Diagram: Orca sits one layer above OpenCode and drives it like any other harness (coding-agent stack · 5 layers)*

Highlighted: the two projects compared. Each layer drives the one below it.\
Where people work · the person’s surface · Terminal and editors · Phone · Slack, Linear, GitHub\
Workbenches · run and supervise · many agents · Orca · Editors and other ACP clients\
Host protocols · how a host drives · an agent · Terminal + hooks · ACP · Vendor SDKs · HTTP API\
Harnesses · the agent loop, · prompts and tools · OpenCode · Claude Code · Codex · + 40-plus more\
Model providers · LLMs and gateways · Anthropic · OpenAI · Google · Bedrock · + 34 more

OpenCode and Orca meet at the host-protocol layer. Orca drives OpenCode the same way it drives the others: through a terminal with status hooks, through ACP, and through OpenCode’s HTTP API. OpenCode’s model layer reaches 38 providers; Orca never talks to a model provider for agent work.

## Purpose, problems and people

Orca solves the problems of running many agents at once; OpenCode solves the problems of being a good agent.

|  | Orca | OpenCode |
| --- | --- | --- |
| Purpose | Give one person or team a home base to run, watch and review many coding agents, from any vendor, on any machine | Be an open, provider-neutral coding agent you can run in a terminal, an editor, an app, or inside your own program |
| Problems it targets | Agents tripping over each other in one checkout; losing track of which agent needs you; reviewing AI diffs line by line; agents that stop when the laptop sleeps; reaching agents away from the desk; juggling usage limits across accounts | Lock-in to one model vendor; closed agent loops you can’t inspect or change; keeping a long session coherent (compaction, prompt caching, recovery); reaching the same agent from many clients |
| Who it’s for | Developers and small teams already paying for Claude Code, Codex or similar, who run several agents in parallel and want to supervise them; teams that want bots in Slack, Linear or GitHub to open pull requests | Developers who want an open agent with any model; tool builders who need a harness to embed, extend with plugins, or drive over HTTP, ACP or the SDK |
| What you bring | The agents and their accounts, git, `gh`, your machines | Model API keys or a gateway, your repo |
| What it leaves to others | How the agent thinks, prompts, edits files and runs commands | Multi-agent workspace management, review UI, bots, mobile |

The audiences overlap in one place: a developer who uses OpenCode as their agent can run it inside Orca. Orca’s own developers do exactly that; the Orca repo carries an `opencode.json` next to its `AGENTS.md`.

## Features compared

The feature lists barely overlap: Orca’s are everything around an agent run, OpenCode’s are the run itself. Where both have a feature (subagents, remote machines, plugins), they mean different things by it.

| Capability | Orca | OpenCode |
| --- | --- | --- |
| Agent loop, prompts, compaction | Delegated to the agent it launches | Built in: one `llm.stream` per step, cache-stable system prompt, compaction, recovery |
| Models and providers | Whatever the launched agent supports; Orca only lists models for its picker | 38 provider functions, models.dev catalog, any OpenAI-compatible gateway |
| File edits and shell | Done by the agent; Orca shows the diff and the terminal | Own `read`, `edit`, `write`, `patch`, `grep`, `glob`, durable `shell` tools |
| Supported agents | About 47 CLI agents, including OpenCode, Claude Code, Codex, Gemini, Cursor, Copilot | Itself, with its own agents (`build`, `general`, `explore`) |
| Chat view | Structured chat for most agents over ACP, the Claude Agent SDK or `codex app-server`; move a conversation between chat and terminal | TUI, Rust desktop and web app over its own HTTP API and event stream |
| Parallel work | One git worktree per task, with copy-on-write clones, sparse checkout and shared directories | Subagents inside one session; workspaces through a `WorkspaceProvider` |
| Multi-agent orchestration | Coordinator agent starts workers in their own worktrees through `orca orchestration` (32 subcommands: tasks, dispatch, mailbox, gates, approvals) | `subagent` tool and background jobs within one harness |
| Review | Diff viewer, notes on changed lines sent back to the agent, commit and PR drafting, failing checks sent back | None beyond session history and snapshots |
| Remote and always-on | Remote Orca Server (`orca serve` / orcad), SSH hosts, one cloud VM per worktree | Background server per machine, paired machines, remote workspaces |
| Phone and chat channels | iOS and Android apps over an encrypted relay; Slack, Linear, GitHub, Telegram, iMessage bots | None built in |
| Bots and schedules | Bots with `SOUL.md` and `MEMORY.md`, cron and event triggers, a “Needs you” inbox | None built in |
| Accounts and usage | Usage limits per provider, account switching, Codex hot-swap when a limit hits | Token and cost per session |
| Browser and devices | Built-in browser with design mode, computer use, iOS and Android emulators | Browser plugin (`plugin-browser`) |
| Extension | Plugins (themes, editors, panels, VM recipes, MCP servers); `agentHarnesses` slot reserved but not yet defined | Plugins for tools, providers, hooks and transforms; MCP; skills |
| Embedding as a library | Not offered: every package is private | `@opencode/sdk` runs the harness in-process (Bun, Node, workerd) |

## Design principles

Orca’s principles are about being a neutral host for other tools; OpenCode’s are about owning a correct, durable agent core. Both teams ship with agents and say so in their contributor rules.

| Theme | Orca | OpenCode |
| --- | --- | --- |
| Neutrality | “Provider-neutral across CLI agents, integrations, and git providers” (`.github/CONTRIBUTING.md`); bring your own agent, machine and tools | Provider-neutral across models: its own provider layer, models.dev catalog, no vendor SDK in the core |
| Where the work happens | Everywhere the user is: “First Class Citizens” are cross-platform, remote hosts, mobile and folder workspaces (`AGENTS.md`) | One server per machine owns all state; every client is thin |
| Correctness model | Wrap real binaries and observe them: hooks, terminal status codes, transcript import | Event-sourced sessions; durable events kept minimal; one model call per step, history reloaded each step |
| Layering | Main process, renderer, daemon and native helpers; no published library | Enforced layers: schema → core and protocol → server; client never imports core |
| Extension | Plugins for themes, editors, languages and panels; agents drive Orca through a CLI and skills | Everything is a plugin, including built-in tools and providers; hooks and transforms |
| UI stance | “Monochrome and quiet”: Orca hosts other tools, so its own UI recedes (`docs/STYLEGUIDE.md`) | Theme tokens chosen by semantic role; the TUI is one client among several |
| Testing | “Tests are the exception”: prove changes by running them; commit tests only for parsers, security, persistence, concurrency, cross-platform paths | Unit tests opt-in in core and server; verify by running code; `@anomaly/tear` for concurrency models |
| Performance | 523 perf-contract tests that count operations, never wall-clock time | `--noworse` benchmark presets and per-package `perf/` benches; no perf job in CI |
| Operating rule for agents | “Never steal focus”: tests and agent-launched apps run hidden, checked by screenshot | “Plugins load asynchronously”: servers never wait for plugins; clients wait for what they need |

The most transferable Orca principle for your fork is the last one in its `AGENTS.md`: don’t assume every workspace is a git worktree. An embeddable harness meets plain folders, remote hosts and sandboxes, not only git checkouts.

## Infrastructure graph

Both run a long-lived local process that owns state and serves thin clients. Orca’s process manages agent processes; OpenCode’s process is the agent.

![Process graphs of Orca and OpenCode](images/orca-opencode-process-graphs.png)

*Diagram: Orca supervises agent processes; OpenCode is one of those processes (process graphs · Orca and OpenCode)*

Orca\
OpenCode\
IPC, WebSocket, relay\
HTTP and event stream\
in process\
Clients · Desktop UI, mobile app, orca CLI\
Orca runtime · in the app, or headless as orcad on a server\
Terminal daemon · Rust PTY host\
Chat bridges · ACP and vendor SDKs\
Agent CLIs, about 47 · Claude Code, Codex, OpenCode and more\
Clients · TUI, desktop, web, ACP editors, SDK hosts\
Server · HTTP API, 214 operations\
Core · session engine, tools, prompts, plugins\
Model providers · via @opencode/ai\
Files and shell · Environment layer\
Dashed boxes sit outside the project. Accent link: Orca launches OpenCode as one of its agent CLIs.

**Orca.** The Electron app hosts the Orca runtime; the same runtime runs headless as `orcad` on a Remote Orca Server, an SSH host or a cloud VM. Clients reach it over Electron IPC, a local socket, WebSocket, or an end-to-end encrypted cloud relay (for the phone). A detached terminal daemon keeps agent terminals alive across app restarts, with raw PTYs held by a Rust host. State is in Node’s built-in SQLite plus JSON files. The hosted side (`cloud/`: relay, push, connector wake-up) runs on Hono, Postgres and Cloudflare Workers.

**OpenCode.** One background server per machine holds every session in SQLite. Clients use its HTTP API and event stream, or run the same server in-process through `@opencode/sdk`. The core calls models through `@opencode/ai` and touches files and processes through its Environment layer and a Rust process daemon.

## Dependencies

Orca depends on desktop and terminal libraries plus the agent CLIs you install; OpenCode depends on Effect and its own model layer. Neither pulls in a general AI framework such as LangChain or the Vercel AI SDK at its core.

| Role | Orca | OpenCode |
| --- | --- | --- |
| Language and runtime | TypeScript on Electron 45 and Node 24; Bun 1.5 for ahead-of-time builds of orcad | TypeScript on Bun 1.4.4; Node and workerd supported for the SDK |
| Core framework | None: React 19 and zustand in the UI, plain Node in main | Effect 4.1, which runs through every package |
| UI | Radix and shadcn, Tailwind 4, Monaco, Tiptap, shiki, xterm.js 6 beta | Solid on OpenTUI (TUI); Rune, its own Rust GPU UI (desktop and web) |
| Terminal and processes | node-pty, with a Rust PTY host (`orca-terminal-host`) and a detached terminal daemon | `@opencode/pty` on a Rust process daemon |
| Storage | Node’s built-in `node:sqlite` plus JSON snapshots | SQLite through Drizzle |
| Git | The user’s `git` binary (2.25 or later) and `gh` | The user’s `git` binary |
| Agent protocols | Claude Agent SDK 0.3.346 (as a transport to the user’s `claude`), its own ACP client generated from ACP schema 1.21, MCP SDK 1.32 | Serves ACP (`opencode acp`) and its own HTTP API; MCP client |
| Model SDKs | None (OpenAI speech-to-text only, with a user key) | Its own `@opencode/ai`; AI SDK only as a bridge in core |
| Networking | ws, undici, ssh2, tweetnacl for end-to-end encryption | Effect `HttpApi`, server-sent events |
| Native code | Rust, Swift, C, C++, Python and PowerShell helpers across 25 folders in `native/` | Four Rust workspaces (desktop, cli-rs, ai-rs, process daemon) |
| Patched packages | 32, including all xterm packages, node-pty, monaco, ssh2 | 14 |
| Hosted backend code | `cloud/`: relay and push on Hono and Postgres, Cloudflare Workers; deployment in a private repo | Sites and hosted services live in the repo too; the harness needs none of them except the model catalog |

Orca also sets a three-day minimum release age on new package versions (`minimumReleaseAge: 4320` in `pnpm-workspace.yaml`), a supply-chain guard worth copying.

## Upstream and downstream applications

OpenCode is upstream of Orca: Orca consumes OpenCode as one of its agents. Upstream of OpenCode are the model providers; downstream of Orca are people’s phones, chat tools and issue trackers.

|  | Orca | OpenCode |
| --- | --- | --- |
| Upstream: what it builds on | About 47 agent CLIs the user installs (OpenCode, Claude Code, Codex, Gemini, Cursor and more); `git` and `gh`; GitHub, Linear, Jira, GitLab, Slack, Telegram and Google APIs; Orca-hosted services for login, relay, push, sharing and connectors | Model providers and gateways (Anthropic, OpenAI, Google, Bedrock, OpenRouter and others, 38 in all); models.dev catalog; MCP servers; `git` and ripgrep |
| Downstream: what builds on it | Orca mobile apps (iOS, Android); bots answering in Slack, Linear and GitHub; community plugins; agents that call the `orca` CLI through skills | Its own clients (TUI, Rust desktop and web app, VS Code extension); ACP editors; SDK hosts; workbenches such as Orca |
| Integration surface offered | `orca` CLI (about 458 command paths), skills, plugin host API, runtime RPC over a socket or WebSocket | HTTP API (214 operations) with an OpenAPI spec, event stream, ACP, `@opencode/sdk`, plugins |

**How Orca uses OpenCode today.** Orca talks to OpenCode through four channels at once, which shows what a host needs from a harness:

1. **Terminal.** It runs the `opencode` TUI in a PTY and pastes the prompt once the screen shows it is ready.
2. **Status plugin.** It writes a generated OpenCode plugin into an overlay config directory. The plugin forwards `session.status`, `session.idle`, `permission.asked` and similar events to Orca’s local hook server.
3. **ACP.** Its chat view runs `opencode acp` with `OPENCODE_CLIENT=acp`, and forks sessions through ACP `session/fork` to move a conversation between chat and terminal.
4. **HTTP API.** For one-shot text tasks such as commit messages, it starts a private `opencode serve` and calls `/api/session` (v2) or `/session` (v1) directly. It does not use OpenCode’s SDK.

Orca also reads OpenCode’s SQLite store to attribute token cost to worktrees, and works around OpenCode 2’s single fixed-port background service by starting a private server when accounts would collide.

## What to borrow for the transparent harness

Orca is the best available record of what a host needs from a harness: everything it had to work around in OpenCode is a requirement for your library. Borrow its host-facing ideas; leave its app behind. Phases refer to the fork plan in [OpenCode architecture analysis and fork plan](https://claude.ai/artifact/7fxFfZrvUbDvz1YGtiqXfH).

| Idea | What Orca does | How to apply it in the fork | Phase |
| --- | --- | --- | --- |
| A documented host status contract | Writes a generated plugin into OpenCode’s config to learn when a session is busy, idle, waiting on permission or failed; reads OpenCode’s SQLite to bind sessions to panes | Publish a stable, typed status stream from the harness itself (state, needs-input, permission, error, session id, model, cost), so hosts never inject plugins or read the database | 1–3 |
| ACP as the default host protocol | Its own ACP client drives about 25 agents, OpenCode included, with small per-agent “dialects” for quirks | Keep `opencode acp` first-class and conformance-tested; it makes your harness usable in Orca, Zed and JetBrains with no host-specific work | 1 |
| Many instances, no shared globals | Starts private OpenCode servers and separate XDG data directories per account, because OpenCode 2 assumes one fixed-port service | Confirms Phase 2: injected paths, no fixed port, one harness per tenant or account in one process | 2 |
| Hooks that can block or rewrite a tool call | Uses Claude Code’s PreToolUse hook to stop or change a call, with an 8-second limit | Give hosts a synchronous policy hook before every tool call, with a timeout and a safe default | 2–3 |
| Plugin trust tiers with consent | Four execution tiers (data, declarative, sandboxed UI, trusted worker in its own process); capabilities need user consent | OpenCode plugins run in-process with full access. Add tiers so a host can load third-party tools without trusting them fully | 3 |
| Worktree per task | Copy-on-write clones, sparse checkout, shared directories (`node_modules`), `.worktreeinclude` for files like `.env`, setup scripts in `orca.yaml` | Implement as a `WorkspaceProvider` so each harness session can get an isolated checkout | 4 |
| Orchestration through a CLI and skills | A coordinator agent calls `orca orchestration` to create tasks, dispatch workers, pass messages, and pause at gates for approval; a skill teaches the agent the commands | Model coordinator and workers as typed API in the library, then expose the same calls as tools or a CLI for agents | 4 |
| Session handoff | Captures provider session ids and forks through ACP to move one conversation between chat and terminal | Make fork, resume and export first-class API calls, so a host can move a session between surfaces or machines | 3 |
| Usage and limits per account | Tracks usage windows per provider and swaps a Codex account when it hits a limit, after the current turn | Expose usage and rate-limit state as events; let the host pick the next credential | 3 |
| Memory as plain files | Bots keep their identity and memory in `SOUL.md` and `MEMORY.md` that people can read and edit | Fits “transparent”: keep any long-term agent memory in readable files the host can inspect | 4 |
| Perf contracts that count work | 523 tests assert operation counts, not wall-clock time, so they are stable in CI | Add operation-count contracts to the eval baseline; OpenCode has benches but no perf job in CI | 1 |
| Supply-chain delay | Refuses package versions younger than three days (`minimumReleaseAge`) | Same setting for the fork from day one | 0 |

**Not worth borrowing:** the Electron app, the 47 agent adapters, the mobile relay and hosted connectors. They solve the workbench problem, not the harness problem, and they depend on Orca’s own hosted services.

**Watch one thing upstream in Orca:** its plugin manifest reserves an `agentHarnesses` contribution point, “Reserved for coding-agent harness definitions” (`docs/reference/plugin-manifest.md`). When Orca defines it, your harness could plug into Orca as a native engine rather than through a terminal or ACP.

## Sources and caveats

Everything here comes from reading source code and git history; neither project was built or run.

- **Orca:** [stablyai/orca](https://github.com/stablyai/orca), cloned at commit `02f048c9185` (2026-12-23). Main files read: `README.md`, `AGENTS.md`, `.github/CONTRIBUTING.md`, `package.json`, `pnpm-workspace.yaml`, `src/shared/agent-launch/catalog/`, `src/main/acp/launch/acp-launch-registry.ts`, `src/main/agent-hooks/README.md`, `src/main/opencode/`, `docs/reference/plugin-manifest.md`, `cloud/README.md`.
- **OpenCode:** the local `dev` checkout at v2.6.7, as covered in [OpenCode architecture analysis and fork plan](https://claude.ai/artifact/7fxFfZrvUbDvz1YGtiqXfH).
- **Method:** three parallel read-only research passes over the Orca repo, then spot checks against the source: commit and tag counts, monthly totals, the plugin `agentHarnesses` slot, the absence of an OpenCode SDK dependency, the OpenCode ACP launch and its `/api/session` calls.
- **Not verified:** Orca’s hosted services (login, relay deployment, the Slack, Linear and GitHub connector) are closed source or live in a private repo, so how bots receive events is known only from the wire contracts in `cloud/`. Orca’s file and line counts include tests and generated code.
