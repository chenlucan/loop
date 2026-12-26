# Loop: where it stands, what's missing, and the next phase

Written 2026-12-25 from Loop's own data (the LoopDev project: Loop's agents working on Loop) and the code on `main`; updated 2026-12-26 with the second day's numbers and the final shape.

## The goal

A team defines projects, teams and roles once. Loop runs the agents on schedules, they pick up tickets (GitHub issues), do the work, and the project gets better every day without anyone chatting with a model. People manage by team health and approve what ships.

## What exists

| Area | State |
|---|---|
| Projects, teams, agents | Any folder is a project (git preferred). Teams per project, launched with N agents per role. Agents have a role file, schedule, model (any OpenCode provider), permissions, and their own worktree and branch. |
| Tickets | Agents take tickets, report `Ticket: done / in progress / blocked`, and propose new ones. Optionally the tickets are the repository's GitHub issues, synced both ways (changes sent at once, GitHub checked every 15s). |
| Management | Team health (on track, working, idle, needs attention, blocked, paused), Needs you, costs by model, ticket list, sessions. |
| Apps | Desktop app built on OpenCode's Rune desktop (Loop branding, its own Home, bundled server and Node.js; signed macOS build), web UI, CLI, HTTP API. |
| Distribution | Public at github.com/chenlucan/loop. macOS build signed, not notarized; the Linux and Windows workflow is written but has never run. |

## What the data says (one day, LoopDev)

| Measure | Value |
|---|---|
| Runs | 25: 7 succeeded, 15 failed, 3 stopped (28% success) |
| Why runs failed | 11 of 15: the OpenRouter account ran out of credits. 3 interrupted by restarts, 1 timed out at 30 minutes |
| Cost | $23.19, almost all on `claude-sonnet-4.6` through OpenRouter |
| Tokens | 36.1M in, 0.12M out: about 300 tokens read per token written |
| A successful run | about 3 minutes, 2.8M tokens in, $1.57 |
| Tickets | 23; agents filed 17. 10 done, on average 26 minutes after being filed |
| Duplicates | 3 tickets exist 2 to 4 times (a sync bug, since fixed, and agents proposing the same thing) |
| Code | 28 agent commits on 10 branches, about 1,440 lines. **None reached `main`.** Several branches edit the same file; an agent filed a ticket to merge them |
| Scope | A quant team was created in the Loop repository, and its research landed there (since closed) |

**The second day (2026-12-26)** made 90 runs: 22 finished and 68 failed, every failure because the OpenRouter account was out of credits. Loop kept starting runs into it all day without telling anyone. Over both days that is 123 runs, 25% finished, $41. Tickets: 30, of which 15 done. Still nothing merged, because pull requests are off for LoopDev. With budgets and the provider pause (step 3, now built), those 68 failures would have been one failure and a "Resume" under Needs you.

At today's cost, the Dev team's schedule (5 devs and a CI agent every 30 minutes, a reviewer every hour) would be 312 runs and about **$490 a day** if every run did work.

## Gaps, in order of how much they block the goal

1. **Work never ships.** An agent's work stops on its branch; "done" means "committed on my branch". Nothing opens a pull request, reviews it, checks CI or merges it. Without this the project does not improve, however many agents run.
2. **Cost is unbounded and mostly reading.** No budget per team or day; runs fire on schedule even when there is nothing to do; each run rereads a large context. One exhausted account turned into a string of failures nobody was told about.
3. **Failures aren't handled.** Provider errors (credits, rate limits) are retried on the next tick like any failure. Loop should pause the agents of that provider, say so under Needs you, and resume when fixed.
4. **Agents collide.** Per-agent branches that touch the same files, duplicate tickets, no owner for an area of code. Agent communication is still an open question.
5. **Roles don't match how teams work.** The catalog has dev, reviewer, ci, devops and four trading roles. Teams ask for dev, researcher, reviewer, brainstorm, tech lead and ticket proposer, and for ready-made team templates.
6. **No outcome measures.** The dashboard counts runs and cost, not results: pull requests merged, cost per merged change, time from ticket to merge, CI pass rate, reverts. There is no daily summary for the people.
7. **Getting started is hard.** Unnotarized macOS build, untested Linux and Windows, `gh` and provider setup by hand, web UI behind the desktop.

## Next phase: close the loop

Each step is usable on its own and is measured by the outcome measures in step 5. Steps 1 to 4 are built (checked with stand-ins; pull requests not yet on a real repository). The remaining work is filed as LoopDev tickets, GitHub issues #65 to #77.

1. **Agents open pull requests.** One branch per ticket (not per agent), rebased on the base branch; the agent opens a PR that says "Closes #N"; the ticket shows its PR. A ticket is done when its PR merges, not when the agent says so.
2. **Review and merge gate.** The reviewer reviews open PRs (approve or request changes, as GitHub reviews); CI must pass; a tech lead (agent or person) merges. Per project: merge needs a person's approval (default), or agents may merge when CI passes and a reviewer approved.
3. **Budgets and quiet runs.** A daily budget per team (agents pause and the team shows "Out of budget"); skip a run when the agent has no ticket and nothing changed since its last run; pause a provider's agents on credit or rate-limit errors and show it under Needs you; a cheaper model per role (reviewers and proposers rarely need the largest one).
4. **Roles v2 and team templates.** Add tech-lead (sorts and assigns tickets, merges), researcher (writes findings, files tickets), brainstorm (proposes ideas as tickets), ticket-proposer. Templates: "Product team" (tech lead, 3 devs, reviewer, ticket proposer), "Research team" (researcher x2, brainstorm, reviewer), "Quant research" (quant researcher x2, quant dev, reviewer; research only: no keys, no orders).
5. **Outcomes and a daily digest.** PRs merged per day, cost per merged PR, ticket-to-merge time, CI pass rate, reverts; a daily digest per project (what merged, what is blocked, what it cost) on the Dashboard and as a GitHub issue or discussion.
6. **Fewer collisions.** Loop flags a new ticket that looks like an open one; the tech lead dedupes and assigns; a ticket can name the area (folder) it touches, and two agents don't take tickets on the same area at once.

After that: notarized macOS, tested Linux and Windows builds, guided setup (`gh`, providers), web UI parity, then agent communication and the OpenCode core work (DESIGN.md 3b).

## The final shape

Where this ends up, so each step can be judged by whether it moves toward it.

**One sentence.** Loop is a scheduler for teams of AI agents whose shared state is the repository's GitHub issues and pull requests. People manage it by team health and a single "Needs you" queue, not by chatting.

**The parts, and which exist today.**

| Layer | Final shape | Today |
|---|---|---|
| Work | Tickets are GitHub issues, changes are pull requests, approval is a GitHub review, done is merged. Loop keeps nothing people need that GitHub doesn't show. | Built; pull requests not yet tried on a real repository |
| Teams | A team is a template plus a mission: Product (tech lead, devs, reviewer, ticket proposer), Research (researchers, brainstorm, reviewer), Quant research (research only), Maintainer (triage, reviewer, digest). Roles are Markdown files in the repository, versioned with the code. | Built: Product, Research and Quant research templates and the tech lead, researcher, brainstorm and ticket-proposer roles; Maintainer not yet (#71) |
| Control | The scheduler starts agents only when it pays: a ticket waits, something changed, the budget allows, the provider works. One agent per area of code at a time. The review gate and merge rule decide what ships. | Built except areas of code |
| People | Dashboard of team health; Needs you is the only queue (merge this, resume that provider, raise this budget, unblock this ticket); a daily digest per project; outcome numbers: merged PRs a day, dollars per merged PR, ticket-to-merge time. | Health and Needs you built; digest and outcomes not |
| Runtime | An always-on Loop server (a spare machine, a devbox, a container), with the desktop and web apps as clients of it. A laptop that sleeps can't run a team around the clock. | The server runs inside the desktop app or on its own (`loop serve`); the desktop can't point at a remote server yet |
| Agents | OpenCode does the work, on any model; each role gets the cheapest model that does it well. Agents coordinate through artifacts (tickets, PR reviews, published notes), with a tech lead agent who sorts, dedupes and assigns. No agent-to-agent chat. | OpenCode and any model built; a model per role and the tech lead don't exist |

**What it deliberately isn't.** It isn't a chat app with many tabs, and it isn't a company that runs itself. Agents propose and do the work, and a person approves what merges, unless a project chooses to let Loop merge reviewed, passing PRs.

**How we'll know it works.** A team runs for a week on a real repository and the numbers say: merged PRs a day go up, dollars per merged PR go down, and Needs you stays short. If dollars per merged PR doesn't beat what a person would pay for the same changes, add fewer agents, not more.

**What's left, in order:**
1. Turn on pull requests for LoopDev, the real-repository test of steps 1 and 2.
2. ~~Roles v2 and team templates.~~ Built.
3. Outcomes and the daily digest.
4. Always-on server with a remote desktop connection.
5. Areas of code and the tech lead, for fewer collisions.
6. Notarized and cross-platform builds.

## How useful is this to the open source community?

Loop's position: **scheduled agent teams whose work queue is the GitHub issue tracker, managed by team health instead of chat, local-first and open source, on any model through OpenCode** (API keys or existing subscriptions such as Copilot). Most agent tools are either a chat you drive or a single agent you hand a task to. Loop is closer to a cron for a team: it keeps working when nobody is watching.

Who it helps, once the next phase lands:

- **Maintainers of open source projects**: a reviewer that reviews every PR, a ticket proposer that turns bug reports into clear issues, devs that take the "good first issue" queue, a reporter that writes the weekly digest. All visible on GitHub, all through normal PRs, so nothing changes for contributors.
- **Small teams and solo founders** running several repositories: one app to run a few teams per product and see how each is doing.
- **Research groups**: researchers and brainstorm agents that file findings and ideas as issues for people to pick from.

What decides whether it is useful, honestly:

- **Until work merges through review and CI, it is a demo.** Step 1 and 2 of the next phase are the difference between "agents made 28 commits" and "the project got 10 merged improvements today".
- **Cost has to be predictable.** $1.57 a run is fine for a few useful runs a day and wasteful for hundreds of idle ones; budgets and quiet runs make a swarm affordable.
- **People stay in charge of what ships.** Merge approval by default; agents propose, people decide.

For your own case, an AI startup and a crypto fund: give each its own project (its own repository), a product team and a research team for the startup, and research-only quant teams for the fund. Keep the fund's agents away from exchange keys and orders; their output is research notes, backtests and tickets that a person acts on. Expect the first measurable result to be a handful of merged, reviewed pull requests per day per team, not a self-running company; grow the number of agents only when the merged-per-dollar figure says it pays.
