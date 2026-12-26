import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { Store, type Agent, type Item, type ItemStatus } from "./store.ts"
import { Roles } from "./roles.ts"
import { Runner, running } from "./runner.ts"
import { Scheduler } from "./scheduler.ts"
import { Budget } from "./budget.ts"

// Operations shared by the CLI and the HTTP API. Input arrives already parsed; this layer fills defaults and checks.
export const Loop = {
  createProject(input: { name?: string; description?: string; repo: string; baseBranch?: string; contextFiles?: string[]; rolesDir?: string; defaultModel?: string }) {
    const repo = path.resolve(input.repo)
    // Without a name, the project is named after its folder.
    const name = input.name || freeName(path.basename(repo))
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new Error("Project name may use letters, digits, '.', '_' and '-'")
    if (Store.project(name)) throw new Error(`Project ${name} already exists`)
    if (Store.projects().some((p) => p.repo === repo)) throw new Error(`${repo} is already a Loop project`)
    // A git repository is best (each agent gets its own branch); a plain folder works with agents sharing it.
    if (!existsSync(repo) || !statSync(repo).isDirectory()) throw new Error(`${repo} is not a folder`)
    const isGit = existsSync(path.join(repo, ".git"))
    return Store.createProject({
      name,
      github: "",
      pullRequests: false,
      mergePolicy: "person",
      quietRuns: true,
      description: input.description?.trim() ?? "",
      repo,
      baseBranch: isGit ? input.baseBranch || git(repo, "rev-parse", "--abbrev-ref", "HEAD") : "",
      contextFiles: input.contextFiles ?? [],
      rolesDir: input.rolesDir || "roles",
      defaultModel: input.defaultModel ?? "",
    })
  },

  // The name and repository stay as created: worktrees, branches and output folders are named after them.
  updateProject(id: string, patch: { description?: string; contextFiles?: string[]; baseBranch?: string; defaultModel?: string; pullRequests?: boolean; mergePolicy?: "person" | "agents"; quietRuns?: boolean }) {
    const project = Store.project(id)
    if (!project) throw new Error("Not found")
    if (patch.pullRequests && !project.github) throw new Error("Pull requests need the project's tickets to be GitHub issues first")
    if (patch.baseBranch !== undefined && Loop.isGit(project.repo)) {
      if (!patch.baseBranch) throw new Error("Base branch is required")
      try {
        git(project.repo, "rev-parse", "--verify", "--quiet", `refs/heads/${patch.baseBranch}`)
      } catch {
        throw new Error(`Branch ${patch.baseBranch} does not exist in ${project.repo}`)
      }
    }
    return Store.updateProject(id, { ...patch, ...(patch.description !== undefined ? { description: patch.description.trim() } : {}) })
  },

  // Whether a folder is a git repository, so its agents can each have a worktree and branch.
  isGit: (folder: string) => existsSync(path.join(folder, ".git")),

  // Deletes a project with its teams, agents and tickets, stopping their runs first. Agents' worktrees and branches
  // stay in the repository.
  deleteProject(id: string) {
    const project = Store.project(id)
    if (!project) throw new Error("Not found")
    stopRuns(Store.agents(project.id))
    Store.deleteProject(id)
    return { ok: true }
  },

  // Adds `count` agents of one role. Names are `<role>-<n>`, numbered after the role's existing agents.
  addAgents(
    projectId: string,
    input: Partial<Omit<Agent, "id" | "projectId" | "createdAt">> & { role: string; count?: number },
  ) {
    const project = Store.project(projectId)
    if (!project) throw new Error(`Project ${projectId} not found`)
    const teams = Store.teams(project.id)
    const teamId = input.teamId || teams[0]?.id || ""
    if (!teams.some((team) => team.id === teamId)) throw new Error(`Team ${input.teamId} is not in ${project.name}`)
    const permissions = input.permissions ?? Roles.defaultPermissions(input.role)
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input.role)) throw new Error("Role may use letters, digits, '.', '_' and '-'")
    const repo = input.repo ? path.resolve(input.repo) : project.repo
    const roleFile = input.roleFile || Roles.ensure(repo, project.rolesDir, input.role)
    const taken = new Set(Store.agents(project.id).map((agent) => agent.name))
    const count = Math.max(1, Math.min(input.count ?? 1, 200))
    const names = input.name && count === 1 ? [input.name] : nextNames(input.role, taken, count)
    return names.map((name) =>
      Store.createAgent({
        projectId: project.id,
        name,
        role: input.role,
        roleFile,
        task: input.task ?? "",
        inputs: input.inputs ?? [],
        output: input.output || `loop/out/${name}.md`,
        intervalMinutes: input.intervalMinutes ?? Roles.defaultEvery(input.role),
        model: input.model || project.defaultModel,
        workspace: Loop.isGit(repo) ? (input.workspace ?? "worktree") : "repo",
        repo,
        enabled: input.enabled ?? true,
        syncBeforeRun: input.syncBeforeRun ?? false,
        permissions,
        triggerAfter: input.triggerAfter ?? [],
        teamId,
        itemMode: input.itemMode ?? (permissions === "readonly" ? "plan" : Roles.defaultItemMode(input.role)),
      }),
    )
  },

  // Launches a team: the team, its agents (`count` of each role) and the work it starts with, in one call.
  createTeam(
    projectId: string,
    input: {
      name: string
      mission?: string
      budget?: number
      members?: (Partial<Omit<Agent, "id" | "projectId" | "createdAt" | "teamId">> & { role: string; count?: number })[]
      items?: (string | { title: string; detail?: string })[]
    },
  ) {
    const project = Store.project(projectId)
    if (!project) throw new Error(`Project ${projectId} not found`)
    const name = input.name.trim()
    if (!teamNameOk(name)) throw new Error("Team name needs 1 to 60 characters, without line breaks")
    if (Store.teams(project.id).some((team) => team.name.toLowerCase() === name.toLowerCase())) throw new Error(`${project.name} already has a team ${name}`)
    for (const member of input.members ?? []) if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(member.role)) throw new Error(`Role ${member.role} may use letters, digits, '.', '_' and '-'`)
    // The empty default team a new project starts with makes way for the first real one.
    const teams = Store.teams(project.id)
    const placeholder = teams.length === 1 && teams[0].name === "core" && !Store.agents(project.id).length && !Store.items(project.id).some((i) => i.teamId === teams[0].id) ? teams[0] : undefined
    const team = Store.createTeam({ projectId: project.id, name, mission: input.mission?.trim() ?? "", budget: budgetOk(input.budget ?? 0) })
    if (placeholder) Store.deleteTeam(placeholder.id)
    const agents = (input.members ?? []).flatMap((member) => Loop.addAgents(project.id, { ...member, teamId: team.id }))
    const items = Loop.addItems(project.id, { teamId: team.id, items: input.items ?? [] })
    return { team, agents, items }
  },

  updateTeam(id: string, patch: { name?: string; mission?: string; budget?: number }) {
    const team = Store.team(id)
    if (!team) throw new Error("Not found")
    const name = patch.name?.trim()
    if (name !== undefined && !teamNameOk(name)) throw new Error("Team name needs 1 to 60 characters, without line breaks")
    if (name && Store.teams(team.projectId).some((t) => t.id !== id && t.name.toLowerCase() === name.toLowerCase())) throw new Error(`There is already a team ${name}`)
    return Store.updateTeam(id, {
      ...(name ? { name } : {}),
      ...(patch.mission !== undefined ? { mission: patch.mission.trim() } : {}),
      ...(patch.budget !== undefined ? { budget: budgetOk(patch.budget) } : {}),
    })
  },

  // Pauses or resumes every agent in a team.
  setTeamEnabled(id: string, enabled: boolean) {
    const team = Store.team(id)
    if (!team) throw new Error("Not found")
    const agents = Store.agents(team.projectId).filter((agent) => agent.teamId === id)
    for (const agent of agents) Store.updateAgent(agent.id, { enabled })
    return { team, agents: agents.length, enabled }
  },

  // Deletes a team with its agents, stopping their runs first; its unfinished tickets go back to any team.
  deleteTeam(id: string) {
    const team = Store.team(id)
    if (!team) throw new Error("Not found")
    if (Store.teams(team.projectId).length === 1) throw new Error("A project keeps at least one team")
    const agents = Store.agents(team.projectId).filter((agent) => agent.teamId === id)
    stopRuns(agents)
    for (const agent of agents) Loop.deleteAgent(agent.id)
    Store.deleteTeam(id)
    return { ok: true, agents: agents.length }
  },

  // Deletes an agent, stopping its run first; the ticket it was working on goes back to the to-do list.
  deleteAgent(id: string) {
    const agent = Store.agent(id)
    if (!agent) throw new Error("Not found")
    stopRuns([agent])
    for (const item of Store.items(agent.projectId)) if (item.agentId === id && item.status !== "done") Store.updateItem(item.id, { status: "todo" })
    Store.deleteAgent(id)
    return { ok: true }
  },

  // Adds work to the board, one item per entry: a title, or a title and detail. A title line may carry its
  // detail after " :: ".
  addItems(projectId: string, input: { teamId?: string; items: (string | { title: string; detail?: string })[]; createdBy?: string }) {
    const project = Store.project(projectId)
    if (!project) throw new Error(`Project ${projectId} not found`)
    if (input.teamId && !Store.teams(project.id).some((team) => team.id === input.teamId)) throw new Error(`Team ${input.teamId} is not in ${project.name}`)
    return input.items
      .map((entry) => (typeof entry === "string" ? { title: entry.split(" :: ")[0], detail: entry.split(" :: ").slice(1).join(" :: ") } : entry))
      .map((entry) => ({ title: entry.title.trim().slice(0, 200), detail: (entry.detail ?? "").trim() }))
      .filter((entry) => entry.title)
      .map((entry) => Store.createItem({ projectId: project.id, teamId: input.teamId ?? "", createdBy: input.createdBy ?? "user", ...entry }))
  },

  updateItem(id: string, patch: { title?: string; detail?: string; teamId?: string; status?: string; result?: string; priority?: number }) {
    const item = Store.item(id)
    if (!item) throw new Error("Not found")
    if (patch.status !== undefined && !statuses.includes(patch.status as ItemStatus)) throw new Error(`Status is one of ${statuses.join(", ")}`)
    if (patch.teamId && !Store.teams(item.projectId).some((team) => team.id === patch.teamId)) throw new Error("That team is not in this project")
    if (patch.title !== undefined && !patch.title.trim()) throw new Error("Title is required")
    return Store.updateItem(id, { ...patch, status: patch.status as ItemStatus | undefined, title: patch.title?.trim() })
  },

  // A project's board: items in order, with who works on them, and recent item history.
  board(projectId: string) {
    const project = Store.project(projectId)
    if (!project) throw new Error("Not found")
    const names = new Map(Store.agents(project.id).map((agent) => [agent.id, Runner.label(agent)]))
    const who = (id: string) => (id === "user" ? "you" : (names.get(id) ?? (id ? "a deleted agent" : "")))
    return {
      items: Store.items(project.id).map((item: Item) => ({ ...item, agent: who(item.agentId), proposedBy: who(item.createdBy) })),
      events: Store.itemEvents(project.id, 40).map((event) => ({ ...event, agent: who(event.agentId) })),
    }
  },

  // How a team is doing, for its card: one health word, the counts behind it, and its latest news.
  //   paused: no agents, or all paused · blocked: a blocked ticket or a failed run in the last day ·
  //   attention: open tickets but nothing moved in a day · working: an agent runs or a ticket is in progress ·
  //   idle: nothing to do · on track: otherwise.
  teamHealth(projectId: string, teamId: string) {
    const day = 24 * 60 * 60_000
    const now = Date.now()
    const agents = Store.agents(projectId).filter((a) => a.teamId === teamId)
    const ids = new Set(agents.map((a) => a.id))
    const tickets = Store.items(projectId).filter((i) => i.teamId === teamId || (i.teamId === "" && ids.has(i.agentId)))
    const count = (status: string) => tickets.filter((i) => i.status === status).length
    const last = agents.map((a) => Store.lastRun(a.id)).filter((r) => r !== undefined)
    const failed = last.filter((r) => r.status === "failed" && r.startedAt > now - day).length
    const runningNow = agents.filter((a) => running.has(a.id)).length
    const paused = agents.filter((a) => !a.enabled).length
    const team = Store.team(teamId)
    const spentToday = Budget.spentToday(teamId)
    const outOfBudget = !!team && team.budget > 0 && spentToday >= team.budget
    const ticketIds = new Set(tickets.map((i) => i.id))
    const events = Store.itemEvents(projectId, 200).filter((e) => ticketIds.has(e.itemId))
    const names = new Map(Store.agents(projectId).map((a) => [a.id, a.name]))
    const latest = events[0]
    const moved = Math.max(latest?.at ?? 0, ...last.map((r) => r.finishedAt ?? r.startedAt))
    const open = count("todo") + count("doing") + count("review")
    const health =
      !agents.length || paused === agents.length ? "paused"
      : outOfBudget ? "out of budget"
      : count("blocked") || failed ? "blocked"
      : open && moved < now - day ? "attention"
      : runningNow || count("doing") || count("review") ? "working"
      : !open ? "idle"
      : "on track"
    const verb = (status: string, note: string) => (note === "added" ? "added" : status === "done" ? "finished" : status === "blocked" ? "is blocked on" : status === "doing" ? "started" : status === "review" ? "opened a pull request for" : "moved back")
    return {
      health,
      agents: agents.length,
      running: runningNow,
      paused,
      failed,
      budget: team?.budget ?? 0,
      spentToday,
      // Agents the scheduler is holding back now: budget, a paused provider, or nothing to do.
      quiet: agents.filter((a) => Scheduler.held(a.id)?.kind === "quiet").length,
      tickets: { todo: count("todo"), doing: count("doing"), review: count("review"), blocked: count("blocked"), done: count("done") },
      doneThisWeek: tickets.filter((i) => i.finishedAt && i.finishedAt > now - 7 * day).length,
      blockedOn: tickets.filter((i) => i.status === "blocked").map((i) => ({ title: i.title, why: i.result })).slice(0, 3),
      // Approved pull requests waiting for a person to merge them.
      toMerge: tickets.filter((i) => i.status === "review" && i.review === "approved" && i.pr).map((i) => ({ title: i.title, pr: i.pr, url: i.prUrl })),
      latest: latest ? { at: latest.at, text: `${latest.agentId === "user" ? "You" : (names.get(latest.agentId) ?? "An agent")} ${verb(latest.status, latest.note)} ${latest.title}` } : null,
      lastMovedAt: moved || null,
    }
  },

  // Progress for the dashboards: the whole Loop, one project, or one team, over the last `days`.
  progress(scope: { projectId?: string; teamId?: string }, days: number) {
    const projects = scope.projectId ? [Store.project(scope.projectId)].filter((p) => p !== undefined) : Store.projects()
    return {
      days,
      projects: projects.map((project) => {
        const agents = Store.agents(project.id)
        const teams = Store.teams(project.id).filter((team) => !scope.teamId || team.id === scope.teamId)
        const metrics = Store.metrics(project.id, days)
        const teamFigures = (teamId: string) => {
          const members = agents.filter((agent) => agent.teamId === teamId)
          const ids = new Set(members.map((agent) => agent.id))
          const runs = metrics.agents.filter((row) => ids.has(row.id))
          return {
            agents: members.length,
            active: members.filter((agent) => agent.enabled).length,
            running: members.filter((agent) => running.has(agent.id)).length,
            runs: runs.reduce((sum, row) => sum + row.runs, 0),
            cost: runs.reduce((sum, row) => sum + row.cost, 0),
          }
        }
        return {
          id: project.id,
          name: project.name,
          progress: Store.progress(project.id, scope.teamId, days),
          agents: agents.length,
          running: agents.filter((agent) => running.has(agent.id)).length,
          runs: metrics.totals.runs,
          cost: metrics.totals.cost,
          teams: teams.map((team) => ({ ...team, progress: Store.progress(project.id, team.id, days), ...teamFigures(team.id) })),
        }
      }),
    }
  },

  // Merges the project's base branch into the agent's worktree branch, so the agent builds on merged work.
  // A conflict aborts the merge and leaves the worktree as it was.
  syncFromBase(agentId: string) {
    const agent = Store.agent(agentId)
    const project = agent && Store.project(agent.projectId)
    if (!agent || !project) throw new Error("Not found")
    if (agent.workspace !== "worktree") throw new Error(`${agent.name} works in the shared repository, not its own worktree`)
    if (running.has(agent.id)) throw new Error(`${agent.name} is running; sync after the run`)
    const cwd = Runner.workspace(project, agent)
    if (!existsSync(cwd)) throw new Error(`${agent.name} has no worktree yet; it is created on the first run`)
    try {
      return { ...Runner.mergeBase(cwd, project.baseBranch), base: project.baseBranch }
    } catch (error) {
      throw new Error(`${agent.name}: ${error instanceof Error ? error.message : error}. Nothing changed.`)
    }
  },

  // What the agent's branch has that the base branch doesn't: commits, a file summary and the patch.
  changes(agentId: string) {
    const { agent, project } = worktreeAgent(agentId)
    const branch = Runner.branch(project, agent)
    if (!git(project.repo, "branch", "--list", branch)) return { branch, base: project.baseBranch, commits: [], stat: "", patch: "", truncated: false }
    const range = `${project.baseBranch}...${branch}`
    const patch = git(project.repo, "diff", range)
    return {
      branch,
      base: project.baseBranch,
      commits: git(project.repo, "log", "--format=%h%x09%an%x09%ar%x09%s", `${project.baseBranch}..${branch}`)
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [hash, author, when, subject] = line.split("\t")
          return { hash, author, when, subject }
        }),
      stat: git(project.repo, "diff", "--stat", range),
      patch: patch.slice(0, 200_000),
      truncated: patch.length > 200_000,
    }
  },

  // Merges the agent's branch into the base branch in the project's own checkout. Only when that checkout has
  // the base branch checked out with no uncommitted changes to tracked files; a failed merge is undone.
  mergeToBase(agentId: string) {
    const { agent, project } = worktreeAgent(agentId)
    if (running.has(agent.id)) throw new Error(`${agent.name} is running; merge after the run`)
    const branch = Runner.branch(project, agent)
    if (!git(project.repo, "branch", "--list", branch)) throw new Error(`${agent.name} has no branch yet`)
    const current = git(project.repo, "rev-parse", "--abbrev-ref", "HEAD")
    if (current !== project.baseBranch) throw new Error(`${project.repo} has ${current} checked out, not ${project.baseBranch}`)
    if (git(project.repo, "status", "--porcelain", "--untracked-files=no")) throw new Error(`${project.repo} has uncommitted changes`)
    const before = git(project.repo, "rev-parse", "HEAD")
    try {
      git(project.repo, "merge", "--no-ff", "--no-edit", "-m", `Merge ${branch} (Loop agent ${agent.name})`, branch)
    } catch (error) {
      const conflicts = git(project.repo, "diff", "--name-only", "--diff-filter=U")
      // A refusal (for example, untracked files in the way) starts no merge, so there is nothing to abort.
      if (existsSync(path.join(project.repo, ".git", "MERGE_HEAD"))) git(project.repo, "merge", "--abort")
      const reason = conflicts ? `conflicts in: ${conflicts.split("\n").join(", ")}` : gitMessage(error)
      throw new Error(`Could not merge ${branch} into ${project.baseBranch}: ${reason}. Nothing changed.`)
    }
    const after = git(project.repo, "rev-parse", "HEAD")
    return { merged: before !== after, head: after.slice(0, 7), base: project.baseBranch, branch }
  },

  // An agent as the UI shows it: its settings plus live status.
  view(agent: Agent) {
    const last = Store.lastRun(agent.id)
    const due = agent.enabled && agent.intervalMinutes > 0
    return {
      ...agent,
      shortID: Runner.shortID(agent),
      opencodeAgent: Runner.opencodeAgent(agent) ?? null,
      workingOn: last ? Runner.workingOn(last.reply) : "",
      running: running.has(agent.id),
      held: Scheduler.held(agent.id) ?? null,
      lastRun: last,
      nextRunAt: due ? (last ? last.startedAt + agent.intervalMinutes * 60_000 : Date.now()) : null,
    }
  },

  output(agentId: string) {
    const agent = Store.agent(agentId)
    const project = agent && Store.project(agent.projectId)
    if (!agent || !project) return undefined
    const live = path.resolve(Runner.workspace(project, agent), agent.output)
    const shared = path.join(Runner.sharedOutputs(project), `${agent.name}.md`)
    const file = [live, shared].find((candidate) => existsSync(candidate))
    return file ? readFileSync(file, "utf8") : ""
  },

  models() {
    const now = Date.now()
    if (modelCache && now - modelCache.at < 10 * 60_000) return modelCache.list
    const out = execFileSync(process.env.LOOP_OPENCODE ?? "opencode", ["models"], { encoding: "utf8", timeout: 120_000 })
    const list = out.split("\n").map((line) => line.trim()).filter((line) => /^[\w.-]+\/\S+$/.test(line))
    modelCache = { at: now, list }
    return list
  },
}

let modelCache: { at: number; list: string[] } | undefined

// Stops the runs in progress of agents about to be deleted, so they spend no more tokens. Their OpenCode sessions stay;
// an idle session costs nothing.
function stopRuns(agents: Agent[]) {
  for (const agent of agents) if (running.has(agent.id)) Runner.stop(agent.id)
}

// `base`, or `base-2`, `base-3`… when taken, made a valid project name.
function freeName(base: string) {
  const clean = base.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "") || "project"
  for (let n = 1; ; n++) {
    const name = n === 1 ? clean : `${clean}-${n}`
    if (!Store.project(name)) return name
  }
}

function nextNames(role: string, taken: Set<string>, count: number) {
  const names: string[] = []
  for (let n = 1; names.length < count; n++) {
    const name = `${role}-${n}`
    if (!taken.has(name)) names.push(name)
  }
  return names
}

function worktreeAgent(agentId: string) {
  const agent = Store.agent(agentId)
  const project = agent && Store.project(agent.projectId)
  if (!agent || !project) throw new Error("Not found")
  if (agent.workspace !== "worktree") throw new Error(`${agent.name} works in the shared repository and has no branch of its own`)
  return { agent, project }
}

// git's own explanation from a failed execFileSync, without Node's "Command failed" wrapper.
function gitMessage(error: unknown) {
  const stderr = (error as { stderr?: Buffer | string })?.stderr
  return String(stderr ?? "").trim().split("\n").slice(0, 3).join(" ") || "git failed"
}

function git(repo: string, ...args: string[]) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim()
}

// Team names are only shown and turned into GitHub labels (`team:<slug>`), so any short single line will do.
function teamNameOk(name: string) {
  return name.trim().length > 0 && name.length <= 60 && !/[\u0000-\u001f]/.test(name)
}

// A daily team budget in dollars: 0 for none, otherwise a positive amount, rounded to cents.
function budgetOk(value: number) {
  if (!Number.isFinite(value) || value < 0) throw new Error("Budget is a number of dollars a day, or 0 for no limit")
  return Math.round(value * 100) / 100
}
