import { DatabaseSync } from "node:sqlite"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { randomUUID } from "node:crypto"

export const home = process.env.LOOP_HOME ?? path.join(homedir(), ".loop")
mkdirSync(path.join(home, "runs"), { recursive: true })
mkdirSync(path.join(home, "worktrees"), { recursive: true })

export type Project = {
  id: string
  name: string
  // What the project is, in a sentence or two, shown wherever the project is.
  description: string
  // "owner/repo" when the project's tickets are GitHub issues there, else "".
  github: string
  // Agents' finished tickets become pull requests (needs `github`): one branch per ticket, done when merged.
  pullRequests: boolean
  // Who merges approved pull requests: a person (Loop never merges), or Loop once a reviewer approved and CI passed.
  mergePolicy: "person" | "agents"
  // Scheduled runs are skipped when the agent has nothing waiting and nothing changed since its last good run.
  quietRuns: boolean
  repo: string
  baseBranch: string
  contextFiles: string[]
  rolesDir: string
  defaultModel: string
  createdAt: number
}

export type Agent = {
  id: string
  projectId: string
  name: string
  role: string
  roleFile: string
  task: string
  inputs: string[]
  output: string
  intervalMinutes: number
  model: string
  workspace: "worktree" | "repo"
  repo: string
  enabled: boolean
  // Merge the base branch into the worktree before each run (worktree agents only).
  syncBeforeRun: boolean
  // What the agent may do: "readonly" reads and writes only its output file, "builder" may do anything except
  // change OpenCode config, "full" runs with OpenCode's own defaults (no Loop rules).
  permissions: "readonly" | "builder" | "full"
  // Agent names or roles in the same project; when one of them publishes a changed output file, this agent runs.
  triggerAfter: string[]
  // The team the agent belongs to, in the agent's project.
  teamId: string
  // "take": works on the board's items, one at a time. "plan": reads the board and proposes items (leads,
  // reviewers). Both may propose items.
  itemMode: "take" | "plan"
  createdAt: number
}

// A group of agents in a project, launched, paused and measured together. A project has at least one.
// `budget`: what the team may spend a day, in dollars, before its agents stop starting; 0 means no limit.
export type Team = { id: string; projectId: string; name: string; mission: string; budget: number; createdAt: number }

// review: its pull request is open, waiting for review and merge.
export type ItemStatus = "todo" | "doing" | "review" | "blocked" | "done"

// A piece of pre-defined work on the project's board. `teamId` empty means any team may take it.
export type Item = {
  id: string
  projectId: string
  teamId: string
  title: string
  detail: string
  status: ItemStatus
  agentId: string
  // "user", or the id of the agent that proposed it.
  createdBy: string
  // The latest note from whoever worked on it: what was done, or why it is blocked.
  result: string
  priority: number
  createdAt: number
  updatedAt: number
  finishedAt: number | null
  // The GitHub issue this ticket is, when its project is connected (0 until it has one).
  issue: number
  url: string
  // The pull request that delivers it (0 until one is opened).
  pr: number
  prUrl: string
  // The latest review of its pull request ("" none, "approved", "changes") and the commit it reviewed.
  review: "" | "approved" | "changes"
  reviewedHead: string
}

export type ItemEvent = { itemId: string; at: number; agentId: string; status: ItemStatus; note: string }

export type Run = {
  id: string
  agentId: string
  status: "running" | "done" | "failed" | "stopped"
  model: string
  startedAt: number
  finishedAt: number | null
  cost: number
  tokensIn: number
  tokensOut: number
  reply: string
  error: string
  // What Loop did around the run, such as a pre-run sync; not an error.
  notes: string
  // What the project looked like when the run started (Budget.mark), to tell whether anything changed since.
  mark: string
}

const db = new DatabaseSync(path.join(home, "loop.db"))
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS project (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, repo TEXT NOT NULL, base_branch TEXT NOT NULL,
    context_files TEXT NOT NULL, roles_dir TEXT NOT NULL, default_model TEXT NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS agent (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE, name TEXT NOT NULL,
    role TEXT NOT NULL, role_file TEXT NOT NULL, task TEXT NOT NULL, inputs TEXT NOT NULL, output TEXT NOT NULL,
    interval_minutes INTEGER NOT NULL, model TEXT NOT NULL, workspace TEXT NOT NULL, repo TEXT NOT NULL,
    enabled INTEGER NOT NULL, created_at INTEGER NOT NULL, UNIQUE (project_id, name)
  );
  CREATE TABLE IF NOT EXISTS run (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL REFERENCES agent(id) ON DELETE CASCADE, status TEXT NOT NULL,
    model TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER, cost REAL NOT NULL DEFAULT 0,
    tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0, reply TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT ''
  );
  CREATE INDEX IF NOT EXISTS run_agent ON run (agent_id, started_at DESC);
  PRAGMA foreign_keys = ON;
`)

db.exec("CREATE TABLE IF NOT EXISTS setting (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
// Work claims: one agent holds a task key (a file, ticket or topic) in a project until it claims
// another, is deleted, or the claim goes stale.
db.exec(`CREATE TABLE IF NOT EXISTS claim (
  project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE, key TEXT NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agent(id) ON DELETE CASCADE, task TEXT NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, key)
)`)

// Columns added after the first release; ALTER TABLE has no IF NOT EXISTS.
const columns = (table: string) => db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name))
if (!columns("agent").includes("sync_before_run")) db.exec("ALTER TABLE agent ADD COLUMN sync_before_run INTEGER NOT NULL DEFAULT 0")
// Agents from before permission profiles keep the behavior they had: OpenCode's defaults.
if (!columns("agent").includes("permissions")) db.exec("ALTER TABLE agent ADD COLUMN permissions TEXT NOT NULL DEFAULT 'full'")
if (!columns("agent").includes("trigger_after")) db.exec("ALTER TABLE agent ADD COLUMN trigger_after TEXT NOT NULL DEFAULT '[]'")
if (!columns("run").includes("notes")) db.exec("ALTER TABLE run ADD COLUMN notes TEXT NOT NULL DEFAULT ''")

db.exec(`CREATE TABLE IF NOT EXISTS team (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE, name TEXT NOT NULL,
  mission TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE (project_id, name)
)`)
db.exec(`CREATE TABLE IF NOT EXISTS item (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES project(id) ON DELETE CASCADE, team_id TEXT NOT NULL,
  title TEXT NOT NULL, detail TEXT NOT NULL, status TEXT NOT NULL, agent_id TEXT NOT NULL, created_by TEXT NOT NULL,
  result TEXT NOT NULL, priority INTEGER NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, finished_at INTEGER
)`)
db.exec("CREATE INDEX IF NOT EXISTS item_board ON item (project_id, status, priority, created_at)")
db.exec(`CREATE TABLE IF NOT EXISTS item_event (
  item_id TEXT NOT NULL REFERENCES item(id) ON DELETE CASCADE, project_id TEXT NOT NULL, at INTEGER NOT NULL,
  agent_id TEXT NOT NULL, status TEXT NOT NULL, note TEXT NOT NULL
)`)
db.exec("CREATE INDEX IF NOT EXISTS item_event_feed ON item_event (project_id, at DESC)")
if (!columns("project").includes("github")) db.exec("ALTER TABLE project ADD COLUMN github TEXT NOT NULL DEFAULT ''")
if (!columns("item").includes("issue")) db.exec("ALTER TABLE item ADD COLUMN issue INTEGER NOT NULL DEFAULT 0")
if (!columns("item").includes("url")) db.exec("ALTER TABLE item ADD COLUMN url TEXT NOT NULL DEFAULT ''")
if (!columns("project").includes("description")) db.exec("ALTER TABLE project ADD COLUMN description TEXT NOT NULL DEFAULT ''")
if (!columns("agent").includes("team_id")) db.exec("ALTER TABLE agent ADD COLUMN team_id TEXT NOT NULL DEFAULT ''")
if (!columns("project").includes("pull_requests")) db.exec("ALTER TABLE project ADD COLUMN pull_requests INTEGER NOT NULL DEFAULT 0")
if (!columns("project").includes("merge_policy")) db.exec("ALTER TABLE project ADD COLUMN merge_policy TEXT NOT NULL DEFAULT 'person'")
if (!columns("item").includes("review")) db.exec("ALTER TABLE item ADD COLUMN review TEXT NOT NULL DEFAULT ''")
if (!columns("item").includes("reviewed_head")) db.exec("ALTER TABLE item ADD COLUMN reviewed_head TEXT NOT NULL DEFAULT ''")
if (!columns("item").includes("pr")) db.exec("ALTER TABLE item ADD COLUMN pr INTEGER NOT NULL DEFAULT 0")
if (!columns("item").includes("pr_url")) db.exec("ALTER TABLE item ADD COLUMN pr_url TEXT NOT NULL DEFAULT ''")
if (!columns("agent").includes("item_mode")) db.exec("ALTER TABLE agent ADD COLUMN item_mode TEXT NOT NULL DEFAULT ''")
if (!columns("project").includes("quiet_runs")) db.exec("ALTER TABLE project ADD COLUMN quiet_runs INTEGER NOT NULL DEFAULT 1")
if (!columns("team").includes("budget")) db.exec("ALTER TABLE team ADD COLUMN budget REAL NOT NULL DEFAULT 0")
if (!columns("run").includes("mark")) db.exec("ALTER TABLE run ADD COLUMN mark TEXT NOT NULL DEFAULT ''")

type Row = Record<string, unknown>

const toProject = (r: Row): Project => ({
  id: String(r.id),
  name: String(r.name),
  description: String(r.description ?? ""),
  github: String(r.github ?? ""),
  pullRequests: r.pull_requests === 1,
  mergePolicy: r.merge_policy === "agents" ? "agents" : "person",
  quietRuns: r.quiet_runs !== 0,
  repo: String(r.repo),
  baseBranch: String(r.base_branch),
  contextFiles: JSON.parse(String(r.context_files)),
  rolesDir: String(r.roles_dir),
  defaultModel: String(r.default_model),
  createdAt: Number(r.created_at),
})

const toAgent = (r: Row): Agent => ({
  id: String(r.id),
  projectId: String(r.project_id),
  name: String(r.name),
  role: String(r.role),
  roleFile: String(r.role_file),
  task: String(r.task),
  inputs: JSON.parse(String(r.inputs)),
  output: String(r.output),
  intervalMinutes: Number(r.interval_minutes),
  model: String(r.model),
  workspace: r.workspace === "repo" ? "repo" : "worktree",
  repo: String(r.repo),
  enabled: r.enabled === 1,
  syncBeforeRun: r.sync_before_run === 1,
  permissions: r.permissions === "readonly" || r.permissions === "builder" ? r.permissions : "full",
  triggerAfter: JSON.parse(String(r.trigger_after ?? "[]")),
  teamId: String(r.team_id ?? ""),
  itemMode: r.item_mode === "plan" || (r.item_mode !== "take" && r.permissions === "readonly") ? "plan" : "take",
  createdAt: Number(r.created_at),
})

const toTeam = (r: Row): Team => ({ id: String(r.id), projectId: String(r.project_id), name: String(r.name), mission: String(r.mission), budget: Number(r.budget ?? 0), createdAt: Number(r.created_at) })

export const statuses: ItemStatus[] = ["todo", "doing", "review", "blocked", "done"]
const toItem = (r: Row): Item => ({
  id: String(r.id),
  projectId: String(r.project_id),
  teamId: String(r.team_id),
  title: String(r.title),
  detail: String(r.detail),
  status: statuses.includes(r.status as ItemStatus) ? (r.status as ItemStatus) : "todo",
  agentId: String(r.agent_id),
  createdBy: String(r.created_by),
  result: String(r.result),
  priority: Number(r.priority),
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
  finishedAt: r.finished_at === null ? null : Number(r.finished_at),
  issue: Number(r.issue ?? 0),
  url: String(r.url ?? ""),
  pr: Number(r.pr ?? 0),
  prUrl: String(r.pr_url ?? ""),
  review: r.review === "approved" || r.review === "changes" ? r.review : "",
  reviewedHead: String(r.reviewed_head ?? ""),
})

const toRun = (r: Row): Run => ({
  id: String(r.id),
  agentId: String(r.agent_id),
  status: r.status === "running" || r.status === "done" || r.status === "stopped" ? r.status : "failed",
  model: String(r.model),
  startedAt: Number(r.started_at),
  finishedAt: r.finished_at === null ? null : Number(r.finished_at),
  cost: Number(r.cost),
  tokensIn: Number(r.tokens_in),
  tokensOut: Number(r.tokens_out),
  reply: String(r.reply),
  error: String(r.error),
  notes: String(r.notes ?? ""),
  mark: String(r.mark ?? ""),
})

// Short, readable ids; agent ids also become OpenCode session ids (`ses_loop_<id>`).
const newId = () => randomUUID().replaceAll("-", "").slice(0, 12)

export type Claim = { projectId: string; key: string; agentId: string; task: string; createdAt: number }

// A claim older than this no longer blocks anyone: its agent likely moved on without saying so.
const CLAIM_TTL_MS = 24 * 60 * 60_000

// Who changed a ticket: "loop" for Loop and its agents, "github" for the GitHub sync (so it isn't sent back).
export type ItemChange = { kind: "created" | "updated" | "deleted"; item: Item; before?: Item; by: string; source: "loop" | "github" }
const itemListeners: ((change: ItemChange) => void)[] = []

export const Store = {
  onItemChange: (listener: (change: ItemChange) => void) => itemListeners.push(listener),

  claims: (projectId: string): Claim[] =>
    db
      .prepare("SELECT * FROM claim WHERE project_id = ? AND created_at > ? ORDER BY created_at")
      .all(projectId, Date.now() - CLAIM_TTL_MS)
      .map((r) => ({ projectId: String(r.project_id), key: String(r.key), agentId: String(r.agent_id), task: String(r.task), createdAt: Number(r.created_at) })),

  // Claims `key` for `agentId`, replacing the agent's earlier claims. Returns the current holder
  // instead when another agent holds a live claim on the same key. Node's sqlite is synchronous,
  // so two requests can't interleave between the check and the write.
  claim: (projectId: string, agentId: string, key: string, task: string) => {
    const held = db
      .prepare("SELECT * FROM claim WHERE project_id = ? AND key = ? AND agent_id != ? AND created_at > ?")
      .get(projectId, key, agentId, Date.now() - CLAIM_TTL_MS)
    if (held) return { ok: false as const, heldBy: String(held.agent_id), task: String(held.task) }
    db.prepare("DELETE FROM claim WHERE agent_id = ? OR (project_id = ? AND key = ?)").run(agentId, projectId, key)
    db.prepare("INSERT INTO claim (project_id, key, agent_id, task, created_at) VALUES (?, ?, ?, ?, ?)").run(projectId, key, agentId, task, Date.now())
    return { ok: true as const }
  },

  // Run figures for the dashboard over the last `days`: totals, per agent, per model and per day
  // (local dates). Durations count finished runs only.
  metrics: (projectId: string | undefined, days: number) => {
    const since = Date.now() - days * 24 * 60 * 60_000
    const where = `run.started_at >= ?${projectId ? " AND agent.project_id = ?" : ""}`
    const args: (string | number)[] = projectId ? [since, projectId] : [since]
    const figures = `count(*) AS runs,
      sum(run.status = 'done') AS done, sum(run.status = 'failed') AS failed, sum(run.status = 'stopped') AS stopped,
      sum(run.status = 'running') AS running, coalesce(sum(run.cost), 0) AS cost,
      coalesce(sum(run.tokens_in), 0) AS tokens_in, coalesce(sum(run.tokens_out), 0) AS tokens_out,
      avg(CASE WHEN run.finished_at IS NOT NULL THEN run.finished_at - run.started_at END) AS avg_ms`
    const from = "FROM run JOIN agent ON agent.id = run.agent_id"
    const shape = (r: Record<string, unknown>) => ({
      runs: Number(r.runs), done: Number(r.done ?? 0), failed: Number(r.failed ?? 0), stopped: Number(r.stopped ?? 0),
      running: Number(r.running ?? 0), cost: Number(r.cost), tokensIn: Number(r.tokens_in), tokensOut: Number(r.tokens_out),
      avgSeconds: r.avg_ms === null ? null : Math.round(Number(r.avg_ms) / 1000),
    })
    return {
      days,
      totals: shape(db.prepare(`SELECT ${figures} ${from} WHERE ${where}`).get(...args) ?? { runs: 0, cost: 0, tokens_in: 0, tokens_out: 0, avg_ms: null }),
      agents: db.prepare(`SELECT agent.id AS id, agent.name AS name, agent.role AS role, ${figures} ${from} WHERE ${where} GROUP BY agent.id ORDER BY cost DESC`).all(...args)
        .map((r) => ({ id: String(r.id), name: String(r.name), role: String(r.role), ...shape(r) })),
      models: db.prepare(`SELECT CASE WHEN run.model = '' THEN '(OpenCode default)' ELSE run.model END AS model, ${figures} ${from} WHERE ${where} GROUP BY 1 ORDER BY cost DESC`).all(...args)
        .map((r) => ({ model: String(r.model), ...shape(r) })),
      daily: db.prepare(`SELECT date(run.started_at / 1000, 'unixepoch', 'localtime') AS day, ${figures} ${from} WHERE ${where} GROUP BY 1 ORDER BY 1`).all(...args)
        .map((r) => ({ day: String(r.day), ...shape(r) })),
    }
  },

  releaseClaims: (agentId: string) => db.prepare("DELETE FROM claim WHERE agent_id = ?").run(agentId),

  // Settings whose key starts with `prefix`, with non-empty values.
  settings: (prefix: string) =>
    db.prepare("SELECT key, value FROM setting WHERE key LIKE ? AND value != ''").all(`${prefix}%`).map((r) => ({ key: String(r.key), value: String(r.value) })),

  setting: (key: string) => {
    const row = db.prepare("SELECT value FROM setting WHERE key = ?").get(key)
    return row ? String(row.value) : undefined
  },

  setSetting: (key: string, value: string) =>
    db.prepare("INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, value),

  projects: () => db.prepare("SELECT * FROM project ORDER BY created_at").all().map(toProject),

  project: (idOrName: string) => {
    const row = db.prepare("SELECT * FROM project WHERE id = ? OR name = ?").get(idOrName, idOrName)
    return row ? toProject(row) : undefined
  },

  createProject: (input: Omit<Project, "id" | "createdAt">) => {
    const project = { ...input, id: newId(), createdAt: Date.now() }
    db.prepare(
      "INSERT INTO project (id, name, description, github, repo, base_branch, context_files, roles_dir, default_model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      project.id,
      project.name,
      project.description,
      project.github,
      project.repo,
      project.baseBranch,
      JSON.stringify(project.contextFiles),
      project.rolesDir,
      project.defaultModel,
      project.createdAt,
    )
    Store.createTeam({ projectId: project.id, name: "core", mission: "", budget: 0 })
    return project
  },

  updateProject: (id: string, patch: Partial<Omit<Project, "id" | "createdAt">>) => {
    const current = Store.project(id)
    if (!current) return undefined
    const next = { ...current, ...patch }
    db.prepare(
      "UPDATE project SET name = ?, description = ?, github = ?, pull_requests = ?, merge_policy = ?, quiet_runs = ?, repo = ?, base_branch = ?, context_files = ?, roles_dir = ?, default_model = ? WHERE id = ?",
    ).run(
      next.name,
      next.description,
      next.github,
      next.pullRequests ? 1 : 0,
      next.mergePolicy,
      next.quietRuns ? 1 : 0,
      next.repo,
      next.baseBranch,
      JSON.stringify(next.contextFiles),
      next.rolesDir,
      next.defaultModel,
      id,
    )
    return next
  },

  deleteProject: (id: string) => db.prepare("DELETE FROM project WHERE id = ?").run(id),

  agents: (projectId?: string) =>
    (projectId
      ? db.prepare("SELECT * FROM agent WHERE project_id = ? ORDER BY created_at, name").all(projectId)
      : db.prepare("SELECT * FROM agent ORDER BY created_at, name").all()
    ).map(toAgent),

  agent: (idOrName: string) => {
    const row = db.prepare("SELECT * FROM agent WHERE id = ? OR name = ? ORDER BY created_at LIMIT 1").get(idOrName, idOrName)
    return row ? toAgent(row) : undefined
  },

  createAgent: (input: Omit<Agent, "id" | "createdAt">) => {
    const agent = { ...input, id: newId(), createdAt: Date.now() }
    db.prepare(
      "INSERT INTO agent (id, project_id, name, role, role_file, task, inputs, output, interval_minutes, model, workspace, repo, enabled, sync_before_run, permissions, trigger_after, team_id, item_mode, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      agent.id,
      agent.projectId,
      agent.name,
      agent.role,
      agent.roleFile,
      agent.task,
      JSON.stringify(agent.inputs),
      agent.output,
      agent.intervalMinutes,
      agent.model,
      agent.workspace,
      agent.repo,
      agent.enabled ? 1 : 0,
      agent.syncBeforeRun ? 1 : 0,
      agent.permissions,
      JSON.stringify(agent.triggerAfter),
      agent.teamId,
      agent.itemMode,
      agent.createdAt,
    )
    return agent
  },

  updateAgent: (id: string, patch: Partial<Omit<Agent, "id" | "projectId" | "createdAt">>) => {
    const current = Store.agent(id)
    if (!current) return undefined
    const next = { ...current, ...patch }
    db.prepare(
      "UPDATE agent SET name = ?, role = ?, role_file = ?, task = ?, inputs = ?, output = ?, interval_minutes = ?, model = ?, workspace = ?, repo = ?, enabled = ?, sync_before_run = ?, permissions = ?, trigger_after = ?, team_id = ?, item_mode = ? WHERE id = ?",
    ).run(
      next.name,
      next.role,
      next.roleFile,
      next.task,
      JSON.stringify(next.inputs),
      next.output,
      next.intervalMinutes,
      next.model,
      next.workspace,
      next.repo,
      next.enabled ? 1 : 0,
      next.syncBeforeRun ? 1 : 0,
      next.permissions,
      JSON.stringify(next.triggerAfter),
      next.teamId,
      next.itemMode,
      current.id,
    )
    return next
  },

  deleteAgent: (id: string) => db.prepare("DELETE FROM agent WHERE id = ?").run(id),

  runs: (agentId: string, limit = 20) =>
    db.prepare("SELECT * FROM run WHERE agent_id = ? ORDER BY started_at DESC LIMIT ?").all(agentId, limit).map(toRun),

  run: (id: string) => {
    const row = db.prepare("SELECT * FROM run WHERE id = ?").get(id)
    return row ? toRun(row) : undefined
  },

  lastRun: (agentId: string) => Store.runs(agentId, 1)[0],

  runningCount: () => Number(db.prepare("SELECT count(*) AS n FROM run WHERE status = 'running'").get()?.n ?? 0),

  startRun: (agentId: string, model: string, mark = "") => {
    const run = { id: newId(), agentId, model, startedAt: Date.now() }
    db.prepare("INSERT INTO run (id, agent_id, status, model, started_at, mark) VALUES (?, ?, 'running', ?, ?, ?)").run(
      run.id,
      agentId,
      model,
      run.startedAt,
      mark,
    )
    return run
  },

  lastDoneRun: (agentId: string) => {
    const row = db.prepare("SELECT * FROM run WHERE agent_id = ? AND status = 'done' ORDER BY started_at DESC LIMIT 1").get(agentId)
    return row ? toRun(row) : undefined
  },

  // What a team's agents spent since `since` (ms), finished runs only: a run's cost is known when it ends.
  teamSpend: (teamId: string, since: number) =>
    Number(db.prepare("SELECT coalesce(sum(run.cost), 0) AS c FROM run JOIN agent ON agent.id = run.agent_id WHERE agent.team_id = ? AND run.started_at >= ?").get(teamId, since)?.c ?? 0),

  // When anyone but this agent last changed a ticket of the project, for Budget.mark.
  lastTicketChange: (projectId: string, agentId: string) =>
    Number(db.prepare("SELECT coalesce(max(at), 0) AS t FROM item_event WHERE project_id = ? AND agent_id != ?").get(projectId, agentId)?.t ?? 0),

  finishRun: (id: string, result: Pick<Run, "status" | "cost" | "tokensIn" | "tokensOut" | "reply" | "error" | "notes">) =>
    db
      .prepare(
        "UPDATE run SET status = ?, finished_at = ?, cost = ?, tokens_in = ?, tokens_out = ?, reply = ?, error = ?, notes = ? WHERE id = ?",
      )
      .run(result.status, Date.now(), result.cost, result.tokensIn, result.tokensOut, result.reply, result.error, result.notes, id),

  // Runs still marked running belong to a Loop process that died; their OpenCode child is gone too.
  failOrphanedRuns: () =>
    db
      .prepare("UPDATE run SET status = 'failed', finished_at = ?, error = 'Loop stopped during this run' WHERE status = 'running'")
      .run(Date.now()),
  teams: (projectId?: string) =>
    (projectId
      ? db.prepare("SELECT * FROM team WHERE project_id = ? ORDER BY created_at").all(projectId)
      : db.prepare("SELECT * FROM team ORDER BY created_at").all()
    ).map(toTeam),

  team: (id: string) => {
    const row = db.prepare("SELECT * FROM team WHERE id = ?").get(id)
    return row ? toTeam(row) : undefined
  },

  createTeam: (input: Omit<Team, "id" | "createdAt">) => {
    const team = { ...input, id: newId(), createdAt: Date.now() }
    db.prepare("INSERT INTO team (id, project_id, name, mission, budget, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(team.id, team.projectId, team.name, team.mission, team.budget, team.createdAt)
    return team
  },

  updateTeam: (id: string, patch: Partial<Pick<Team, "name" | "mission" | "budget">>) => {
    const current = Store.team(id)
    if (!current) return undefined
    const next = { ...current, ...patch }
    db.prepare("UPDATE team SET name = ?, mission = ?, budget = ? WHERE id = ?").run(next.name, next.mission, next.budget, id)
    return next
  },

  // The team's own items become anyone's; its agents must be deleted first.
  deleteTeam: (id: string) => {
    db.prepare("UPDATE item SET team_id = '' WHERE team_id = ?").run(id)
    db.prepare("DELETE FROM team WHERE id = ?").run(id)
  },

  items: (projectId: string) =>
    db.prepare("SELECT * FROM item WHERE project_id = ? ORDER BY priority, created_at").all(projectId).map(toItem),

  item: (id: string) => {
    const row = db.prepare("SELECT * FROM item WHERE id = ?").get(id)
    return row ? toItem(row) : undefined
  },

  createItem: (input: Pick<Item, "projectId" | "title"> & Partial<Pick<Item, "teamId" | "detail" | "createdBy" | "priority" | "status" | "issue" | "url">>, source: "loop" | "github" = "loop") => {
    const now = Date.now()
    const last = db.prepare("SELECT max(priority) AS p FROM item WHERE project_id = ?").get(input.projectId)?.p
    const item: Item = {
      id: newId(), projectId: input.projectId, teamId: input.teamId ?? "", title: input.title, detail: input.detail ?? "",
      status: input.status ?? "todo", agentId: "", createdBy: input.createdBy ?? "user", result: "",
      priority: input.priority ?? (last === null || last === undefined ? 0 : Number(last) + 1),
      createdAt: now, updatedAt: now, finishedAt: input.status === "done" ? now : null, issue: input.issue ?? 0, url: input.url ?? "", pr: 0, prUrl: "", review: "", reviewedHead: "",
    }
    db.prepare(
      "INSERT INTO item (id, project_id, team_id, title, detail, status, agent_id, created_by, result, priority, created_at, updated_at, finished_at, issue, url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(item.id, item.projectId, item.teamId, item.title, item.detail, item.status, item.agentId, item.createdBy, item.result, item.priority, now, now, item.finishedAt, item.issue, item.url)
    db.prepare("INSERT INTO item_event (item_id, project_id, at, agent_id, status, note) VALUES (?, ?, ?, ?, 'todo', 'added')").run(item.id, item.projectId, now, item.createdBy)
    for (const listener of itemListeners) listener({ kind: "created", item, by: item.createdBy, source })
    return item
  },

  // Changes an item and records what happened in its history. Moving to "todo" unassigns it.
  updateItem: (id: string, patch: Partial<Pick<Item, "title" | "detail" | "teamId" | "status" | "agentId" | "result" | "priority" | "issue" | "url" | "pr" | "prUrl" | "review" | "reviewedHead">>, by = "user", source: "loop" | "github" = "loop") => {
    const current = Store.item(id)
    if (!current) return undefined
    // Fields a caller passes as undefined keep their current value.
    const given = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined))
    const next = { ...current, ...given, updatedAt: Date.now() }
    // Moving a ticket to to-do frees it; a to-do ticket can still be kept for one agent (a tech lead's Assign).
    if (given.status === "todo") next.agentId = ""
    next.finishedAt = next.status === "done" ? (current.finishedAt ?? next.updatedAt) : null
    db.prepare("UPDATE item SET title = ?, detail = ?, team_id = ?, status = ?, agent_id = ?, result = ?, priority = ?, updated_at = ?, finished_at = ?, issue = ?, url = ?, pr = ?, pr_url = ?, review = ?, reviewed_head = ? WHERE id = ?")
      .run(next.title, next.detail, next.teamId, next.status, next.agentId, next.result, next.priority, next.updatedAt, next.finishedAt, next.issue, next.url, next.pr, next.prUrl, next.review, next.reviewedHead, id)
    if (given.status !== undefined && (given.status !== current.status || given.result))
      db.prepare("INSERT INTO item_event (item_id, project_id, at, agent_id, status, note) VALUES (?, ?, ?, ?, ?, ?)").run(id, next.projectId, next.updatedAt, by, next.status, patch.result ?? "")
    for (const listener of itemListeners) listener({ kind: "updated", item: next, before: current, by, source })
    return next
  },

  deleteItem: (id: string, source: "loop" | "github" = "loop") => {
    const item = Store.item(id)
    db.prepare("DELETE FROM item WHERE id = ?").run(id)
    if (item) for (const listener of itemListeners) listener({ kind: "deleted", item, by: "user", source })
  },

  itemByIssue: (projectId: string, issue: number) => {
    const row = db.prepare("SELECT * FROM item WHERE project_id = ? AND issue = ?").get(projectId, issue)
    return row ? toItem(row) : undefined
  },

  // The item an agent works on this run: the one it already has in progress, else the first open item for its
  // team (or for any team), which becomes its. Synchronous, so two agents starting together get different items.
  takeItem: (agent: Agent) => {
    const next = Store.ticketFor(agent)
    if (!next || (next.agentId === agent.id && next.status === "doing")) return next
    return Store.updateItem(next.id, { status: "doing", agentId: agent.id }, agent.id)
  },

  // The ticket takeItem would give the agent, without taking it; `skip` leaves out tickets already promised to
  // agents starting in the same scheduler tick.
  ticketFor: (agent: Agent, skip: Set<string> = new Set()) => {
    const mine = db.prepare("SELECT * FROM item WHERE agent_id = ? AND status = 'doing' ORDER BY updated_at LIMIT 1").get(agent.id)
    if (mine) return toItem(mine)
    // An in-progress ticket nobody holds (imported from GitHub with loop:doing) can be taken like a to-do.
    const next = db
      // A to-do ticket kept for another agent (a tech lead's Assign) waits for that agent while it is enabled.
      .prepare("SELECT * FROM item WHERE project_id = ? AND (status = 'todo' OR (status = 'doing' AND agent_id = '')) AND (team_id = '' OR team_id = ?) AND (agent_id = '' OR agent_id = ? OR agent_id NOT IN (SELECT id FROM agent WHERE enabled = 1)) ORDER BY agent_id = ? DESC, team_id = '' , priority, created_at LIMIT ?")
      .all(agent.projectId, agent.teamId, agent.id, agent.id, skip.size + 1)
      .find((row) => !skip.has(String(row.id)))
    return next ? toItem(next) : undefined
  },

  itemEvents: (projectId: string, limit = 50) =>
    db.prepare("SELECT * FROM item_event WHERE project_id = ? ORDER BY at DESC LIMIT ?").all(projectId, limit).map(
      (r): ItemEvent & { title: string } => ({
        itemId: String(r.item_id), at: Number(r.at), agentId: String(r.agent_id),
        status: statuses.includes(r.status as ItemStatus) ? (r.status as ItemStatus) : "todo", note: String(r.note),
        title: String(db.prepare("SELECT title FROM item WHERE id = ?").get(String(r.item_id))?.title ?? ""),
      }),
    ),

  // Board counts and how many items were finished per local day over the last `days`, for a project or one team.
  progress: (projectId: string, teamId: string | undefined, days: number) => {
    const scope = teamId ? " AND team_id = ?" : ""
    const args: string[] = teamId ? [projectId, teamId] : [projectId]
    const counts = Object.fromEntries(statuses.map((status) => [status, 0])) as Record<ItemStatus, number>
    for (const r of db.prepare(`SELECT status, count(*) AS n FROM item WHERE project_id = ?${scope} GROUP BY status`).all(...args))
      counts[String(r.status) as ItemStatus] = Number(r.n)
    const since = Date.now() - days * 24 * 60 * 60_000
    const finished = db
      .prepare(`SELECT date(finished_at / 1000, 'unixepoch', 'localtime') AS day, count(*) AS n FROM item WHERE project_id = ?${scope} AND finished_at >= ? GROUP BY 1 ORDER BY 1`)
      .all(...args, since)
      .map((r) => ({ day: String(r.day), done: Number(r.n) }))
    return { counts, total: statuses.reduce((sum, s) => sum + counts[s], 0), finished }
  },
}

// Every project has at least one team, and every agent is in one: projects and agents from before teams
// existed join a team named "core".
for (const project of Store.projects()) {
  const team = Store.teams(project.id)[0] ?? Store.createTeam({ projectId: project.id, name: "core", mission: "", budget: 0 })
  db.prepare("UPDATE agent SET team_id = ? WHERE project_id = ? AND team_id NOT IN (SELECT id FROM team WHERE project_id = ?)").run(team.id, project.id, project.id)
}
