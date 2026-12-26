import { spawn, execFile, execFileSync, type ChildProcess } from "node:child_process"
import { appendFileSync, copyFileSync, createWriteStream, existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { createInterface } from "node:readline"
import { home, Store, type Agent, type Item, type ItemStatus, type Project } from "./store.ts"
import { Roles } from "./roles.ts"
import { Delivery } from "./delivery.ts"
import { Review } from "./review.ts"
import { Budget } from "./budget.ts"

const opencode = process.env.LOOP_OPENCODE ?? "opencode"
const timeoutMs = Number(process.env.LOOP_RUN_TIMEOUT_MIN ?? 30) * 60_000

// Agent ids with a run in flight in this process; the scheduler and "run now" share it.
export const running = new Set<string>()

// Called after a run whose output file changed; the scheduler uses it for event triggers.
export const outputChanged = new Set<(agent: Agent) => void>()

// The `opencode run` process of each running agent, and whether the user asked it to stop.
const inFlight = new Map<string, { child: ChildProcess; stopped: boolean }>()

export const Runner = {
  // The port of the Loop server this process serves, for the claim command in prompts; 0 when the
  // runner runs without a server (`loop agent run`), where agents can't claim.
  serverPort: 0,

  sessionID: (agent: Agent) => `ses_loop_${agent.id}`,

  // The OpenCode agent that carries this agent's permission rules, or none for "full" (OpenCode's defaults).
  opencodeAgent: (agent: Agent) => (agent.permissions === "full" ? undefined : `loop-${agent.name}`),

  // Rewrites the agent's permission file now if its folder exists (it is created on the first run otherwise),
  // so a profile change applies to messages typed in OpenCode before the next Loop run.
  refreshAgentConfig(agent: Agent) {
    const project = Store.project(agent.projectId)
    if (!project) return
    const cwd = Runner.workspace(project, agent)
    if (existsSync(cwd)) writeAgentConfig(agent, cwd)
  },

  // The agent's short, permanent ID, shown next to its name and written into its commits: "#5f61aa".
  // A project's purpose files as paths in the folder: a file, a folder, or a pattern such as `docs/*.md`, which is
  // expanded to the files it matches (at most 50). Unmatched entries are kept, so the agent sees what's missing.
  expandFiles(folder: string, entries: string[]) {
    return entries.flatMap((entry) => {
      if (!/[*?[{]/.test(entry)) return [entry]
      const found = globSync(entry, { cwd: folder }).sort()
      return found.length ? found.slice(0, 50) : [entry]
    })
  },

  // Whether a purpose-file entry names something in the folder: an existing file or folder, or a pattern that matches.
  findsFiles: (folder: string, entry: string) => existsSync(path.resolve(folder, entry)) || (/[*?[{]/.test(entry) && globSync(entry, { cwd: folder }).length > 0),

  shortID: (agent: Agent) => `#${agent.id.slice(0, 6)}`,

  label: (agent: Agent) => `${agent.name} ${Runner.shortID(agent)}`,

  // The "Working on: …" line agents start each reply with, so the fleet view shows current work.
  // Only its first sentence: agents often keep explaining on the same line.
  workingOn: (reply: string) =>
    (reply.match(/^[*_\s]*Working on[*_]*:?[*_]*\s*(.+)$/im)?.[1] ?? "").replace(/[*_]+$/, "").split(/(?<=[^.\s])\.\s|[,;]\s(?=planned|because|since)/)[0].trim(),

  // Every agent's latest output is copied here after its run, so agents in separate worktrees can read each other.
  sharedOutputs: (project: Project) => path.join(home, "projects", project.name, "out"),

  workspace: (project: Project, agent: Agent) =>
    agent.workspace === "repo" ? agent.repo : path.join(home, "worktrees", project.name, agent.name),

  branch: (project: Project, agent: Agent) => `loop/${project.name}/${agent.name}`,

  // Merges `base` into the worktree at `cwd`. A conflict aborts the merge and throws, leaving the worktree unchanged.
  mergeBase(cwd: string, base: string) {
    const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim()
    if (git("status", "--porcelain")) throw new Error(`uncommitted changes in ${cwd}`)
    const before = git("rev-parse", "HEAD")
    try {
      git("merge", "--no-edit", base)
    } catch {
      const conflicts = git("diff", "--name-only", "--diff-filter=U")
      git("merge", "--abort")
      throw new Error(`merging ${base} conflicts in: ${conflicts.split("\n").join(", ") || "unknown files"}`)
    }
    const after = git("rev-parse", "HEAD")
    return { changed: before !== after, commits: Number(git("rev-list", "--count", `${before}..${after}`)), head: after.slice(0, 7) }
  },

  // Reads the ticket lines of a finished run's reply: "Ticket: done|blocked|in progress — note" for the ticket the run
  // worked on, and up to five "New ticket: title :: detail" proposals, added to the agent's team. "Task" and "Item"
  // (earlier wordings) are accepted too.
  // `override` replaces what the report says about the ticket, such as "in review" once its pull request is open.
  applyReport(agent: Agent, item: Item | undefined, reply: string, override: Partial<Item> = {}) {
    const report = Runner.readReport(reply)
    if (item && report.status) Store.updateItem(item.id, { status: report.status, result: report.note, ...(report.status === "doing" ? { agentId: agent.id } : {}), ...override }, agent.id)
    const titles = new Set(Store.items(agent.projectId).filter((i) => i.status !== "done").map((i) => i.title.toLowerCase()))
    for (const proposal of report.proposals.filter((p) => !titles.has(p.title.toLowerCase())).slice(0, 5))
      Store.createItem({ projectId: agent.projectId, teamId: agent.teamId, createdBy: agent.id, ...proposal })
    if (Roles.isLead(agent.role)) applyLeadLines(agent, report.lead)
  },

  readReport(reply: string) {
    const clean = (text: string) => text.replace(/^[*_`\s]+|[*_`\s]+$/g, "")
    const line = reply.match(/^[*_\s>-]*(?:Ticket|Task|Item)[*_]*\s*:[*_]*\s*(done|blocked|in progress|doing)\b[*_]*\s*(?:[—–:-]\s*)?(.*)$/im)
    const word = line?.[1].toLowerCase()
    const status: ItemStatus | undefined = word === "done" ? "done" : word === "blocked" ? "blocked" : word ? "doing" : undefined
    const proposals = [...reply.matchAll(/^[*_\s>-]*New (?:ticket|task|item)[*_]*\s*:[*_]*\s*(.+)$/gim)].map((m) => {
      const [title, ...detail] = clean(m[1]).split(" :: ")
      return { title: clean(title).slice(0, 200), detail: detail.join(" :: ").trim() }
    }).filter((p) => p.title)
    const lead = {
      priority: [...reply.matchAll(/^[*_\s>-]*Priority[*_]*\s*:[*_]*\s*(.+)$/gim)].flatMap((m) => m[1].match(/#\d+|\b[0-9a-f]{12}\b/g) ?? []),
      close: [...reply.matchAll(/^[*_\s>-]*Close[*_]*\s*:[*_]*\s*(#\d+|[0-9a-f]{12})\b[*_]*\s*(?:[—–:-]\s*)?(.*)$/gim)].map((m) => ({ ref: m[1], note: clean(m[2]).slice(0, 500) })),
      assign: [...reply.matchAll(/^[*_\s>-]*Assign[*_]*\s*:[*_]*\s*(#\d+|[0-9a-f]{12})\b\s*(?:->|→|to)\s*@?([A-Za-z0-9._-]+)/gim)].map((m) => ({ ref: m[1], agent: m[2] })),
    }
    return { status, note: clean(line?.[2] ?? "").slice(0, 1000), proposals, lead }
  },

  // Stops a running agent: interrupts its OpenCode session (the work happens in the background service, not in the
  // `opencode run` client), then ends the client. The run is recorded as stopped.
  stop(agentId: string) {
    const entry = inFlight.get(agentId)
    if (!entry) throw new Error("This agent isn't running")
    if (entry.stopped) return { stopping: true }
    entry.stopped = true
    const kill = () => entry.child.exitCode === null && entry.child.kill("SIGTERM")
    const timer = setTimeout(kill, 5_000)
    execFile(opencode, ["api", "POST", `/api/session/ses_loop_${agentId}/interrupt`], { timeout: 10_000 }, () => {
      clearTimeout(timer)
      kill()
    })
    return { stopping: true }
  },

  // `message` makes this a chat run: the user's message replaces the scheduled prompt. `reason` is noted on the run.
  async run(agent: Agent, options: { message?: string; reason?: string } = {}) {
    const project = Store.project(agent.projectId)
    if (!project) throw new Error(`Project ${agent.projectId} not found`)
    if (running.has(agent.id)) throw new Error(`${agent.name} is already running`)
    running.add(agent.id)
    const previous = Store.lastRun(agent.id)
    // An agent with no model of its own uses the project's default; with neither, OpenCode picks.
    const model = agent.model || project.defaultModel
    const run = Store.startRun(agent.id, model, Budget.mark(project, agent))
    const log = createWriteStream(path.join(home, "runs", `${run.id}.jsonl`))
    const result = { texts: [] as string[], cost: 0, tokensIn: 0, tokensOut: 0, errors: [] as string[] }
    let changed = false
    const notes: string[] = [...(options.message ? ["Message from you."] : []), ...(options.reason ? [options.reason] : [])]
    // The board item this run works on: a scheduled run of a "take" agent picks one up; a chat continues it.
    const item = options.message
      ? Store.items(project.id).find((i) => i.agentId === agent.id && i.status === "doing")
      : agent.itemMode === "take"
        ? Store.takeItem(agent)
        : undefined
    if (item) notes.push(`Ticket: ${item.title}.`)
    // A reviewer in a project with pull requests reviews one this run.
    const reviewing = !options.message && !item && agent.itemMode === "plan" ? Review.pick(project, agent) : undefined
    let review: ReturnType<typeof Review.prepare> | undefined
    let delivery: { branch: string; base: string } | undefined
    let cwd = ""
    try {
      cwd = prepareWorkspace(project, agent)
      if (agent.workspace === "worktree") setCommitAuthor(agent, cwd)
      mkdirSync(Runner.sharedOutputs(project), { recursive: true })
      const opencodeAgent = writeAgentConfig(agent, cwd)
      if (!options.message && Delivery.applies(project, agent, item)) {
        delivery = Delivery.prepare(project, agent, cwd, item)
        notes.push(`On branch ${delivery.branch}, from ${delivery.base} on GitHub.`)
      }
      if (reviewing) {
        review = Review.prepare(project, agent, cwd, reviewing)
        notes.push(`Reviewing pull request #${reviewing.pr}.`)
      }
      // A failed sync doesn't stop the run: the agent works on its branch as it was and is told why.
      if (agent.workspace === "worktree" && agent.syncBeforeRun) {
        try {
          const sync = Runner.mergeBase(cwd, project.baseBranch)
          notes.push(sync.changed ? `Merged ${sync.commits} commit${sync.commits === 1 ? "" : "s"} from ${project.baseBranch} before this run.` : `Already up to date with ${project.baseBranch}.`)
        } catch (error) {
          notes.push(`Sync from ${project.baseBranch} skipped: ${error instanceof Error ? error.message : error}.`)
        }
      }
      const exitCode = await new Promise<number>((resolve, reject) => {
        const child = spawn(
          opencode,
          [
            "run",
            "--format",
            "json",
            "--auto",
            "--session",
            Runner.sessionID(agent),
            "--title",
            `Loop: ${project.name}/${agent.name}`,
            ...(model ? ["--model", model] : []),
            ...(opencodeAgent ? ["--agent", opencodeAgent] : []),
            options.message ? buildChatPrompt(project, agent, cwd, options.message) : buildPrompt(project, agent, cwd, previous?.startedAt, notes, item, delivery?.branch, reviewing && review ? Review.section(reviewing, review, Runner.label(Store.agent(reviewing.agentId) ?? agent)) : ""),
          ],
          { cwd, stdio: ["ignore", "pipe", "pipe"] },
        )
        inFlight.set(agent.id, { child, stopped: false })
        const timer = setTimeout(() => {
          result.errors.push(`Timed out after ${timeoutMs / 60_000} minutes`)
          child.kill("SIGTERM")
        }, timeoutMs)
        createInterface({ input: child.stdout }).on("line", (line) => {
          log.write(line + "\n")
          readEvent(line, result)
        })
        const stderr: string[] = []
        child.stderr.on("data", (chunk) => stderr.push(String(chunk)))
        child.on("error", reject)
        child.on("close", (code) => {
          clearTimeout(timer)
          if (code !== 0 && result.errors.length === 0) result.errors.push(stderr.join("").trim().slice(-2000) || `opencode exited with ${code}`)
          resolve(code ?? 1)
        })
      })
      changed = publishOutput(project, agent, cwd)
      const stopped = inFlight.get(agent.id)?.stopped ?? false
      const failed = exitCode !== 0 || result.errors.length > 0
      Store.finishRun(run.id, {
        status: stopped ? "stopped" : failed ? "failed" : "done",
        cost: result.cost,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
        reply: result.texts.at(-1) ?? "",
        error: stopped ? "" : result.errors.join("\n"),
        notes: [...notes, ...(stopped ? ["Stopped by you."] : [])].join("\n"),
      })
    } catch (error) {
      Store.finishRun(run.id, {
        status: "failed",
        cost: result.cost,
        tokensIn: result.tokensIn,
        tokensOut: result.tokensOut,
        reply: result.texts.at(-1) ?? "",
        error: error instanceof Error ? error.message : String(error),
        notes: notes.join("\n"),
      })
    } finally {
      if (reviewing) Review.release(reviewing)
      log.end()
      inFlight.delete(agent.id)
      running.delete(agent.id)
    }
    // The agent was deleted during the run (which deleting stops): there's nothing left to record.
    const finished = Store.run(run.id)
    if (!finished || !Store.agent(agent.id))
      return { ...run, status: "stopped" as const, finishedAt: Date.now(), cost: result.cost, tokensIn: result.tokensIn, tokensOut: result.tokensOut, reply: "", error: "", notes: "Agent deleted during the run.", mark: "" }
    Budget.noteRun(project, agent, finished)
    if (finished.status === "done") Runner.applyReport(agent, item, finished.reply, await deliver(project, agent, cwd, item, delivery, finished.reply))
    if (finished.status === "done" && reviewing && review) await Review.apply(project, agent, reviewing, review.head, finished.reply).catch((error) => console.error(`Review: ${error instanceof Error ? error.message : error}`))
    if (changed && finished.status === "done") outputChanged.forEach((listener) => listener(agent))
    return finished
  },
}

// A ticket reported done on its own branch ships as a pull request: the ticket goes to review with the PR, or is
// blocked with the reason when pushing or opening it fails. A branch with nothing to review stays plain done.
async function deliver(project: Project, agent: Agent, cwd: string, item: Item | undefined, delivery: { branch: string; base: string } | undefined, reply: string): Promise<Partial<Item>> {
  const report = Runner.readReport(reply)
  if (!item || !delivery || report.status !== "done") return {}
  try {
    const opened = await Delivery.publish(project, agent, cwd, item, delivery, report.note)
    if (!opened) return {}
    return { status: "review", agentId: agent.id, pr: opened.pr, prUrl: opened.url, review: "", result: `Pull request #${opened.pr}${report.note ? `: ${report.note}` : ""}` }
  } catch (error) {
    return { status: "blocked", agentId: agent.id, result: `Couldn't open the pull request: ${error instanceof Error ? error.message : error}` }
  }
}

// Commits made in the agent's own worktree carry its name and ID as author, so `git log --author='#5f61aa'` finds
// them after a merge. Uses per-worktree git config, which needs the repository's worktreeConfig extension.
function setCommitAuthor(agent: Agent, cwd: string) {
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" })
  git("config", "extensions.worktreeConfig", "true")
  git("config", "--worktree", "user.name", `${agent.name} (Loop ${Runner.shortID(agent)})`)
  git("config", "--worktree", "user.email", `loop-${agent.id.slice(0, 6)}@agents.loop`)
}

function prepareWorkspace(project: Project, agent: Agent) {
  const cwd = Runner.workspace(project, agent)
  if (agent.workspace === "repo" || existsSync(cwd)) return cwd
  mkdirSync(path.dirname(cwd), { recursive: true })
  const git = (...args: string[]) => execFileSync("git", ["-C", agent.repo, ...args], { encoding: "utf8", stdio: "pipe" })
  git("worktree", "prune")
  const branch = Runner.branch(project, agent)
  const exists = git("branch", "--list", branch).trim() !== ""
  if (exists) git("worktree", "add", cwd, branch)
  if (!exists) git("worktree", "add", "-b", branch, cwd, project.baseBranch)
  return cwd
}

// What other agents have claimed, and for agents that can run commands, how to claim before starting:
// two agents started at the same moment can't see each other's reports, but the server answers
// claims one at a time, so the second one learns at once.
function claimsSection(project: Project, agent: Agent) {
  const others = Store.claims(project.id).filter((claim) => claim.agentId !== agent.id)
  const names = new Map(Store.agents(project.id).map((a) => [a.id, Runner.label(a)]))
  const list = others.length ? others.map((c) => `- ${c.key}: ${names.get(c.agentId) ?? c.agentId} (${c.task})`).join("\n") : "- (none)"
  const canClaim = agent.permissions !== "readonly" && Runner.serverPort > 0
  const how = canClaim
    ? [
        "Before you start work, claim it with one key: the main file, ticket or topic, in lowercase, for example a file path. Run:",
        `curl -s -X POST http://127.0.0.1:${Runner.serverPort}/api/claims -H 'content-type: application/json' -d '{"agent":"${agent.id}","key":"<key>","task":"<a few words>"}'`,
        "If the answer is an error saying another agent already claimed it, don't do that work: pick something else and claim that. A new claim replaces your earlier one.",
      ].join("\n")
    : "Don't start work another agent has claimed."
  return `## Work claimed by other agents\n\n${list}\n\n${how}`
}

// The agent's team, its mission and teammates.
function teamSection(project: Project, agent: Agent) {
  const team = Store.team(agent.teamId)
  if (!team) return ""
  const mates = Store.agents(project.id).filter((a) => a.teamId === team.id && a.id !== agent.id)
  const roles = [...new Set(mates.map((a) => a.role))].map((role) => `${mates.filter((a) => a.role === role).length} ${role}`).join(", ")
  return `## Your team: ${team.name}\n\n${team.mission || "(No mission written yet.)"}\n\nTeammates: ${roles || "none"}.`
}

// The project's board: the item this run works on, what else is open, and how to report.
function boardSection(project: Project, agent: Agent, item: Item | undefined) {
  const names = new Map(Store.agents(project.id).map((a) => [a.id, Runner.label(a)]))
  const open = Store.items(project.id).filter((i) => i.status !== "done" && i.id !== item?.id)
  const done = Store.items(project.id).filter((i) => i.status === "done").sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
  const show = (i: Item) => `- ${ticketRef(i)} [${i.status}] ${i.title}${i.agentId ? ` (${names.get(i.agentId) ?? "unassigned"})` : ""}${i.status === "blocked" && i.result ? `: blocked because ${i.result}` : ""}`
  const mine = item
    ? `### Your ticket\n\n**${item.title}**${item.detail ? `\n\n${item.detail}` : ""}${item.result ? `\n\nWhere it stands: ${item.result}` : ""}\n\nWork on this ticket. When you finish your reply, add one line saying where it stands:\n- \`Ticket: done — <what you delivered>\` when it is complete,\n- \`Ticket: in progress — <where it stands>\` to keep it for your next run,\n- \`Ticket: blocked — <what is in the way>\` when you can't go on without help.`
    : agent.itemMode === "take"
      ? "### Your ticket\n\nThe project has no open ticket for you. Follow your role, and propose tickets for what should be done next."
      : "### Your part\n\nYou don't take tickets yourself: review the project's tickets, check finished work, and propose the tickets the team should do next."
  return [
    `## Project tickets (${open.length} open, ${done.length} done)`,
    mine,
    `### Open tickets\n\n${open.slice(0, 30).map(show).join("\n") || "- (none)"}${open.length > 30 ? `\n- …and ${open.length - 30} more` : ""}`,
    `### Recently done\n\n${done.slice(0, 8).map((i) => `- ${i.title}${i.result ? `: ${i.result}` : ""}`).join("\n") || "- (none)"}`,
    "To propose new tickets, add lines like `New ticket: <title> :: <one-sentence detail>` to your reply (at most five, only work that isn't listed already).",
    Roles.isLead(agent.role) ? leadSection(project, agent) : "",
  ].filter(Boolean).join("\n\n")
}

// How the board names a ticket: its GitHub issue number when it has one, otherwise its Loop ID.
const ticketRef = (item: Item) => (item.issue ? `#${item.issue}` : item.id)

// What a tech lead may do with the board, and the devs it can give tickets to.
function leadSection(project: Project, agent: Agent) {
  const devs = Store.agents(project.id).filter((a) => a.teamId === agent.teamId && a.itemMode === "take" && a.enabled).map((a) => a.name)
  return [
    "### Sorting the board",
    "You lead this team's board. Name tickets by the reference before each one above, and add any of these lines to your reply:",
    "- `Priority: <ref>, <ref>, …` puts those to-do tickets first, in that order.",
    "- `Close: <ref> — <why>` closes a duplicate or a ticket that is no longer needed (not one someone is working on).",
    `- \`Assign: <ref> -> <agent>\` keeps a to-do ticket for one dev. Devs: ${devs.join(", ") || "(none)"}.`,
  ].join("\n")
}

// Applies a tech lead's board lines. Tickets someone is working on are left alone, and so is anything the lines
// name that isn't on this project's board.
function applyLeadLines(agent: Agent, lead: ReturnType<typeof Runner.readReport>["lead"]) {
  const items = Store.items(agent.projectId)
  const find = (ref: string) => items.find((i) => (ref.startsWith("#") ? i.issue === Number(ref.slice(1)) : i.id === ref))
  const ordered = [...new Set(lead.priority)].map(find).filter((i): i is Item => i !== undefined && i.status === "todo").slice(0, 30)
  const first = Math.min(0, ...items.map((i) => i.priority))
  ordered.forEach((item, n) => Store.updateItem(item.id, { priority: first - ordered.length + n }, agent.id))
  for (const close of lead.close.slice(0, 10)) {
    const item = find(close.ref)
    if (item && (item.status === "todo" || item.status === "blocked")) Store.updateItem(item.id, { status: "done", result: `Closed by ${agent.name}: ${close.note || "not needed"}` }, agent.id)
  }
  const agents = Store.agents(agent.projectId)
  for (const assign of lead.assign.slice(0, 10)) {
    const item = find(assign.ref)
    const dev = agents.find((a) => a.name === assign.agent && a.itemMode === "take")
    if (item && dev && item.status === "todo") Store.updateItem(item.id, { agentId: dev.id, teamId: dev.teamId }, agent.id)
  }
}

// Writes the OpenCode agent file that carries this agent's permission rules and returns its OpenCode agent ID.
// "full" writes none and removes a stale one. The file lives in the agent's folder (OpenCode reads agents from
// `.opencode/agents/`) and is hidden from git so agents never commit it. Rules are last-match-wins.
function writeAgentConfig(agent: Agent, cwd: string) {
  const id = Runner.opencodeAgent(agent) ?? `loop-${agent.name}`
  const file = path.join(cwd, ".opencode", "agents", `${id}.md`)
  if (agent.permissions === "full") {
    rmSync(file, { force: true })
    return undefined
  }
  const rules =
    agent.permissions === "readonly"
      ? [
          { action: "*", resource: "*", effect: "deny" },
          { action: "read", resource: "*", effect: "allow" },
          // Context files and other agents' outputs live outside the worktree.
          { action: "external_directory", resource: "*", effect: "allow" },
          { action: "webfetch", resource: "*", effect: "allow" },
          { action: "websearch", resource: "*", effect: "allow" },
          { action: "skill", resource: "*", effect: "allow" },
          { action: "edit", resource: agent.output, effect: "allow" },
        ]
      : [
          { action: "*", resource: "*", effect: "allow" },
          // An agent that could edit its own permission file could lift its own limits.
          { action: "edit", resource: ".opencode/**", effect: "deny" },
        ]
  mkdirSync(path.dirname(file), { recursive: true })
  writeFileSync(
    file,
    [
      "---",
      `description: ${JSON.stringify(`Loop agent ${agent.name} (${agent.permissions})`)}`,
      "mode: primary",
      "permissions:",
      ...rules.map((rule) => `  - { action: ${JSON.stringify(rule.action)}, resource: ${JSON.stringify(rule.resource)}, effect: ${JSON.stringify(rule.effect)} }`),
      "---",
      `Generated by Loop for ${agent.name}. Loop rewrites this file before every run.`,
      "",
    ].join("\n"),
  )
  if (existsSync(path.join(agent.repo, ".git"))) hideFromGit(cwd, ".opencode/agents/loop-*.md")
  return id
}

function hideFromGit(cwd: string, pattern: string) {
  const common = execFileSync("git", ["-C", cwd, "rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim()
  const exclude = path.join(path.resolve(cwd, common), "info", "exclude")
  const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : ""
  if (current.split("\n").includes(pattern)) return
  mkdirSync(path.dirname(exclude), { recursive: true })
  appendFileSync(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}${pattern}\n`)
}

// The session already holds the agent's full brief from earlier runs, so a chat message only restates the limits.
function buildChatPrompt(project: Project, agent: Agent, cwd: string, message: string) {
  return [
    `Message from your human lead:\n\n${message}`,
    [
      `(You are ${Runner.label(agent)}. Work only in ${cwd}.`,
      agent.permissions === "readonly" ? "You are read-only: you can write only your output file and cannot run commands." : `End commit messages with: Loop-Agent: ${Runner.label(agent)}`,
      `If your work changes your report, update ${agent.output}. Start your reply with "Working on: " and the ticket, PR, file or topic.)`,
    ].join(" "),
  ].join("\n\n")
}

function buildPrompt(project: Project, agent: Agent, cwd: string, lastStartedAt: number | undefined, notes: string[], item: Item | undefined, ticketBranch?: string, reviewSection = "") {
  const absolute = (file: string) => path.resolve(project.repo, file)
  const since = lastStartedAt ? `Your previous run started ${Math.round((Date.now() - lastStartedAt) / 60_000)} minutes ago.` : "This is your first run."
  const schedule = agent.intervalMinutes > 0 ? `You run every ${agent.intervalMinutes} minutes.` : "You run when started by hand."
  const list = (files: string[]) => (files.length ? files.map((file) => `- ${absolute(file)}`).join("\n") : "- (none)")
  return [
    `You are "${agent.name}" (agent ID ${Runner.shortID(agent)}), an agent with the role "${agent.role}" in the project "${project.name}". ${schedule} ${since}${notes.length ? ` ${notes.join(" ")}` : ""}`,
    `## Your role\n\n${Roles.read(project.repo, agent.roleFile) || `(Role file ${agent.roleFile} is empty.)`}`,
    `## Project context: read these first\n\n${list(Runner.expandFiles(project.repo, project.contextFiles))}`,
    `## Inputs for you\n\n${list(agent.inputs)}`,
    `## Other agents' latest outputs\n\nOne file per agent, named after the agent: ${Runner.sharedOutputs(project)}`,
    teamSection(project, agent),
    boardSection(project, agent, item),
    reviewSection,
    claimsSection(project, agent),
    `## This run\n\n${reviewSection ? "Review the pull request above and end with your Review line." : item ? `Work on your ticket (above).${agent.task ? ` Standing instructions: ${agent.task}` : ""}` : agent.task || "Follow the \"Each run\" section of your role."}`,
    [
      "## Where you work",
      "",
      `Your working folder is ${cwd}. Make changes only there.`,
      agent.permissions === "readonly"
        ? "You are read-only: you can read any file, but you can write only your output file, and you cannot run commands. Don't try to commit; Loop collects your output file after the run."
        : agent.workspace === "worktree"
          ? ticketBranch
            ? `It is your own git worktree, on branch ${ticketBranch}, made for your ticket. Commit your changes there, focused on the ticket. Never push and never switch branches: when you report the ticket done, Loop pushes this branch and opens a pull request that closes the ticket, and it is merged after review.`
            : `It is your own git worktree on branch ${Runner.branch(project, agent)}. Commit your changes there. Never push, and never change other branches.`
          : existsSync(path.join(agent.repo, ".git"))
            ? "It is the shared repository folder. Other agents may work here too, so keep changes small."
            : "It is the project's shared folder, which isn't a git repository: other agents work here too, so keep changes small, and don't run git.",
      ...(agent.permissions === "readonly" || !existsSync(path.join(agent.repo, ".git")) ? [] : [`End every commit message with the trailer line: Loop-Agent: ${Runner.label(agent)}`]),
      `Write or update your output file ${agent.output} (relative to your working folder) on every run. Start it with the heading "# ${Runner.label(agent)}". It replaces your previous report, so keep it complete and current.`,
      "Finish with a short reply. Its first line must be \"Working on: \" followed by the ticket, PR, file or topic you worked on, then say what you did and what you plan next.",
    ].join("\n"),
  ].join("\n\n")
}

type Totals = { texts: string[]; cost: number; tokensIn: number; tokensOut: number; errors: string[] }

function readEvent(line: string, totals: Totals) {
  const event = parseJson(line)
  if (!event) return
  if (event.type === "text" && typeof event.part?.text === "string") totals.texts.push(event.part.text)
  if (event.type === "step_finish") {
    const tokens = event.part?.tokens
    totals.cost += Number(event.part?.cost ?? 0)
    totals.tokensIn += Number(tokens?.input ?? 0) + Number(tokens?.cache?.read ?? 0) + Number(tokens?.cache?.write ?? 0)
    totals.tokensOut += Number(tokens?.output ?? 0) + Number(tokens?.reasoning ?? 0)
  }
  if (event.type === "error") totals.errors.push(String(event.error?.message ?? "Unknown error"))
}

// `opencode run --format json` writes one JSON event per line.
type Event = {
  type?: string
  part?: { text?: unknown; cost?: unknown; tokens?: { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } } }
  error?: { message?: unknown }
}

function parseJson(line: string): Event | undefined {
  if (!line.startsWith("{")) return undefined
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

// Copies the agent's output file to the shared folder; returns whether its content changed.
function publishOutput(project: Project, agent: Agent, cwd: string) {
  const source = path.resolve(cwd, agent.output)
  if (!existsSync(source)) return false
  const dir = Runner.sharedOutputs(project)
  const target = path.join(dir, `${agent.name}.md`)
  const next = readFileSync(source, "utf8")
  if (existsSync(target) && readFileSync(target, "utf8") === next) return false
  mkdirSync(dir, { recursive: true })
  writeFileSync(target, next)
  return true
}
