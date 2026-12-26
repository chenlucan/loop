import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { home, Store, type Agent } from "./store.ts"
import { Loop } from "./loop.ts"
import { Runner, running } from "./runner.ts"
import { Roles } from "./roles.ts"
import { Thread } from "./thread.ts"
import { Scheduler } from "./scheduler.ts"
import { Budget } from "./budget.ts"
import { GitHub } from "./github.ts"

const ui = new URL("./ui.html", import.meta.url)

type Route = (input: { params: string[]; body: Record<string, unknown>; url: URL }) => unknown

// Method + path pattern → handler. Path params are the regex groups.
const routes: [string, RegExp, Route][] = [
  ["GET", /^\/api\/state$/, () => ({
    projects: Store.projects().map((project) => ({
      ...project,
      git: Loop.isGit(project.repo),
      githubRemote: githubRemote(project.repo),
      githubSync: project.github ? GitHub.status(project.id) : null,
      // Purpose-file entries that match nothing in the folder yet: shown on the project page, not refused.
      missingFiles: project.contextFiles.filter((file) => !Runner.findsFiles(project.repo, file)),
      board: Store.progress(project.id, undefined, 7).counts,
      teams: Store.teams(project.id).map((team) => ({ ...team, board: Store.progress(project.id, team.id, 7).counts, status: Loop.teamHealth(project.id, team.id) })),
      agents: Store.agents(project.id).map(Loop.view),
    })),
    running: running.size,
    // Providers paused after credit or rate-limit errors, with the agents that wait for them.
    pauses: Budget.pauses().map((pause) => ({
      ...pause,
      agents: Store.projects().flatMap((project) => Store.agents(project.id).filter((agent) => agent.enabled && Budget.provider(project, agent) === pause.provider).map((agent) => agent.name)),
    })),
    scheduler: { available: schedulerAvailable, enabled: schedulerAvailable && Scheduler.enabled() },
  })],
  ["PUT", /^\/api\/scheduler$/, ({ body }) => {
    if (!schedulerAvailable) throw new Error("This Loop server was started without a scheduler")
    Scheduler.setEnabled(body.enabled === true)
    return { enabled: Scheduler.enabled() }
  }],
  ["GET", /^\/api\/models$/, () => Loop.models()],
  // The roles offered in the pickers, with their default permissions, ticket mode and interval.
  ["GET", /^\/api\/roles$/, () => Roles.catalog],
  // Teams the New team dialog can start from.
  ["GET", /^\/api\/templates$/, () => Roles.teamTemplates],
  // Dashboard figures: `?project=<id>` (default all) and `?days=<n>` (default 7, at most 365).
  ["GET", /^\/api\/metrics$/, ({ url }) =>
    Store.metrics(url.searchParams.get("project") || undefined, Math.min(365, Math.max(1, Number(url.searchParams.get("days")) || 7)))],
  // Work claims. Agents call POST themselves (the prompt gives them the command); 409 means another
  // agent holds the key, so pick other work.
  ["GET", /^\/api\/projects\/([\w]+)\/claims$/, ({ params }) => Store.claims(params[0])],
  ["POST", /^\/api\/claims$/, ({ body }) => {
    const agent = Store.agent(str(body.agent)) ?? notFound()
    const key = str(body.key).toLowerCase()
    if (!key) throw new Error("key is required: the file, ticket or topic you will work on")
    const result = Store.claim(agent.projectId, agent.id, key, str(body.task) || key)
    if (result.ok) return { ok: true, key }
    const holder = Store.agent(result.heldBy)
    throw new ClaimConflict(`${holder ? Runner.label(holder) : result.heldBy} already claimed "${key}" (${result.task}). Pick other work.`)
  }],
  ["POST", /^\/api\/projects$/, ({ body }) =>
    Loop.createProject({
      name: str(body.name) || undefined,
      description: str(body.description),
      repo: str(body.repo),
      baseBranch: str(body.baseBranch),
      contextFiles: list(body.contextFiles),
      rolesDir: str(body.rolesDir),
      defaultModel: str(body.defaultModel),
    })],
  ["PATCH", /^\/api\/projects\/([\w]+)$/, ({ params, body }) =>
    Loop.updateProject(params[0], {
      ...(body.description !== undefined && { description: str(body.description) }),
      ...(body.contextFiles !== undefined && { contextFiles: list(body.contextFiles) }),
      ...(body.defaultModel !== undefined && { defaultModel: str(body.defaultModel) }),
      ...(body.baseBranch !== undefined && { baseBranch: str(body.baseBranch) }),
      ...(body.pullRequests !== undefined && { pullRequests: body.pullRequests === true }),
      ...(body.mergePolicy !== undefined && { mergePolicy: body.mergePolicy === "agents" ? ("agents" as const) : ("person" as const) }),
      ...(body.quietRuns !== undefined && { quietRuns: body.quietRuns === true }),
    })],
  // Tickets as GitHub issues: where they would go and as whom, and connecting or disconnecting.
  ["GET", /^\/api\/projects\/([\w]+)\/github$/, async ({ params }) => {
    const project = Store.project(params[0]) ?? notFound()
    return { remote: GitHub.remote(project.repo), connected: project.github, account: await GitHub.account() }
  }],
  ["POST", /^\/api\/projects\/([\w]+)\/github$/, async ({ params, body }) => {
    const project = Store.project(params[0]) ?? notFound()
    if (body.enabled === false) return GitHub.disconnect(project)
    return GitHub.connect(project)
  }],
  // Progress for the dashboards: `?project=<id>` and `?team=<id>` narrow it (default: the whole Loop).
  ["GET", /^\/api\/progress$/, ({ url }) =>
    Loop.progress({ projectId: url.searchParams.get("project") || undefined, teamId: url.searchParams.get("team") || undefined }, Math.min(365, Math.max(1, Number(url.searchParams.get("days")) || 7)))],
  ["GET", /^\/api\/projects\/([\w]+)\/board$/, ({ params }) => Loop.board(params[0])],
  // Adds work to the board: `items` is a list, or text with one item per line ("title :: detail").
  ["POST", /^\/api\/projects\/([\w]+)\/items$/, ({ params, body }) =>
    Loop.addItems(params[0], { teamId: str(body.teamId), items: lines(body.items ?? body.title) })],
  ["PATCH", /^\/api\/items\/([\w]+)$/, ({ params, body }) =>
    Loop.updateItem(params[0], {
      ...(body.title !== undefined && { title: str(body.title) }),
      ...(body.detail !== undefined && { detail: str(body.detail) }),
      ...(body.teamId !== undefined && { teamId: str(body.teamId) }),
      ...(body.status !== undefined && { status: str(body.status) }),
      ...(body.result !== undefined && { result: str(body.result) }),
      ...(body.priority !== undefined && { priority: Number(body.priority) || 0 }),
    })],
  ["DELETE", /^\/api\/items\/([\w]+)$/, ({ params }) => (Store.deleteItem(params[0]), { ok: true })],
  // Launches a team: `members` is a list of { role, count, intervalMinutes, model, permissions, task }.
  ["POST", /^\/api\/projects\/([\w]+)\/teams$/, ({ params, body }) =>
    Loop.createTeam(params[0], {
      name: str(body.name),
      mission: str(body.mission),
      budget: Number(body.budget ?? 0),
      members: (Array.isArray(body.members) ? body.members : []).map((member: Record<string, unknown>) => ({
        role: str(member.role),
        count: Number(member.count ?? 1),
        ...agentFields(member),
      })),
      items: lines(body.items),
    })],
  ["PATCH", /^\/api\/teams\/([\w]+)$/, ({ params, body }) =>
    Loop.updateTeam(params[0], {
      ...(body.name !== undefined && { name: str(body.name) }),
      ...(body.mission !== undefined && { mission: str(body.mission) }),
      ...(body.budget !== undefined && { budget: Number(body.budget) }),
    })],
  // A provider paused after a credit or rate-limit error starts again.
  ["POST", /^\/api\/providers\/([\w.-]+)\/resume$/, ({ params }) => (Budget.resume(params[0]), { ok: true })],
  ["POST", /^\/api\/teams\/([\w]+)\/(pause|resume)$/, ({ params }) => Loop.setTeamEnabled(params[0], params[1] === "resume")],
  ["DELETE", /^\/api\/teams\/([\w]+)$/, ({ params }) => Loop.deleteTeam(params[0])],
  ["DELETE", /^\/api\/projects\/([\w]+)$/, ({ params }) => Loop.deleteProject(params[0])],
  ["POST", /^\/api\/projects\/([\w]+)\/agents$/, ({ params, body }) =>
    Loop.addAgents(params[0], {
      role: str(body.role),
      count: Number(body.count ?? 1),
      ...agentFields(body),
      ...(body.teamId !== undefined && { teamId: str(body.teamId) }),
    })],
  ["GET", /^\/api\/agents\/([\w]+)$/, ({ params }) => {
    const agent = Store.agent(params[0]) ?? notFound()
    const project = Store.project(agent.projectId)!
    return {
      ...Loop.view(agent),
      runs: Store.runs(agent.id, 30),
      roleText: Roles.read(agent.repo, agent.roleFile),
      workspacePath: Runner.workspace(project, agent),
      sessionID: Runner.sessionID(agent),
    }
  }],
  // Saves the agent's role file. Other agents with the same role file see the change on their next run.
  ["PUT", /^\/api\/agents\/([\w]+)\/role$/, ({ params, body }) => {
    const agent = Store.agent(params[0]) ?? notFound()
    if (typeof body.text !== "string") throw new Error("text is required")
    Roles.write(agent.repo, agent.roleFile, body.text)
    return { ok: true, sharedWith: Store.agents(agent.projectId).filter((other) => other.roleFile === agent.roleFile).length }
  }],
  ["PATCH", /^\/api\/agents\/([\w]+)$/, ({ params, body }) => {
    const fields = agentFields(body)
    const current = Store.agent(params[0]) ?? notFound()
    if (fields.teamId && !Store.teams(current.projectId).some((team) => team.id === fields.teamId)) throw new Error("That team is not in this agent's project")
    const agent = Store.updateAgent(params[0], fields) ?? notFound()
    Runner.refreshAgentConfig(agent)
    return agent
  }],
  ["DELETE", /^\/api\/agents\/([\w]+)$/, ({ params }) => Loop.deleteAgent(params[0])],
  ["POST", /^\/api\/agents\/([\w]+)\/run$/, ({ params }) => {
    const agent = Store.agent(params[0]) ?? notFound()
    if (running.has(agent.id)) throw new Error(`${agent.name} is already running`)
    Runner.run(agent).catch((error) => console.error(`[loop] ${agent.name}:`, error))
    return { started: true }
  }],
  ["GET", /^\/api\/agents\/([\w]+)\/thread$/, ({ params }) => Thread.read(params[0])],
  ["POST", /^\/api\/agents\/([\w]+)\/message$/, ({ params, body }) => Thread.send(params[0], str(body.text))],
  ["POST", /^\/api\/agents\/([\w]+)\/stop$/, ({ params }) => Runner.stop(params[0])],
  ["POST", /^\/api\/agents\/([\w]+)\/sync$/, ({ params }) => Loop.syncFromBase(params[0])],
  ["GET", /^\/api\/agents\/([\w]+)\/changes$/, ({ params }) => Loop.changes(params[0])],
  ["POST", /^\/api\/agents\/([\w]+)\/merge$/, ({ params }) => Loop.mergeToBase(params[0])],
  ["GET", /^\/api\/agents\/([\w]+)\/output$/, ({ params }) => ({ text: Loop.output(params[0]) ?? notFound() })],
  ["GET", /^\/api\/runs\/([\w]+)\/log$/, ({ params }) => {
    const file = path.join(home, "runs", `${params[0]}.jsonl`)
    return { text: existsSync(file) ? readFileSync(file, "utf8") : "" }
  }],
]

let schedulerAvailable = false

export function serve(port: number, options: { scheduler: boolean }) {
  schedulerAvailable = options.scheduler
  Runner.serverPort = port
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost")
    if (req.method === "GET" && !url.pathname.startsWith("/api/")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(readFileSync(ui))
      return
    }
    const match = routes
      .map(([method, pattern, handler]) => ({ method, handler, found: url.pathname.match(pattern) }))
      .find((route) => route.method === req.method && route.found)
    if (!match?.found) return send(res, 404, { error: "Not found" })
    try {
      const body = req.method === "GET" ? {} : await readBody(req)
      send(res, 200, await match.handler({ params: match.found.slice(1), body, url }))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      send(res, message === "Not found" ? 404 : error instanceof ClaimConflict ? 409 : 400, { error: message })
    }
  })
  server.listen(port, "127.0.0.1")
  GitHub.start()

  return server
}

function agentFields(body: Record<string, unknown>): Partial<Omit<Agent, "id" | "projectId" | "createdAt">> {
  return {
    ...(body.name !== undefined && { name: str(body.name) }),
    ...(body.role !== undefined && { role: str(body.role) }),
    ...(body.roleFile !== undefined && { roleFile: str(body.roleFile) }),
    ...(body.task !== undefined && { task: str(body.task) }),
    ...(body.inputs !== undefined && { inputs: list(body.inputs) }),
    ...(body.output !== undefined && { output: str(body.output) }),
    ...(body.intervalMinutes !== undefined && { intervalMinutes: Math.max(0, Number(body.intervalMinutes) || 0) }),
    ...(body.model !== undefined && { model: str(body.model) }),
    ...(body.workspace !== undefined && { workspace: body.workspace === "repo" ? ("repo" as const) : ("worktree" as const) }),
    ...(body.enabled !== undefined && { enabled: Boolean(body.enabled) }),
    ...(body.triggerAfter !== undefined && { triggerAfter: list(body.triggerAfter) }),
    // An empty value (the add dialog's "from the role") leaves the role default.
    ...(body.permissions !== undefined && body.permissions !== "" && { permissions: body.permissions === "readonly" || body.permissions === "full" ? body.permissions : ("builder" as const) }),
    // Forms send "on" for a ticked checkbox; JSON callers send booleans.
    ...(body.teamId !== undefined && body.teamId !== "" && { teamId: str(body.teamId) }),
    ...(body.itemMode !== undefined && body.itemMode !== "" && { itemMode: body.itemMode === "plan" ? ("plan" as const) : ("take" as const) }),
    ...(body.syncBeforeRun !== undefined && { syncBeforeRun: body.syncBeforeRun === true || body.syncBeforeRun === "on" || body.syncBeforeRun === "true" }),
  }
}

// A folder's GitHub repository, looked up once a minute at most (the state is polled every few seconds).
const remotes = new Map<string, { at: number; repo: string }>()
function githubRemote(folder: string) {
  const cached = remotes.get(folder)
  if (cached && Date.now() - cached.at < 60_000) return cached.repo
  const repo = GitHub.remote(folder)
  remotes.set(folder, { at: Date.now(), repo })
  return repo
}

const str = (value: unknown) => (typeof value === "string" ? value.trim() : "")

// Accepts an array, or a string with one entry per line (entries may contain commas).
const lines = (value: unknown) =>
  (Array.isArray(value) ? value.map((v) => (typeof v === "string" ? v : ticketLine(v as { title?: unknown; detail?: unknown }))) : str(value).split("\n")).map((line) => line.trim()).filter(Boolean)

// A ticket given as `{ title, detail }` becomes the "title :: detail" line Loop.addItems reads.
const ticketLine = (v: { title?: unknown; detail?: unknown }) => (v?.detail ? `${v.title ?? ""} :: ${String(v.detail).replace(/\n/g, " ")}` : String(v?.title ?? ""))

// Accepts an array or a comma/newline separated string.
const list = (value: unknown) =>
  (Array.isArray(value) ? value.map(String) : str(value).split(/[\n,]/)).map((item) => item.trim()).filter(Boolean)

class ClaimConflict extends Error {}

function notFound(): never {
  throw new Error("Not found")
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString("utf8")
  return text ? (JSON.parse(text) as Record<string, unknown>) : {}
}

function send(res: ServerResponse, status: number, value: unknown) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value ?? null))
}
