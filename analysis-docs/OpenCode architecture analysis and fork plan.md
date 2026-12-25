# OpenCode architecture analysis and fork plan

Dec 23, 2026 · @L

## Summary

OpenCode v2.6.7 already runs its whole coding-agent harness as an in-process library, `@opencode/sdk`. A fork aimed at a transparent, embeddable harness starts from that package: the work is to slim it and open it up, not to extract it.

### What the repo is

- A Bun and TypeScript monorepo on Effect 4, plus four Rust workspaces: about 1.1M lines of TypeScript and 1.6M lines of Rust, tests and generated code included.
- A client-server product. One server per machine owns sessions, tools and model calls. The terminal UI, the Rust desktop app and the web app are clients over HTTP and server-sent events.
- Strictly layered: `schema`, then `core` and `protocol`, then `server`, then `client` and `sdk`.

### Five findings that shape the fork

1. **The harness is an event-sourced state machine.** Each step is one model call that starts from history reloaded out of SQLite. It survives restarts, and it is tied to SQLite and Drizzle throughout.
2. **Everything is a plugin.** Built-in tools, providers, agents, prompts and config all register through the public plugin API, so features can be removed by id.
3. **The model layer stands alone.** `@opencode/ai` covers 38 providers with in-house protocol code and depends only on `effect` and `@opencode/schema`.
4. **One seam covers the local machine.** Every file and process operation goes through an `Environment` interface with local, in-memory, remote and host-supplied drivers. There is no OS sandbox, and the default policy allows every action.
5. **Most of the repo is not the harness.** The SDK needs 12 packages, about 590k lines with tests. The Rust desktop app alone is 1.09M lines, and upstream changes at about 1,700 commits a month outside it.

### Recommended starting point

Fork at a v2.6.x tag and keep the 12-package SDK closure plus `cli` and `tui` as the reference frontend. Drop `desktop`, `cli-rs`, `ai-rs`, the hosted services and the websites.

Then put a small host API over the SDK and remove six embedding blockers in order: global paths, the all-or-nothing service graph, the HTTP-shaped in-process API, plugin-only extension, allow-all safety defaults, and upstream branding and endpoints. The gap analysis and the plan at the end of this doc give the detail.

## System at a glance

![System architecture](images/architecture.png)

*Diagram: Every client, including an embedded host, reaches Core through one router (architecture · 4 kinds of client, the server, Core, 4 backends)*

HTTP and SSE\
in process\
handlers call services\
stream\
files, exec\
events\
tools\
Terminal UI · Solid on OpenTUI\
Desktop and web · Rust, its own client\
CLI run, ACP, mini · headless and editors\
Your host app · @opencode/sdk\
Server · One router: 33 API groups, auth and the event feed. The SDK calls the same router in memory.\
Core · packages/core, one service graph per project directory\
Session engine · Inbox, one run per · session, one model · call per step, · events to SQLite\
Tools and policy · Registry, snapshot · per request; rules: · allow, ask, deny\
Prompt and config · Base prompt, ordered · instruction sources, · agents, skills\
Plugins and hooks · Built-ins register · like third parties: · tools, agents, · providers\
Model layer · packages/ai: · 38 providers, · 18 protocols\
Environment · Files and processes: · local, memory, remote · or a host sandbox\
Storage · SQLite via Drizzle: · sessions, messages, · inbox, permissions\
MCP servers · stdio and HTTP: · tools, prompts and · skills from outside

An embedded host skips the listener, the password and the background service. It still goes through the same HTTP-shaped router as every other client, which is the main thing a library fork would change.

## Repo directory map

The repo splits into three groups: 12 packages the harness needs, a reference frontend with its tooling, and product surfaces a harness fork can delete. Line counts include tests and generated code.

### The harness: what `@opencode/sdk` pulls in

| Path | What it holds | Lines |
| --- | --- | --- |
| `packages/schema` | Effect Schema contracts for wire and storage; browser-safe | 11k |
| `packages/util` | Shared helpers, global paths, the service-graph builder (`LayerNode`) | 7k |
| `packages/ai` | Provider layer: protocols, providers, streaming, cost | 116k |
| `packages/codemode` | Interpreter for Code Mode scripts | 12k |
| `packages/plugin` | Public plugin API, Effect and Promise flavours | 5k |
| `packages/plugin-browser` | Browser-automation tools, as a plugin | 10k |
| `packages/protocol` | HTTP API definition: 33 groups, 214 operations | 7k |
| `packages/client` | Generated clients, reactive store, service discovery | 31k |
| `packages/core` | Session engine, tools, providers, config, plugins, storage: 129k source, 215k tests | 352k |
| `packages/simulation` | Simulated provider and scripted UI driver for end-to-end runs | 4k |
| `packages/server` | HTTP handlers, auth, event feed, listener | 27k |
| `packages/sdk` | In-process host that composes all of the above | 5k |

Inside `packages/core/src`, the largest areas are `session` (22k lines), `plugin` (21k), `tool` (10k), `database` (7k), `codemode` (6k), `machine` (6k), `mcp` (6k), `config` (4k) and `shell` (4k).

### Reference frontend and tooling: worth keeping

| Path | What it holds | Lines |
| --- | --- | --- |
| `packages/cli` | The `opencode` binary: commands, background service, ACP bridge | 31k |
| `packages/tui` | Terminal UI on OpenTUI and Solid | 134k |
| `packages/theme`, `merman`, `latex` | Theme schema, Mermaid and LaTeX renderers for the terminal | 28k |
| `packages/process-daemon` | Rust daemon that keeps terminals alive across server restarts (`@opencode/pty`) | 18k Rust |
| `packages/httpapi-codegen` | Generator for the TypeScript and Rust clients | 5k |
| `packages/http-recorder` | HTTP cassette record and replay for tests | 3k |
| `packages/plugins/*` | Example plugins: S3, Cloudflare and Vercel artifacts, Figma | 13k |
| `specs/v2` | Nine design notes: session, event stream, tools, provider policy |  |
| `script`, `.github`, `nix`, `patches` | Build, lint rules, release, CI, Nix, 14 dependency patches |  |
| `.opencode` | The repo’s own agent config: skills, commands, themes |  |

### Product surfaces a harness fork can drop

| Path | What it holds | Lines |
| --- | --- | --- |
| `packages/desktop` | Rust desktop app on the Rune GPU UI engine; also the web UI, compiled to wasm | 1,091k Rust |
| `packages/cli-rs` | Rust native client and terminal UI; not shipped yet | 344k Rust |
| `packages/ai-rs` | Rust port of `packages/ai`, published to crates.io; no consumer in this repo | 139k Rust |
| `packages/ui` | Solid component library, used by the websites only | 74k |
| `services/*` | opencode.ai site and docs, update feed, file host, stats; all on Cloudflare | 113k |
| `packages/data/*` | Usage-statistics website | 35k |
| `sdks/vscode` | VS Code extension that opens a terminal running `opencode` | one 102-line file |
| `packages/nav-menus`, `locale`, `identity`, `salesforce` | Website menus, locale list, brand assets, CRM metadata |  |

## How the code is structured

Two ideas organise the TypeScript code: contracts flow down from `schema`, and every runtime capability is an Effect service in a graph compiled per project directory.

### Schema-first contracts

- Every wire and storage shape is an Effect Schema in `packages/schema`.
- `packages/protocol` builds the HTTP API from those schemas. Middleware identities are parameters, so Protocol never imports Core.
- `packages/client` is generated from Protocol by `packages/httpapi-codegen`. The same script emits the Rust client for `cli-rs`.
- After an API change, `bun run generate` in `packages/client` regenerates both. CI fails on drift.

### The layer rule

- Runtime dependencies go Schema, then Core and Protocol, then Server. Client may use Schema and Protocol, never Core or Server. `sdk` composes Client, Core and Server.
- Tests enforce it, not lint. `packages/client/test/import-boundaries.test.ts` bundles each client entry point and asserts that no Core or Server file is included.

### Two service scopes

| Scope | Lifetime | Examples |
| --- | --- | --- |
| Global | One per process | `Bus`, `Database`, `SessionStore`, `SessionInbox`, `SessionExecution`, `Job` |
| Location | One graph per `{directory, workspaceID?}` | `SessionRunner`, `Tool`, `Permission`, `Agent`, `Plugin`, `Snapshot`, and about 60 more |

- Services are declared as nodes (`makeGlobalNode`, `makeLocationNode` in `packages/util/src/effect/app-node.ts`).
- `Instance.layer(ref, { replacements, discovery })` in `packages/core/src/instance.ts` compiles one Location graph. `replacements` is the dependency-injection seam: any service can be swapped.
- A session is global; its runner is Location-scoped. `Instance.Service.provide(session)` bridges the two when a run starts.

### Built-ins are plugins

`packages/core/src/plugin/internal.ts` registers every tool, provider, agent, command, skill and prompt optimiser through the same `transform` and `hook` calls a third-party plugin uses. Core is a kernel of registries plus a hook bus.

### Runtime selection without sniffing

Package import conditions (`#sqlite`, `#pty`, `#fff`, `#photon-wasm` in `packages/core/package.json`) choose the Bun, Node or workerd implementation at bundle time. Direct `Bun.*` calls sit almost entirely in `.bun.ts` files.

### House rules a contributor meets first

- No star imports and no import aliases, checked by ast-grep rules in `script/ast-grep`.
- No `try`/`catch`, no `any`, `const` over `let`, early returns over `else`.
- New endpoints start under `/api/experimental`, and a test checks that path and identifier agree.
- New user-visible behaviour goes behind a flag in `packages/schema/src/config/flag.ts`.
- Unit tests in `core` and `server` are opt-in; changes are verified by running the code.

## Backend and frontends

One server process per machine owns all agent state, and every UI is a thin client over HTTP and server-sent events.

### Backend

- **Framework.** Effect `HttpApi` on `node:http`; no Express or Hono. The API has 33 groups and 214 operations, with OpenAPI served at `/openapi.json`.
- **Events.** One server-sent-event stream, `GET /api/event`. The first frame is `server.connected`, a keepalive follows every 15 seconds, and the stream is volatile: no replay, and a subscriber that falls 4,096 events behind is dropped.
- **Prompts are asynchronous.** `session.prompt` returns once the message is queued. Results arrive as events.
- **WebSockets** carry only terminals, client-side MCP, machine links and the browser tunnel.
- **Auth.** HTTP Basic with a generated password, bound to `127.0.0.1` by default. Other devices pair with a single-use code valid for five minutes. Routes embedded through the SDK have no auth: the embedder owns access control.

### Background service

1. `opencode serve --service` tries to bind a fixed port (`0xC0DE`); the port is the election.
2. The winner writes `service.json` in the XDG state directory with its URL, pid and password.
3. Clients read that file, probe `/api/info`, and reuse, wait for, replace or spawn a server.
4. On a version mismatch the newer binary stops the old one, and persistent terminals are handed over to the new process.

`opencode --standalone` skips all of this and runs a private child server whose stdin pipe is its lease.

### Frontends

| Frontend | Stack | How it reaches the backend | Status |
| --- | --- | --- | --- |
| Terminal UI, `packages/tui` | Solid on OpenTUI | `@opencode/client` and its Solid store | Primary |
| Mini, `packages/tui/src/mini` | Scrollback-style terminal UI | Same client | Shipped |
| Headless, `opencode run` | CLI | Same client; uses the service or a private server | Shipped |
| ACP, `opencode acp` | Agent Client Protocol over stdio | Standalone server plus a 3.9k-line bridge | Shipped |
| Desktop, `packages/desktop` | Rust on the Rune GPU engine | Its own Rust client; spawns or adopts `opencode serve --service` | Official desktop app |
| Web | The same Rust app compiled to wasm and WebGPU | Fetch and SSE; bundle embedded in the CLI binary | The only web UI |
| Native terminal UI, `packages/cli-rs` | Rust | Generated Rust client | Not shipped |
| VS Code, `sdks/vscode` | TypeScript | None: it opens a terminal running `opencode` | Thin |

There is no DOM web app any more. The SolidJS and Electron app was deleted on 13 December 2026, and a CLI built with `--skip-web-ui` has no web UI at all.

### What a new frontend has to implement

1. Resolve an endpoint: an explicit URL, or `service.json`, or spawn the service.
2. Open `GET /api/event` and expect `server.connected` within 2 seconds; reconnect after 1 second, abort after 45 seconds idle.
3. On every `server.connected`, refetch the active sessions and the Location, then load messages and catalogs lazily.
4. Fold about 75 event types into a local store.
5. Send changes over HTTP (`session.prompt`, permission replies) and let the result arrive as events.

The repo holds three independent implementations of this loop: `packages/client/src/solid` (a 2,865-line store), `packages/desktop/crates/opencode-kit` and `packages/cli-rs/crates/store`.

## Model connectivity

`@opencode/ai` is an in-house provider layer with no Vercel AI SDK code. It depends only on `effect` and `@opencode/schema`, knows nothing about sessions, and runs on its own.

### Layers inside `packages/ai`, bottom up

1. **Schema.** Canonical `LLMRequest`, `Message`, `StreamEvent`, `Usage` and `AIError`.
2. **Protocol.** Wire format only: a request body builder and a stream state machine. It knows no URL and no auth.
3. **Route.** Endpoint, auth, framing (SSE, lines, AWS event-stream), transports, and `RequestExecutor`, the single HTTP choke point. A lint rule bans `fetch` anywhere else in the package.
4. **Api and Provider.** `Provider.make({ id, baseURL, auth, apis })` yields `provider.model(id)`, a plain record.
5. **Client.** `AI.Service` with `stream`, `generate` and `compact`, plus image, video, speech, transcription and embedding.

The package exports a Promise and `AsyncIterable` API at its root and the same shape on Effect at `@opencode/ai/effect`. A type test enforces parity.

### Coverage

- **38 provider functions** and 133 loadable entry points, 72 of them language models.
- **18 language protocol modules**, including OpenAI Chat, Open Responses, OpenAI Responses, Anthropic Messages, Gemini, Bedrock Converse, Cohere and Mistral.
- **Compatible endpoints.** `openaiCompatible({ baseURL })` and `anthropicCompatible` cover everything else; a typical compatible provider is about ten lines.
- **Core adds 37 provider plugins**, including LiteLLM, Kong, Portkey, Bifrost, Databricks, Snowflake Cortex, SAP AI Core, GitLab, GitHub Copilot, Ollama, LM Studio and vLLM.
- **AI SDK bridge.** For a provider with no native entry point, Core installs the npm AI SDK provider at runtime and wraps its `doStream`. This is the only place the Vercel AI SDK remains.

### How a model reference resolves

1. A reference is `providerID/modelID[#variant]`.
2. The catalog is rebuilt from four sources in order: models.dev data, config, provider plugins, policy.
3. models.dev data is fetched from `models.opencode.ai`, refreshed in the background every 5 minutes, and falls back to a bundled 11.8 MB snapshot.
4. `ModelResolver.prepare` picks credentials and merges provider, model and variant settings.
5. The native entry point is lazily imported, or the AI SDK bridge takes over.

### Auth

- API keys from the environment or config, read at send time and wrapped in a redacting `Secret`.
- OAuth for 11 providers: PKCE with a loopback listener, and device code for GitHub Copilot.
- AWS SigV4 for Bedrock and application-default credentials for Vertex.
- `GET <origin>/.well-known/opencode` lets an organisation publish its auth command and config.
- Credentials are stored in the SQLite `credential` table as JSON. No at-rest encryption was found.

### Normalisation

- **One event vocabulary**: `step-start`, `text-*`, `reasoning-*`, `tool-input-*`, `tool-call`, `tool-result`, `step-finish`, `finish`.
- **Tool calls.** Partial JSON is accumulated; invalid JSON becomes an error that is replayed to the model.
- **Prompt caching** is on by default: breakpoints on the last tool, the system parts and the message tail, within a budget of four.
- **Usage and cost.** Usage carries cache reads and writes and reasoning tokens; cost is provider-reported or estimated from models.dev pricing.
- **Errors.** One `AIError` with 17 tagged reasons, each with `isRetryable`.
- **Retries live in Core**, not here: 10 attempts with 2 to 10 second backoff (`packages/core/src/model-retry.ts`).

### Pointing the harness at an internal gateway

No code is needed. A config entry `providers.<id>` with `package: "@opencode/ai/providers/openai-compatible"`, a `settings.baseURL`, an optional `discovery` block (`openai`, `openrouter` or `litellm` format) and a deny-all, allow-one provider policy is enough.

### The Rust twin

`packages/ai-rs` is a Rust port published to crates.io, with no consumer in this repo. A repo rule requires every provider change to land in both in the same PR, which doubles the cost of each change.

## Model harness

The harness is an event-sourced state machine in `packages/core/src/session`. Each step is one model call that starts from history reloaded out of SQLite; there is no in-memory tool loop.

### Life of a prompt

1. **Admit.** `Session.prompt` (`session/session.ts`) prepares the input and publishes `session.inbox.enqueued`. In one transaction the projector inserts a `session_inbox` row and sets a doorbell flag.
2. **Wake.** `SessionRunCoordinator` starts at most one fiber per session. It publishes `session.execution.started` and takes a write-ahead claim on the session.
3. **Deliver.** The runner (`session/runner/llm.ts`) settles stale tool calls, then promotes inbox items. Steers promote at every step boundary; a queued item promotes only when the session is idle.
4. **Select context.** `SessionContext.select` fixes the agent, instructions, tool snapshot and model, and loads history from the latest compaction.
5. **Call the model.** After an auto-compaction check and the request hooks, `SessionStep.attempt` makes the single `llm.stream` call.
6. **Run tools.** Stream events become durable events. Each tool call forks its own fiber while the stream continues; the first failure stops its siblings.
7. **Continue or idle.** If any tool ran locally, the runner returns to step 3 and reloads history. Otherwise the `experimental.idle` hook runs and the claim is released.

### Durability

- **Transactional projections.** `Bus.publish` runs the projectors inside one `BEGIN IMMEDIATE` transaction and allocates a per-session sequence number.
- **Events.** About 55 `session.*` event types are defined in `packages/schema/src/session-event.ts`. Text and tool-input deltas are ephemeral and never stored.
- **The raw event log is off by default.** Projection tables are the durable truth: `session_v2`, `session_message`, `session_part`, `session_inbox`, `job`, `permission`, `instruction_state`.
- **Storage.** Drizzle ORM (a release candidate) over `bun:sqlite`, `node:sqlite` or Durable Object storage.
- **Recovery.** At boot, sessions that still hold a claim resume with a synthetic “server restarted” message, for at most 10 attempts. Recovery is at-least-once.

### Tools

- **Contract.** `Tool.Info { name, description, input, output?, execute(input, ctx), options }` in `packages/schema/src/tool.ts`. Input schemas may be Effect Schema, Standard Schema or raw JSON Schema.
- **Registry.** Location-scoped; built-ins, plugins and MCP all register the same way, and the latest registration for a name wins.
- **Per-request snapshot.** Tools the policy denies are dropped before the model sees them. GPT-5 and later models get `patch`; other models get `edit` and `write`.
- **Output.** Truncated to 2,000 lines or 50 KiB, keeping head and tail; the full text is kept on disk for 7 days.
- **Built-in set.** `read`, `edit`, `write`, `patch`, `glob`, `grep`, `shell`, `cd`, `todowrite`, `question`, `skill`, `subagent`, `cancel`, `webfetch`, `websearch`, image and video generation, and `execute` for Code Mode.

### Permissions

- A rule is `{ action, resource, effect: allow | ask | deny }` with wildcards; the last match wins.
- Evaluation order: agent and session rules, managed policy, saved approvals, then the `permission/evaluate` hook.
- An `ask` publishes `permission.asked` and blocks on an in-memory promise. A pending ask does not survive a crash.
- Each tool asserts its own permission; the registry does no authorisation.

### Subagents, compaction and limits

- **Subagents.** The `subagent` tool creates a child session and always runs it in the background. Default depth is 2. The result returns as a synthetic message in the parent’s inbox, which wakes the parent.
- **Compaction.** Triggers when the estimate reaches the context window minus the larger of 15% or 16k tokens. It runs before a step, on request, or once after a provider overflow. The full transcript stays in SQLite.
- **Step limit.** Set per agent. The last allowed step refuses tools; new user input resets the allowance.
- **Interruption.** Cooperative tools get 5 seconds; settlement events are published uninterruptibly.

## System prompt harness

The system prompt has two parts, a 16-line base prompt and an ordered list of instruction sources. It is built so the prefix stays byte-identical from step to step, which keeps provider prompt caches warm.

### How one request’s prompt is assembled

1. **Base prompt.** `packages/core/src/session/runner/prompt/system.txt`, with tool guidance filled in from the tool names. An agent that sets `system` replaces it.
2. **Model identity.** `IdentityPlugin` splices in a block naming the model.
3. **Per-model tuning.** `OptimizePlugin` matches the model id against text files in `packages/core/src/plugin/system-prompt/` and applies each as override, append or after-first-line. It is skipped when the agent sets `system`.
4. **Instruction baseline**, in a fixed order from most shared to least: Code Mode catalog, MCP guidance, skills list, instruction files, date, an `<env>` block (working directory, workspace root, git, platform), temp directory, per-session entries, and the agent’s own instructions last.
5. **Hooks.** `session.context` hooks may edit the system parts, messages, tools and options before the call.

### How the cache is protected

- Each instruction source is hashed. The `instruction_state` table stores the baseline as it was rendered at the last compaction, and that baseline is re-sent byte for byte.
- A source that changes mid-session is not rewritten in the prefix. The change is recorded as a durable event and sent as a `<system-update>` block in a later message.
- The baseline advances only at compaction. The agent source sits last so switching agents never rebuilds the prefix.
- A model-based test, `packages/core/test/instructions/cache/prompt-cache.tear.ts`, runs the real session runner against a fake provider and checks the cache invariants.

### Instruction files

- `AGENTS.md`, with `CLAUDE.md` as a per-directory fallback, one file per directory from the working directory up to the project root.
- Global: `<config>/AGENTS.md`, falling back to `~/.claude/CLAUDE.md`.
- Config `instructions: []` adds paths, globs and URLs.
- Nested files are injected when the agent first reads a file in that directory.
- Files over 512 KiB are skipped.

### Agents, commands and skills

- **Agents.** Built in: `build` (default), `general`, `explore`, and hidden `compaction`, `title` and `summary`. Plan mode is an agent with edits denied. An agent sets model, system prompt, extra instructions, step limit and permissions. It has no tool list: tool visibility follows from permissions.
- **Definition.** Config `agents.<id>`, or a markdown file under `agent/` whose frontmatter is the config and whose body is the system prompt.
- **Commands.** `/init` and `/review` are built in; markdown files under `command/` add more, with `$ARGUMENTS` and inline shell interpolation. MCP prompts appear as `/<server>:<prompt>`.
- **Skills.** `SKILL.md` folders in config directories, `.claude/skills` and `.agents/skills`, or served by MCP. They are listed to the model as `<available_skills>` and loaded by the `skill` tool.

### Ways to change the prompt without patching Core

- Set `agent.system` or `agent.instructions` in config, markdown or a plugin.
- Register a `session.context` hook; Core’s own per-model prompts use this mechanism.
- Remove the built-in prompt plugins by id in config: `plugins: ["-opencode.prompt.*"]`.
- Add per-session context through the instruction-entry API.
- Replace a service layer, for example `InstructionDiscovery`.

One gap matters for a library: the list of instruction sources is hard-coded in `SessionContext.select`, so a plugin cannot add a new cache-safe source.

## Local file editing

The file tools are plain plugins in `packages/core/src/tool/plugin`, written against the `Environment` file interface. Matching is forgiving, but there is no stale-read check, no atomic write and no language-server feedback.

### The tools

| Tool | Behaviour | Limits and details |
| --- | --- | --- |
| `read` | Reads a file, directory, image or PDF in pages | 2,000 lines or 50 KiB per page; media up to 20 MiB; a NUL byte is treated as binary |
| `edit` | Replaces an exact `oldString` with `newString` | Three match tiers: exact, typographic normalisation, trailing-whitespace-insensitive; the match must be unique unless `replaceAll` |
| `write` | Creates or overwrites a whole file | Keeps the byte-order mark; refuses non-UTF-8 files |
| `patch` | Applies a multi-file `*** Begin Patch` envelope | Offered with a Lark grammar as a freeform tool; applied in sequence, not transactionally |
| `glob`, `grep` | File and content search | Spawns ripgrep; 100 results and 30 seconds by default; no content index |

### What happens around a write

1. `FileAccess` resolves the path and decides whether it is inside the project. A path outside it needs the `external_directory` permission first.
2. The tool asserts the `edit` permission and attaches a diff as the preview.
3. An in-process mutex per file serialises concurrent edits from the same server.
4. The file is written with `mkdir -p` and `fs.writeFile`.
5. A formatter runs if one matches: prettier, biome, oxfmt, ruff, clang-format and others; local environments only.
6. The diff is stored in the tool’s metadata for the UI.

### Snapshots and revert

- `Snapshot.Service` keeps a shadow git directory per project under the data directory, separate from the user’s repository.
- A tree is captured at the start and end of every step with git plumbing and a private index file. Untracked files over 2 MiB are skipped.
- Revert restores each changed file from the earliest tree after the chosen message.
- Snapshots work only on a local git project; they are a no-op for remote environments.

### What is missing

- **No stale-read protection.** Nothing checks that a file was read first or that it is unchanged since. The code comment says “external writes can still race”.
- **No atomic write.** Edits do not use temp-file-and-rename.
- **No symlink resolution.** The project boundary check is lexical.
- **No LSP.** Only a config schema and an event type exist; diagnostics are not fed back to the model.
- **No file-change event from tools.** `filesystem.changed` comes only from the file watcher.

## Shell, terminal and environment

Commands run as the user with no OS sandbox. `SECURITY.md` says so directly: the permission system is a UX feature, not isolation, and the default agent allows every action except reading `.env` files.

### The environment interface

Every file and process operation goes through `Environment.Interface` in `packages/core/src/environment/index.ts`: `files`, `spawner`, `spawnToFile`, plus optional `shell`, `home` and `rg`.

| Kind | How it runs | Shipped implementation |
| --- | --- | --- |
| Local | `node:fs` and `node:child_process` through `cross-spawn` | Yes |
| Memory | In-memory file driver | Yes, for tests and embedders |
| Workspace sandbox | A host-supplied `WorkspaceProvider` (`create`, `connect`, `suspendForIdle`, `destroy`) | Interface only; the default registry is empty |
| Paired machine | An `opencode-worker` process over iroh, WebSocket or stdio (ssh, container exec) | Client side only; the worker source is not in this repo |

A driver only has to provide `exec` and file operations. File operations default to `sh` scripts over the spawner, so a remote target needs GNU coreutils. Formatters, snapshots, worktrees and the terminal daemon work on the local kind only.

### The `shell` tool

- **Shell choice.** Config, then `$SHELL`, then zsh, bash or sh; PowerShell, Git Bash or cmd on Windows. Fish and nu are rejected.
- **Invocation.** `-c` with a non-interactive environment and `OPENCODE_SESSION_ID`. A `shell` / `create.before` plugin hook can rewrite the invocation.
- **Timeouts.** 2 minutes by default, 10 at most. On timeout the command moves to the background instead of being killed, and the session is notified when it ends.
- **Output.** Combined stdout and stderr go to a file. The result keeps head and tail within 2,000 lines or 50 KiB and gives the path to the full output.
- **Durability.** The tool is declared durable, so a running command survives a server restart and is re-adopted by id.

### How a command becomes a permission question

- A hand-written scanner in `packages/core/src/shell/scan.ts` parses bash, zsh, POSIX sh and PowerShell. It is not tree-sitter.
- Each subcommand becomes its own resource, and “always allow” saves a prefix such as `git status *`.
- A command the scanner cannot fully read (eval, substitution, heredoc) is opaque: it is never saved, and it fails outright if any shell deny rule exists.

### Terminals

- **In-process PTY.** `bun-pty` on Bun, `@lydell/node-pty` on Node, selected by the `#pty` import condition.
- **`process-daemon`.** A Rust daemon published as `@opencode/pty`, built on `portable-pty` and libghostty-vt. It holds terminals and running commands so they outlive a planned server restart. The protocol is length-framed JSON over a Unix socket or Windows named pipe.
- **Two modes.** User terminals are real PTYs. Agent commands use pipe mode with no TTY, writing straight to a file.
- **Fallback.** If the daemon is unavailable, the shell tool spawns the command directly.

### Safety as it stands

- Default agent policy: `* → allow`; `read *.env` and `read *.env.*` → ask.
- The `explore` subagent is the opposite: deny-all with an allowlist for read, search and shell.
- Child processes inherit the full `process.env`.
- External binaries the harness expects: `git`, and `rg` (found on `PATH`, embedded in release builds, or downloaded with a pinned checksum).

## Extensibility

Plugins are the only extension mechanism, and they run in the host process with no isolation.

### What a plugin is

- **Shape.** A default export `{ id, effect(ctx) }` for Effect, or `{ id, setup(ctx) }` returning a cleanup function for Promise code. Both are defined in `packages/plugin`.
- **Two capabilities.** `transform(editor)` edits a registry and is replayed on reload. `hook(name, callback)` intercepts a moment in the run.
- **Registries a plugin can edit:** agent, command, integration, mcp, model, provider, reference, skill, tool, vcs, websearch, worktree.
- **Narrower than the built-ins.** Internal plugins can reach any Core service; external plugins see only the public context.

### Hooks

| Area | Hooks |
| --- | --- |
| Session | `fork`, `prompt`, `context`, `compaction`, `generate`, `title`, `retry`, `experimental.step`, `experimental.idle` |
| Model call | `model.request`, `http.request`, `http.response`, `experimental.model.resolve`, `experimental.ws.*` |
| Tool | `execute.before` (may reject), `execute.after` |
| Permission | `evaluate` |
| Shell | `create.before` |
| AI SDK bridge | `sdk`, `language` |

### Where plugins come from

1. Internal plugins that must load first.
2. Plugins the SDK host passes in `plugins`.
3. Per-session plugins chosen by the SDK `instances` option.
4. Config: the `plugins` array (npm, git or local path; `-id` removes one) and files found under `.opencode/plugins`.
5. Internal plugins that load last.

Loading is asynchronous. Server handlers never wait for it, so a one-shot client must poll until what it needs has loaded. A changed plugin is hot-reloaded; a failed setup falls back to the previous generation.

### Adding a tool

A plugin calls `ctx.tool.transform((editor) => editor.add({ name, description, input, output, execute, options }))`. Because the latest registration for a name wins, a plugin can also replace a built-in tool. The `tool/` directory loader from v1 is gone; `.opencode/tool/github-pr-search.ts` in this repo looks like a stale leftover.

### MCP

- **Transports.** stdio and streamable HTTP, plus an attached pre-opened transport. OAuth uses discovery, PKCE and refresh.
- **Mapping.** Tools are named `<server>_<tool>`. Prompts become slash commands, server instructions feed the system prompt, and resources and skills get their own tools.
- **Client library.** `@modelcontextprotocol/client` 2.4.0, patched.

### Code Mode

`packages/codemode` interprets JavaScript-like scripts whose only side effects are host tool calls. The model sees one `execute` tool plus a searchable catalog in its instructions. Code Mode is on unless `execute` is denied, and MCP tools move inside it by default. The interpreter is `psychoscript`, a library owned by the upstream maintainers.

### Config

- **Files.** `opencode.json` or `opencode.jsonc`, in `.opencode/`, up the project tree, and in the global config directory. `.claude` and `.agents` are read for compatibility.
- **No merged object.** Config is an ordered list of entries, and each consumer folds it. Precedence runs from managed policy at the bottom to MDM-managed settings at the top, with global, project and inline content between.
- **Flags.** Declared in `packages/schema/src/config/flag.ts`, on by default in dev builds and off in releases, set with `OPENCODE_FLAGS` or `experimental.<key>`.

## Dependency graph and infrastructure

![Internal package dependency graph](images/dependency-graph.png)

*Diagram: Core reaches Client and Protocol only through the plugin API (runtime imports between workspace packages · read from each package.json)*

An arrow points from a package to one it imports at runtime.\
HTTP only\
stream\
built-ins use the plugin API\
plugins get a typed client\
sdk · in-process host\
cli and tui · binary, service, terminal UI\
server · handlers, auth, event feed; loads simulation lazily for scripted runs\
core · session engine, tools, config, storage, provider plugins · also imports codemode, plugin-browser and the pty daemon package\
plugin · public plugin API\
client · generated from protocol\
ai · providers and protocols\
protocol · HTTP API definition\
schema · contracts for wire and storage; util sits beside it and is used by all

`util` is imported by nearly every package and is left out, as are edges that repeat a path already drawn.

### What the graph shows

- **The layer rule holds.** `client` imports only `schema` and `protocol`.
- **Core’s closure includes the client.** `core` imports `plugin`, and `plugin` imports `client`, `protocol` and `ai`. Embedding Core therefore installs the generated client too.
- **Server pulls in the simulator.** `server` imports `simulation`, loaded lazily for scripted end-to-end runs.
- **The terminal UI is nearly a pure client.** It imports two small helpers from `core` (`util/slug` and `flag/resolve`) and nothing else from it.
- **One version for everything.** All published packages are stamped 2.6.7 together at release.

### Build

- **Workspace.** Bun workspaces with a shared version catalog, and Turbo as the task runner. Packages export TypeScript source, so tests never wait on a build.
- **Main binary.** `packages/cli/script/build.ts` compiles with Bun for 12 targets. It embeds the web bundle, the terminal daemon, ripgrep, native watcher bindings and a models snapshot.
- **Second binary.** A Node 26 single-executable build for 5 targets, shipped on non-`latest` channels.
- **Rust.** Four separate Cargo workspaces with pinned toolchains.
- **Nix.** A flake provides a dev shell and packages; its hashes are maintained by a bot.

### CI and release

- **28 workflows.** `check` runs lint, `tsc` and changed-file lint. `check-test` runs affected tests, generated-client drift checks, a packed-SDK boot test and a service-lifecycle smoke test on compiled binaries.
- **Channels.** `dev` is cut by cron every 6 hours; `latest` is a manual dispatch with a version bump.
- **Targets.** npm with provenance (14 libraries, the CLI and 12 platform packages), Homebrew, AUR, a container image and file hosting.
- **Release notes** are written by OpenCode itself, driven through `@opencode/client` from `script/release.ts`.
- **Hosted services** (site, docs, update feed, file host, stats) all run on Cloudflare Workers, with secrets in AWS Secrets Manager.

### What breaks in a private fork

- Nearly every job runs on `blacksmith-*` runner labels.
- Release, deploy and bot jobs are guarded by `github.repository == 'anomalyco/opencode'` and skip silently elsewhere.
- Seven `triage-*` workflows enforce upstream’s public-contributor rules, including two-hour auto-close.
- Releaser names and `CODEOWNERS` are hardcoded.

## Open-source dependencies

The harness has one dependency it cannot realistically replace, Effect 4, and a short list of pre-release or maintainer-owned libraries that a fork should plan around.

### By component

| Component | Library | Used for | Cost to replace |
| --- | --- | --- | --- |
| Everything | `effect` 4.1.0, `@effect/platform-node`, `@effect/sql-sqlite-bun` and `-node` | Services and layers, schema, HTTP API, SQL, CLI framework, streams | Not practical: it is the programming model |
| Core storage | `drizzle-orm` 1.0.0-rc.5, `drizzle-kit` | SQLite tables, queries, migrations | Medium |
| Core | `@modelcontextprotocol/client`, `core`, `server` 2.4.0 | MCP | Medium |
| Core | `@npmcli/arborist`, `pacote` | Installing plugins from npm and git | Medium |
| Core | `@parcel/watcher`, `@ff-labs/fff-bun` and `-node`, `fuzzysort`, ripgrep binary | File watching, fuzzy file finder, search | Medium |
| Core | `bun-pty`, `@lydell/node-pty`, own `@opencode/pty` | Terminals | Medium |
| Core | `diff`, `gray-matter`, `jsonc-parser`, `htmlparser2`, `immer`, `zod`, `@silvia-odwyer/photon-node` | Diffs, frontmatter, config edits, HTML to markdown, projections, tool schemas, image resize | Easy |
| Code Mode | `psychoscript` 0.20.0, `acorn` | Script interpreter | Hard: owned by the upstream maintainers |
| AI layer | `aws4fetch`, `@aws-sdk/credential-providers`, `@smithy/eventstream-codec`, `google-auth-library` | Bedrock signing and framing, Vertex credentials | Easy; no provider SDKs |
| AI bridge | `@ai-sdk/provider` (types), `gitlab-ai-provider`, `@anthropic-ai/claude-agent-sdk` (peer) | Interop with AI SDK providers and two plugins | Easy to drop |
| Server | Effect `HttpApi`, `ws` | HTTP, SSE, WebSocket | Tied to Effect |
| CLI | `@agentclientprotocol/sdk`, `@clack/prompts`, `@opentunnel/client` | ACP bridge, prompts, remote tunnel | Easy |
| Terminal UI | `@opentui/core`, `solid`, `keymap` 0.9.18, `solid-js` 1.9.17, `web-tree-sitter` | Renderer, reactivity, syntax highlighting | Hard |
| Web and sites | `@kobalte/core`, Tailwind 4, Vite 7, `shiki`, `marked`, `@pierre/diffs` | Component library and websites | Not needed by the harness |
| Desktop | `rune` (git rev), `psychoscript`, libghostty-vt, CEF 158, patched `libmimalloc-sys` | Native app | Very hard; not needed by the harness |
| Rust AI | `reqwest`, `rustls`, `tokio`, `serde` | `opencode-ai` crate | Not needed by the harness |
| Test and perf | `@anomaly/tear`, `fast-check`, `@hona/strobe`, own `http-recorder` | Model-based tests, property tests, benchmarks, cassettes | Easy |

### Pre-release and pinned versions

- **TypeScript.** Local type checks use `bun check`. CI uses `tsc` from `typescript@7.1.0-beta`, and CI is the source of truth. The `typescript` import itself is aliased to 6.0.2.
- **Drizzle.** Pinned to release-candidate commits.
- **Bun 1.4.4** is required exactly; the build script carries workarounds for it.
- **Git-pinned upstream libraries.** `rune`, `psychoscript` and `tear` come from the upstream organisation’s repositories. Whether a private fork can fetch them was not checked.
- **Install policy.** `bunfig.toml` enforces exact versions and a 3-day minimum release age.

### Patched dependencies

Root `package.json` lists 14 patches. Eleven are live fixes: error passthrough in `@ai-sdk/openai-compatible`, stream-end handling in the MCP client, git subdirectories in `pacote`, a PTY handle leak in `bun-pty`, re-entrancy in `solid-js`, and smaller bundling and proxy fixes. Three (`@ai-sdk/google`, `@ai-sdk/mistral`, `@standard-community/standard-openapi`) target packages absent from `bun.lock` and look dead.

`patches/install-korean-ime-fix.sh` is not a patch. It is a `curl | bash` installer pointing at a third-party fork, and a private fork should delete it.

## Commit history

The repo holds 32,200 commits from 21 March 2025 to 22 December 2026 by 1,112 authors, and the product was rebuilt three times in that span. The v2 architecture a fork would start from is eight months old.

![Commits per month](images/commit-history.png)

*Chart: Outside the desktop app, commits hold near 1,700 a month (git log on branch dev · non-merge commits by author month · Mar 2025 to 22 Dec 2026)*

Non-merge commits per month, by author date. December 2026 runs to the 22nd.

The late-2026 spike is the Rust desktop app. It was developed in a separate repository (`anomalyco/opencode-rune`) from 26 October 2026 and imported with its history on 13 December; 7,008 commits in October to December touch only `packages/desktop`.

### Four eras

| Era | Dates | Commits | What was built | What was retired |
| --- | --- | --- | --- | --- |
| Go prototype and v0 | 21 Mar – 30 Oct 2025 | 3,488 | An all-Go program (`internal/`) until 30 May 2025, then a TypeScript agent and server in `packages/opencode` with a Go Bubble Tea terminal UI | The all-Go codebase |
| v1 monolith | 31 Oct 2025 – 24 Apr 2026 | 8,211 | v1.0.0 with a TypeScript terminal UI on OpenTUI; `packages/opencode` grows into a monolith; SolidJS web app; Tauri, then Electron desktop; first services moved onto Effect in March 2026 | The Go terminal UI |
| v2 split | 25 Apr – 10 Sep 2026 | 7,139 | Effect-based packages carved out of the monolith: `server` (15 Apr), `core` (25 Apr), `cli` (29 May), `schema`, `protocol`, `client` and codegen (24–25 Jun), `codemode` and `simulation` (3 Jul), `ai` (15 Jul); design notes in `specs/v2` from 9 Apr | `packages/opencode`, deleted 20 Jul 2026 |
| v2 and Rust | 11 Sep – 22 Dec 2026 | 13,239 | v2.0.0 on 11 Sep; the Rust desktop app, `process-daemon` (27 Oct), `cli-rs` (22 Nov), `ai-rs` (11 Dec) | Session-share backend (15 Oct), old site and docs (6–10 Nov), Electron and SolidJS app (13 Dec) |

### How the code is fixed and improved

- **Fix-heavy flow.** In the second half of 2026, 38% of commits are `fix`, 15% `feat` and 9.5% `perf`. Reverts are rare: 156 in the whole history.
- **Performance work is almost all desktop.** Of the `perf` commits since July 2026, 782 are scoped `desktop` and 26 are scoped `core`.
- **Conventions arrived late.** Conventional commit prefixes are consistent only from 2026; in the second half of 2025, 512 commits were titled `wip`.
- **Release cadence.** v1 shipped 456 tags in 12.5 months. v2 has shipped 65 tags in 102 days, one every 1.6 days. v1 kept shipping until v1.19.6 on 17 November 2026, two months after v2.0.0.
- **Concentrated authorship.** The three most active authors wrote about 40% of all commits. Bot accounts add about 4,670 more (14.5%).

### What this means for a fork

- **Upstream moves fast where a harness library lives.** In the last three months, 1,443 commits were scoped `core` and 509 `ai`. A fork needs a sync policy on day one.
- **There is an in-house precedent.** While the desktop repo lived apart, it tracked this repo with a numbered upstream-sync ledger (388 `upstream-sync` commits). The same method fits a private fork.
- **Old layers are deleted, not deprecated.** Each era ends with the previous implementation removed within weeks. Code that a fork depends on but upstream considers legacy will disappear.

## Performance and benchmarking

The repo measures rendering and micro-level costs on demand, and measures nothing about agent quality, end-to-end latency or token cost. No benchmark runs in CI. Nothing was run for this analysis; every figure below is quoted from the repo.

### What exists

| Area | Where | What it measures |
| --- | --- | --- |
| Core | `packages/core/perf/{location,snapshot,session}.bench.ts` | Location load CPU and retained heap; git snapshot time; a scripted 15-step session with snapshots on and off |
| Terminal UI | `packages/tui/perf/transcript-resize.tsx` | Manual resize-cost script |
| Desktop | `packages/desktop/perf` | Launch, content, interactions, streaming, binary size, update restart; a pre-release regression runner |
| Rust AI | `packages/ai-rs/crates/opencode-ai-bench` | Protocol decoding, request lowering, replay end to end |
| Rust CLI | `packages/cli-rs/script/perf.ts` | Allocation and instruction counts, base against head |
| Diagnostics | `packages/cli/src/cpu-profile.ts`, `heap.ts` | A 10-second CPU profile on `SIGPROF`; a heap snapshot on `SIGUSR1` |
| Type checking | `script/profile-typecheck.ts` | Type-check time per package |

The TypeScript benchmarks use `@hona/strobe`, which compares a base commit against head on request. No baseline is stored.

### Numbers checked into the repo

| Figure | Value | Source |
| --- | --- | --- |
| Desktop pre-release gates | No worse than 5%, 3% or 2%, by preset; local bare metal only | `packages/desktop/perf/README.md` |
| Desktop profile-guided build | 14–22% less CPU per frame | `packages/desktop/apps/desktop/pgo/README.md` |
| Desktop memory budget | 200 MB private memory when active | `packages/desktop/docs/memory-and-performance.md` |
| Rust CLI regression thresholds | 0.1% allocations, 3% instructions, 1% peak | `packages/cli-rs/script/perf.ts` |
| Background service start | Registers in about 250 ms | `packages/client/src/service-timing.ts` |
| CLI boot | About 1.3 s of CPU | `.opencode/skills/unit-tests/SKILL.md` |
| Terminal UI test suite in CI | 136–146 s on Linux, 147–171 s on Windows | `.opencode/skills/tui-tests/SKILL.md` |

### What is not measured

- **Agent quality.** There is no evaluation harness. SWE-bench and Terminal-Bench appear only as leaderboard data on the statistics website.
- **Latency.** No time to first token, step latency or end-to-end task time.
- **Token efficiency.** No tokens or cost per task. The one guard is the prompt-cache model test, which checks prefix stability, not cost.
- **Server load.** No load test, no concurrent-session benchmark, no CLI startup budget.
- **Regression gating.** No perf job in CI, and wall-clock assertions are banned in tests.

### Design facts that set the performance envelope

- Every durable event is one SQLite transaction, serialised per session by a mutex.
- History is reloaded from SQLite at every step.
- A subscriber that falls 4,096 events behind is disconnected; clients batch events every 10 ms.
- Tool output above 2,000 lines or 50 KiB is cut before it reaches the model.
- The system-prompt prefix is held byte-stable to keep provider caches warm.

### What a fork should measure first

1. Task success on an internal evaluation set, run headless through the SDK.
2. Time to first token and per-step latency through the SDK, against a direct provider call.
3. Tokens, cache-hit rate and cost per task.
4. Cold start of `OpenCode.create()` and memory per idle session.
5. Concurrent sessions per process before SQLite write contention shows.

## Getting started as a new contributor

A new engineer needs only Bun to run the agent from source. The Rust toolchains matter only for the desktop app and the web UI.

### Set up

1. Install Bun 1.4.4 or newer, the version named in the root `package.json`. A pre-push hook checks it.
2. Run `bun install` at the repo root.
3. Run `bun dev .` to start the CLI and terminal UI from source on this repo.
4. Run `bun dev serve --port 4096` to start only the server, for work on a client.
5. Skip the web bundle. A headless binary builds with `bun run script/build.ts --single --skip-web-ui` in `packages/cli`.

### Reading order for the first week

1. Root `AGENTS.md`: the layering rule, style guide, and the Session Core and Plugin Loading sections.
2. `specs/v2/session.md`, `event-stream-architecture.md` and `tools.md`: the design intent.
3. `packages/schema/src/session-event.ts` and `tool.ts`: the vocabulary everything else uses.
4. One prompt, end to end: `packages/core/src/session/session.ts`, then `inbox.ts`, `execution.ts`, `runner/llm.ts` and `runner/step.ts`.
5. `packages/core/src/plugin/internal.ts`: the list of everything built in. Then one tool, `packages/core/src/tool/plugin/read.ts`.
6. `packages/sdk/README.md` and `packages/sdk/src/internal/host.ts`: how the harness is embedded.
7. `packages/ai/README.md` and one small provider, `packages/ai/src/providers/deepseek.ts`.
8. The `AGENTS.md` of the package you will touch, and the `effect` and `unit-tests` skills in `.opencode/skills`.

### The development loop

- **Work from the package directory.** Tests cannot run from the repo root; a guard fails them.
- **Iterate.** `bun run test` and `bun typecheck` in the package. Verify behaviour by running the code or a throwaway `bun -e` script.
- **Before a PR.** `bun run check` at the root, plus `bun run lint:changed` if `packages/ui` changed.
- **After an API change.** `bun run generate` in `packages/client`. It also regenerates the Rust client and needs `rustfmt`.
- **Against live sessions.** `bun run dev:live` runs the development terminal UI against the installed background service.
- **Tests are selective.** Unit tests in `core` and `server` are opt-in. The suites that exist are large: 433 test files in `core`, 244 in `tui`, 192 in `ai`.
- **Test patterns.** Recorded HTTP cassettes for providers (354 recordings), model-based tests with `@anomaly/tear`, property tests with `fast-check`, and in-process renderer tests for the terminal UI. Mocks are avoided.

### The path to a first PR upstream

1. Branch from `origin/dev`. Branch names are at most three hyphenated words, with no slashes.
2. Pick a change the maintainers accept without design review: a bug fix, a formatter, an environment-specific fix or documentation. Features need an approved issue first.
3. Keep it to one logical change and under about 500 changed lines outside tests and generated files.
4. Title it `type(scope): summary` with one of `feat`, `fix`, `docs`, `chore`, `refactor`, `test` and a single scope.
5. Fill in `.github/pull_request_template.md` verbatim. `fix`, `chore` and `test` PRs must link an existing issue.
6. Decide whether the change needs a feature flag, and name the flag in the PR body.
7. CI runs lint, `tsc` and the affected tests. Triage bots close PRs that miss the template within two hours.

### Good first tasks inside a fork

- [ ] Add a custom tool with a plugin file under `.opencode/plugins`.
- [ ] Point the harness at an internal model gateway using config only.
- [ ] Write a 30-line SDK host that creates a session, sends a prompt and prints events.
- [ ] Run that host against `EnvironmentDriver.memory()` so it touches no real files.
- [ ] Add a benchmark for the cold start of `OpenCode.create()`.

## Gap analysis for a transparent harness

The SDK already embeds the whole agent in a host process. Six gaps separate it from a harness that any platform can embed, trim, observe and re-skin.

### A working definition of “transparent”

- **Embeddable.** Importing the library opens no port, starts no process and writes nothing outside paths the host gave it.
- **Composable.** The host picks which capabilities load.
- **Observable.** Every prompt, model request, tool call and permission decision is visible to the host as a typed event.
- **Replaceable.** Model access, environment, prompts and policy are host-supplied values, not product defaults.

### What already works

```ts
import { OpenCode } from "@opencode/sdk"

await using opencode = await OpenCode.create({ database: { path: "./sessions.db" } })
const session = await opencode.sessions.create({ location: { directory: "/workspace" } })
await opencode.sessions.prompt({ sessionID: session.id, text: "Review the changes" })
```

- **No server needed.** The SDK runs the server’s router in memory: no listener, no CLI, no service election, no web bundle.
- **Three runtimes.** Bun, Node and Cloudflare workerd. A packaging test boots the 12 packed packages under each.
- **Host inputs today.** Plugins, per-session plugin sets (`instances`), a database path, config as an object, a custom `fetch`, and an environment driver (`EnvironmentDriver.make({ exec, files })` or `.memory()`).
- **Events.** `opencode.events.subscribe` returns an `AsyncIterable`.
- **Models on their own.** `@opencode/ai` can be used without the rest.

### The six gaps

| Gap | What the code does today | Where | Direction |
| --- | --- | --- | --- |
| Global paths | Data, cache, config and state directories are derived from the home directory at import, and created on first use. Only `config.directory` and `database.path` can be overridden | `packages/util/src/global.ts` | Make `Global` an injected value; write nothing until the host supplies paths |
| All-or-nothing graph | The service list always includes terminals, automation, video, push, machines and the tunnel. Subsetting needs internal `LayerNode` replacements | `packages/server/src/routes.ts`, `packages/sdk/src/effect/opencode.ts` | Public profiles (minimal, standard, full) built on replacements |
| HTTP-shaped API | In-process calls are JSON-encoded and events are SSE-framed, then parsed again | `packages/sdk/src/internal/host.ts` | Expose session, event and permission services as typed calls; keep HTTP as one adapter |
| Plugin-only extension | Tools and hooks can only come from plugins, which load asynchronously. The instruction source list is hard-coded | `packages/core/src/plugin`, `packages/core/src/session/context.ts` | A synchronous host registration path for tools, hooks and instruction sources, ready before the first prompt |
| Product safety defaults | Allow-all policy, no sandbox, lexical path boundary, full environment inherited, no stale-read check, plaintext credentials | `packages/schema/src/agent.ts`, `packages/core/src/file-access.ts`, `packages/core/src/credential` | A deny-by-default embedded profile, real-path boundary, environment allowlist, host-supplied secret store |
| Product identity and endpoints | The base prompt names OpenCode; requests carry `x-opencode-*` headers; the model catalog, update feed, Console plugin and MCP OAuth metadata point at `opencode.ai` | `packages/core/src/session/runner/prompt/system.txt`, `packages/core/src/models-dev.ts`, `packages/core/src/mcp/oauth.ts` | Turn each into a host option with a neutral default |

Two smaller items ride along: `process.env` is read in 43 Core files, and the Promise SDK cannot register workspace providers that the Effect SDK can.

### Constraints to accept, not fix

- **Effect 4 is the programming model.** The Promise API hides it from hosts, but it stays a runtime dependency and a learning curve for the team.
- **SQLite and Drizzle are woven through the session engine.** Projectors run inside the event bus’s transactions. Use in-memory or file SQLite, and consider a storage port only when a host needs something else.
- **`git` and `rg` are expected on the machine** for snapshots and search.
- **Upstream owns three libraries the harness touches:** `psychoscript` for Code Mode, `tear` for model-based tests, and OpenTUI for the terminal UI.

### Observability today

- The live event stream covers text, reasoning, tool and permission events, but it is volatile.
- The durable event log exists and is off by default (`events.persist`).
- `model.request`, `http.request` and `http.response` hooks expose the exact provider traffic.
- OpenTelemetry export is enabled by `OTEL_EXPORTER_OTLP_ENDPOINT`; no telemetry is sent by default.

## Plan: where and how to start

Start from `@opencode/sdk` at a v2.6.x tag, prove an embed before changing Core, and change Core only through options and replacements that could go back upstream.

![Fork roadmap](images/fork-roadmap.png)

*Diagram: Each phase ends at a gate the next one depends on (fork roadmap · 5 phases, 5 gates)*

Diamonds are gates: what must be true before the next phase starts.\
0 · Fork and fence · Fork at a v2.6.x tag; delete desktop, cli-rs, ai-rs and the sites. · Own CI, package scope, endpoints and an upstream sync policy. · Checks and tests green on internal · CI; a headless CLI builds\
1 · Prove the embed · A reference host on the SDK as it is: gateway, custom tool, · event tap, and an evaluation set with baseline numbers. · Evaluation set runs headless · through the SDK; baseline saved\
2 · Embeddable and safe · Injected paths, deny-by-default profile, real-path boundary, · environment allowlist, secret store, neutral identity. · Import writes nothing outside host · paths; security review passed\
3 · Composable and typed · Service profiles, a typed in-process API without HTTP framing, · synchronous registration of tools, hooks and prompt sources. · Minimal profile boots without · terminals, MCP or automation\
4 · Platform integrations · Workspace providers for sandboxes, the first host integrations, · and the terminal client kept as the reference UI. · Two different hosts run on the · same library version\
Throughout: sync with upstream on a fixed cadence and send generic fixes back

Phase 1 comes before any Core change on purpose. The evaluation baseline it produces is what phases 2 and 3 are measured against.

### Phase 0: fork and fence

- [ ] Fork at the newest v2.6.x tag, not at the head of `dev`, and record the commit.
- [ ] Delete `packages/desktop`, `cli-rs`, `ai-rs`, `ui`, `data`, `services`, `sdks`, `salesforce`, `nav-menus`, `locale` and `identity`.
- [ ] Unhook the Rust client from `packages/client/script/generate.ts` and from `check:generated`.
- [ ] Move the terminal UI’s sound-file imports out of `packages/ui`.
- [ ] Build the CLI with `--skip-web-ui`.
- [ ] Replace the `blacksmith-*` runner labels, and delete the `triage-*`, `bot-*`, `deploy*` and `release*` workflows.
- [ ] Rename the organisation references (`anomalyco` appears in about 460 files), the package scope and `CODEOWNERS`.
- [ ] Point or disable the hosted endpoints with `OPENCODE_MODELS_URL` or `OPENCODE_DISABLE_MODELS_FETCH`, and `OPENCODE_DISABLE_AUTOUPDATE`.
- [ ] Delete `patches/install-korean-ime-fix.sh` and the three dead patches.
- [ ] Confirm the git-pinned upstream libraries (`psychoscript`, `tear`) resolve from the internal network; mirror them if not.
- [ ] Write the upstream sync policy: cadence, owner, and a ledger of merged and skipped upstream changes.

### Phase 1: prove the embed

- [ ] Build a reference host on the SDK as it is: create, prompt, subscribe, reply to permissions.
- [ ] Connect the internal model gateway with config only and a deny-all, allow-one provider policy.
- [ ] Add one internal tool as a plugin, and one `session.context` hook that replaces the base prompt.
- [ ] Run the host on `EnvironmentDriver.memory()` and on a real directory.
- [ ] Turn on `events.persist` and build an event tap that records every model request, tool call and permission decision.
- [ ] Assemble an internal evaluation set and record the five baseline measures listed under performance.

### Phase 2: embeddable and safe

- [ ] Make the `Global` paths an injected value, with no directory creation at import.
- [ ] Ship an embedded agent profile that denies by default.
- [ ] Resolve real paths in `FileAccess` before the project-boundary check.
- [ ] Add a stale-read check and temp-file-and-rename writes to `edit`, `write` and `patch`.
- [ ] Pass child processes an allowlisted environment.
- [ ] Add a host-supplied secret store for credentials.
- [ ] Make the base prompt, request headers, model catalog URL and MCP client metadata host options with neutral defaults.

### Phase 3: composable and typed

- [ ] Publish service profiles (minimal, standard, full) on top of `LayerNode` replacements.
- [ ] Expose session, event and permission services as typed in-process calls, and keep the HTTP router as an adapter.
- [ ] Add synchronous registration of tools, hooks and instruction sources at host creation.
- [ ] Bring the Promise SDK to parity with the Effect SDK for workspace providers.

### Phase 4: platform integrations

- [ ] Implement a `WorkspaceProvider` for the internal sandbox or container platform.
- [ ] Integrate two different hosts, for example a web app and a CI bot.
- [ ] Keep the terminal UI as the reference client and debugging tool.
- [ ] Offer the generic fixes from phase 2 upstream to shrink the fork’s diff.

### Rules that keep the fork mergeable

- Prefer config, plugins and layer replacements over edits inside `packages/core/src/session`.
- Make every Core change additive, behind an option whose default keeps upstream behaviour.
- Regenerate generated files; never edit them.
- Keep upstream’s package boundaries and file names so merges stay mechanical.

### Decisions the team needs to make first

1. Follow upstream continuously, or freeze at a tag and cherry-pick?
2. Keep Code Mode, which depends on the upstream-owned `psychoscript`?
3. Which runtimes: Bun only, or Node and workerd as well?
4. A local OS sandbox, or remote workspaces only?
5. Is the terminal UI enough as a reference client? The existing web UI needs the Rust desktop code.
6. Does any host need storage other than SQLite?
