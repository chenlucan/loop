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
  createdAt: number
}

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

type Row = Record<string, unknown>

const toProject = (r: Row): Project => ({
  id: String(r.id),
  name: String(r.name),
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
  createdAt: Number(r.created_at),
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
})

// Short, readable ids; agent ids also become OpenCode session ids (`ses_loop_<id>`).
const newId = () => randomUUID().replaceAll("-", "").slice(0, 12)

export type Claim = { projectId: string; key: string; agentId: string; task: string; createdAt: number }

// A claim older than this no longer blocks anyone: its agent likely moved on without saying so.
const CLAIM_TTL_MS = 24 * 60 * 60_000

export const Store = {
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
      "INSERT INTO project (id, name, repo, base_branch, context_files, roles_dir, default_model, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      project.id,
      project.name,
      project.repo,
      project.baseBranch,
      JSON.stringify(project.contextFiles),
      project.rolesDir,
      project.defaultModel,
      project.createdAt,
    )
    return project
  },

  updateProject: (id: string, patch: Partial<Omit<Project, "id" | "createdAt">>) => {
    const current = Store.project(id)
    if (!current) return undefined
    const next = { ...current, ...patch }
    db.prepare(
      "UPDATE project SET name = ?, repo = ?, base_branch = ?, context_files = ?, roles_dir = ?, default_model = ? WHERE id = ?",
    ).run(
      next.name,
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
      "INSERT INTO agent (id, project_id, name, role, role_file, task, inputs, output, interval_minutes, model, workspace, repo, enabled, sync_before_run, permissions, trigger_after, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
      agent.createdAt,
    )
    return agent
  },

  updateAgent: (id: string, patch: Partial<Omit<Agent, "id" | "projectId" | "createdAt">>) => {
    const current = Store.agent(id)
    if (!current) return undefined
    const next = { ...current, ...patch }
    db.prepare(
      "UPDATE agent SET name = ?, role = ?, role_file = ?, task = ?, inputs = ?, output = ?, interval_minutes = ?, model = ?, workspace = ?, repo = ?, enabled = ?, sync_before_run = ?, permissions = ?, trigger_after = ? WHERE id = ?",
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

  startRun: (agentId: string, model: string) => {
    const run = { id: newId(), agentId, model, startedAt: Date.now() }
    db.prepare("INSERT INTO run (id, agent_id, status, model, started_at) VALUES (?, ?, 'running', ?, ?)").run(
      run.id,
      agentId,
      model,
      run.startedAt,
    )
    return run
  },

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
}
