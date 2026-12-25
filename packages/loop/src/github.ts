import { execFile, execFileSync } from "node:child_process"
import { Delivery } from "./delivery.ts"
import { Review } from "./review.ts"
import { Store, type Item, type ItemChange, type Project } from "./store.ts"

// Tickets as GitHub issues. A connected project's tickets are the issues labeled `loop` in its repository:
//   open → to do, label `loop:doing` → in progress, `loop:blocked` → blocked, closed → done, `team:<name>` → team.
// Changes made in Loop (by people or agents) are sent at once, one at a time per project. GitHub is checked every
// 15 seconds for issues changed since the last check (one cheap request when nothing changed). Everything goes
// through the `gh` CLI, so it acts as the account `gh` is signed in with.
const gh = process.env.LOOP_GH ?? "gh"
const SYNC_MS = Number(process.env.LOOP_GH_SYNC_MS) || 15_000
const LABELS = [
  { name: "loop", color: "5319e7", description: "A ticket for Loop's agents" },
  { name: "loop:doing", color: "fbca04", description: "A Loop agent is working on it" },
  { name: "loop:blocked", color: "d73a4a", description: "A Loop agent is blocked on it" },
  { name: "loop:review", color: "1d76db", description: "Its pull request waits for review" },
]

export const GitHub = {
  // The GitHub repository of a folder's `origin` remote (or its first GitHub remote), as "owner/repo".
  remote(folder: string) {
    try {
      const remotes = execFileSync("git", ["-C", folder, "remote", "-v"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      const lines = remotes.split("\n").filter((line) => /github\.com[:/]/.test(line))
      const line = lines.find((l) => l.startsWith("origin")) ?? lines[0]
      return line?.match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\s/)?.[1] ?? ""
    } catch {
      return ""
    }
  },

  // The GitHub login `gh` acts as, or "" when it isn't signed in. Asked at most every 10 minutes, without blocking.
  async account() {
    if (login && Date.now() - login.at < 600_000) return login.name
    const name = await run(["api", "user", "-q", ".login"]).then((out) => out.trim(), () => "")
    login = { at: Date.now(), name }
    return name
  },

  // Connects a project's tickets to its repository's issues. Answers at once; the labels, the import and filing the
  // tickets Loop already has run in the project's queue, so a second click can't file them twice.
  async connect(project: Project) {
    const repo = GitHub.remote(project.repo)
    if (!repo) throw new Error("This project's folder has no GitHub remote")
    if (project.github) return { repo: project.github, account: await GitHub.account(), ...GitHub.status(project.id) }
    const connected = Store.updateProject(project.id, { github: repo })!
    sync.set(project.id, { state: "connecting", at: 0, error: "", filed: 0, total: 0 })
    queue(project.id, async () => {
      try {
        for (const label of LABELS) await run(["label", "create", label.name, "--color", label.color, "--description", label.description, "--force", "-R", repo])
        for (const team of Store.teams(project.id)) await ensureLabel(repo, teamLabel(team.name))
        await GitHub.pull(connected)
        // Tickets Loop had before connecting: each becomes an issue in the state it's in.
        const unfiled = Store.items(project.id).filter((i) => !i.issue)
        note(project.id, { total: unfiled.length })
        for (const item of unfiled) {
          const current = Store.item(item.id)
          if (!current || current.issue) continue
          const issue = await push({ kind: "created", item, by: item.createdBy, source: "loop" })
          if (issue && item.status !== "todo") await sendStatus(repo, issue, "todo", item.status, item.result, agentName(item.agentId || item.createdBy))
          note(project.id, { filed: GitHub.status(project.id).filed + 1 })
        }
        note(project.id, { state: "ok", at: Date.now() })
      } catch (error) {
        note(project.id, { state: "error", error: message(error) })
      }
    })
    return { repo, account: await GitHub.account(), ...GitHub.status(project.id) }
  },

  // How the project's GitHub sync is doing: connecting (with progress), ok (with the last check) or error.
  status: (projectId: string) => sync.get(projectId) ?? { state: "ok", at: 0, error: "", filed: 0, total: 0 },

  disconnect(project: Project) {
    sync.delete(project.id)
    since.delete(project.id)
    return Store.updateProject(project.id, { github: "", pullRequests: false })
  },

  // Reads the project's `loop` issues changed since the last read (all of them the first time) and brings Loop's
  // tickets in line: new issues become tickets, edits and state changes made on GitHub win.
  async pull(project: Project) {
    const from = since.get(project.id)
    const started = Date.now()
    const out = await run(["api", "--paginate", "--slurp", `repos/${project.github}/issues?labels=loop&state=all&per_page=100${from ? `&since=${from}` : ""}`])
    const issues = (JSON.parse(out || "[]") as GitHubIssue[][]).flat().filter((issue) => !issue.pull_request)
    const teams = Store.teams(project.id)
    for (const issue of issues) {
      const labels = issue.labels.map((l) => l.name)
      const status = issue.state === "closed" ? "done" : labels.includes("loop:blocked") ? "blocked" : labels.includes("loop:review") ? "review" : labels.includes("loop:doing") ? "doing" : "todo"
      const team = teams.find((t) => labels.includes(teamLabel(t.name)))
      const detail = stripFooter(issue.body ?? "")
      const item = Store.itemByIssue(project.id, issue.number)
      // Closed as not planned means removed: such an issue isn't a ticket (and a ticket whose issue was closed that
      // way on GitHub goes too), so a ticket removed in Loop doesn't come back as done.
      if (issue.state_reason === "not_planned") {
        if (item) Store.deleteItem(item.id, "github")
        continue
      }
      // Changed in Loop while GitHub was being read: that change is newer and is being sent; keep it.
      if (item && item.updatedAt >= started) continue
      if (!item) {
        Store.createItem({ projectId: project.id, title: issue.title, detail, status, teamId: team?.id ?? "", createdBy: "github", issue: issue.number, url: issue.html_url }, "github")
        continue
      }
      const patch = {
        ...(item.title !== issue.title ? { title: issue.title } : {}),
        ...(item.detail !== detail ? { detail } : {}),
        ...(item.status !== status ? { status } : {}),
        ...(team && item.teamId !== team.id ? { teamId: team.id } : {}),
        ...(item.url !== issue.html_url ? { url: issue.html_url } : {}),
      } as Partial<Item>
      if (Object.keys(patch).length) Store.updateItem(item.id, patch, "github", "github")
    }
    // GitHub's `since` compares update times, so the next read starts at the newest one seen.
    const newest = issues.map((i) => i.updated_at).sort().at(-1)
    if (newest) since.set(project.id, newest)
    // Tickets in review: done when their pull request merged, blocked when it was closed without merging.
    for (const item of Store.items(project.id).filter((i) => i.status === "review" && i.pr)) {
      await Review.mergeIfReady(project, item)
      const state = await Delivery.state(project.github, item.pr)
      if (state === "MERGED") Store.updateItem(item.id, { status: "done", result: `Merged in pull request #${item.pr}.` }, item.agentId || "user")
      if (state === "CLOSED") Store.updateItem(item.id, { status: "blocked", result: `Pull request #${item.pr} was closed without merging.` }, item.agentId || "user")
    }
    // Tickets without an issue (a failed create, or made by the CLI, which doesn't sync) are filed now.
    if (GitHub.status(project.id).state !== "connecting") {
      for (const item of Store.items(project.id).filter((i) => !i.issue)) {
        const issue = await push({ kind: "created", item, by: item.createdBy, source: "loop" })
        if (issue && item.status !== "todo") await sendStatus(project.github, issue, "todo", item.status, item.result, agentName(item.agentId || item.createdBy))
      }
      note(project.id, { state: "ok", at: Date.now(), error: "" })
    }
  },

  // Starts the 15-second sync and sends Loop's ticket changes to GitHub.
  start() {
    Store.onItemChange((change) => {
      if (change.source === "github") return
      const project = Store.project(change.item.projectId)
      if (project?.github) queue(project.id, () => push(change))
    })
    const tick = () =>
      setTimeout(async () => {
        for (const project of Store.projects().filter((p) => p.github))
          await queue(project.id, () => GitHub.pull(project).catch((error) => note(project.id, { state: "error", error: message(error) })))
        tick()
      }, SYNC_MS).unref()
    tick()
  },
}

type GitHubIssue = { number: number; title: string; body: string | null; state: string; state_reason?: string | null; labels: { name: string }[]; html_url: string; updated_at: string; pull_request?: unknown }
type Sync = { state: "connecting" | "ok" | "error"; at: number; error: string; filed: number; total: number }
const sync = new Map<string, Sync>()
let login: { at: number; name: string } | undefined
const since = new Map<string, string>()
const note = (projectId: string, patch: Partial<Sync>) => sync.set(projectId, { ...GitHub.status(projectId), ...patch })
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

// One chain of GitHub calls per project, so a ticket's create and its first status change arrive in order.
const chains = new Map<string, Promise<unknown>>()
function queue(projectId: string, work: () => Promise<unknown>) {
  const next = (chains.get(projectId) ?? Promise.resolve()).then(work, work).catch((error) => console.error(`GitHub: ${message(error)}`))
  chains.set(projectId, next)
  return next
}

// Sends one Loop ticket change to GitHub.
async function push(change: ItemChange) {
  const project = Store.project(change.item.projectId)
  if (!project?.github) return
  const repo = project.github
  const live = Store.item(change.item.id)
  // The change as it happened (so queued changes are sent one by one), with the issue number as it is now.
  const item = { ...change.item, issue: live?.issue || change.item.issue }
  const who = agentName(change.by)
  if (change.kind === "created") {
    // Deleted before its turn came, or already filed: nothing to create.
    if (!live || live.issue) return live?.issue
    const team = Store.team(item.teamId)
    if (team) await ensureLabel(repo, teamLabel(team.name))
    const url = (await run(["issue", "create", "-R", repo, "--title", item.title, "--body", withFooter(item.detail, who), "--label", ["loop", ...(team ? [teamLabel(team.name)] : [])].join(",")])).trim()
    const issue = Number(url.match(/\/issues\/(\d+)/)?.[1] ?? 0)
    if (!issue) return 0
    // Deleted while the issue was being made: close it, or the next read would bring the ticket back.
    if (!Store.item(item.id)) {
      await run(["issue", "close", String(issue), "-R", repo, "--reason", "not planned", "--comment", "Removed from Loop."])
      return 0
    }
    Store.updateItem(item.id, { issue, url }, change.by, "github")
    return issue
  }
  if (change.kind === "deleted") {
    if (change.item.issue) await run(["issue", "close", String(change.item.issue), "-R", repo, "--reason", "not planned", "--comment", "Removed from Loop."])
    return
  }
  if (!item.issue) return
  const before = change.before
  if (!before) return
  if (before.title !== item.title || before.detail !== item.detail) await run(["issue", "edit", String(item.issue), "-R", repo, "--title", item.title, "--body", withFooter(item.detail, "")])
  if (before.teamId !== item.teamId) {
    const add = Store.team(item.teamId)
    const remove = Store.team(before.teamId)
    if (add) await ensureLabel(repo, teamLabel(add.name))
    await run(["issue", "edit", String(item.issue), "-R", repo, ...(add ? ["--add-label", teamLabel(add.name)] : []), ...(remove ? ["--remove-label", teamLabel(remove.name)] : [])])
  }
  if (before.status !== item.status || (item.result && before.result !== item.result)) await sendStatus(repo, item.issue, before.status, item.status, item.result, who)
}

async function sendStatus(repo: string, issue: number, from: string, to: string, note: string, who: string) {
  const n = String(issue)
  const say = (text: string) => run(["issue", "comment", n, "-R", repo, "--body", text])
  if (to === "done") {
    await run(["issue", "edit", n, "-R", repo, "--remove-label", "loop:doing,loop:blocked,loop:review"])
    await run(["issue", "close", n, "-R", repo, "--comment", `${who}: done${note ? ` — ${note}` : ""}`])
    return
  }
  if (from === "done") await run(["issue", "reopen", n, "-R", repo])
  if (to === "doing") {
    await run(["issue", "edit", n, "-R", repo, "--add-label", "loop:doing", "--remove-label", "loop:blocked,loop:review"])
    await say(from === "review" ? `${who}: ${note || "changes requested"}` : from === "doing" ? `${who}: in progress${note ? ` — ${note}` : ""}` : `${who} started this.${note ? ` ${note}` : ""}`)
  }
  if (to === "blocked") {
    await run(["issue", "edit", n, "-R", repo, "--add-label", "loop:blocked", "--remove-label", "loop:doing,loop:review"])
    await say(`${who}: blocked${note ? ` — ${note}` : ""}`)
  }
  if (to === "review") {
    await ensureLabel(repo, "loop:review", "1d76db")
    await run(["issue", "edit", n, "-R", repo, "--add-label", "loop:review", "--remove-label", "loop:doing,loop:blocked"])
    await say(from === "review" ? `${who}: ${note}` : `${who}: ready for review${note ? ` — ${note}` : ""}`)
  }
  if (to === "todo") {
    await run(["issue", "edit", n, "-R", repo, "--remove-label", "loop:doing,loop:blocked,loop:review"])
    if (from !== "todo") await say(`${who} moved this back to the to-do list.`)
  }
}

// A team made after connecting has no label yet, and GitHub refuses an issue with a missing label: make each once.
const made = new Set<string>()
async function ensureLabel(repo: string, label: string, color = "0e8a16") {
  if (made.has(`${repo} ${label}`)) return
  await run(["label", "create", label, "--color", color, "--force", "-R", repo])
  made.add(`${repo} ${label}`)
}

// "Brainstorm & Research" → team:brainstorm-research (commas would split gh's label lists).
const teamLabel = (name: string) => `team:${name.toLowerCase().replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^-+|-+$/g, "") || "team"}`
const FOOTER = "\n\n<!-- loop -->"

function withFooter(detail: string, who: string) {
  return `${detail}${who && who !== "you" ? `\n\nFiled by ${who} in Loop.` : ""}${FOOTER}`
}

function stripFooter(body: string) {
  return body.replace(/\n*Filed by [^\n]* in Loop\.\s*/g, "").replace(/\n*<!-- loop -->\s*$/, "").trim()
}

function agentName(id: string) {
  if (id === "user" || id === "github") return "you"
  const agent = Store.agent(id)
  return agent ? `${agent.name} #${agent.id.slice(0, 6)}` : "a Loop agent"
}

function run(args: string[]) {
  return new Promise<string>((resolve, reject) =>
    execFile(gh, args, { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(new Error(`gh ${args.slice(0, 2).join(" ")}: ${String(stderr || error.message).trim().split("\n")[0]}`)) : resolve(stdout),
    ),
  )
}
