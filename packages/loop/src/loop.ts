import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import { Store, type Agent } from "./store.ts"
import { Roles } from "./roles.ts"
import { Runner, running } from "./runner.ts"

// Operations shared by the CLI and the HTTP API. Input arrives already parsed; this layer fills defaults and checks.
export const Loop = {
  createProject(input: { name: string; repo: string; baseBranch?: string; contextFiles?: string[]; rolesDir?: string; defaultModel?: string }) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(input.name)) throw new Error("Project name may use letters, digits, '.', '_' and '-'")
    if (Store.project(input.name)) throw new Error(`Project ${input.name} already exists`)
    const repo = path.resolve(input.repo)
    if (!existsSync(path.join(repo, ".git"))) throw new Error(`${repo} is not a git repository`)
    return Store.createProject({
      name: input.name,
      repo,
      baseBranch: input.baseBranch || git(repo, "rev-parse", "--abbrev-ref", "HEAD"),
      contextFiles: input.contextFiles ?? [],
      rolesDir: input.rolesDir || "roles",
      defaultModel: input.defaultModel ?? "",
    })
  },

  updateProject(id: string, patch: { contextFiles?: string[]; baseBranch?: string; defaultModel?: string }) {
    const project = Store.project(id)
    if (!project) throw new Error("Not found")
    if (patch.baseBranch !== undefined) {
      if (!patch.baseBranch) throw new Error("Base branch is required")
      try {
        git(project.repo, "rev-parse", "--verify", "--quiet", `refs/heads/${patch.baseBranch}`)
      } catch {
        throw new Error(`Branch ${patch.baseBranch} does not exist in ${project.repo}`)
      }
    }
    const missing = (patch.contextFiles ?? []).filter((file) => !existsSync(path.resolve(project.repo, file)))
    if (missing.length) throw new Error(`Not found in the repo: ${missing.join(", ")}`)
    return Store.updateProject(id, patch)
  },

  // Adds `count` agents of one role. Names are `<role>-<n>`, numbered after the role's existing agents.
  addAgents(
    projectId: string,
    input: Partial<Omit<Agent, "id" | "projectId" | "createdAt">> & { role: string; count?: number },
  ) {
    const project = Store.project(projectId)
    if (!project) throw new Error(`Project ${projectId} not found`)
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
        intervalMinutes: input.intervalMinutes ?? 60,
        model: input.model || project.defaultModel,
        workspace: input.workspace ?? "worktree",
        repo,
        enabled: input.enabled ?? true,
        syncBeforeRun: input.syncBeforeRun ?? false,
        permissions: input.permissions ?? Roles.defaultPermissions(input.role),
        triggerAfter: input.triggerAfter ?? [],
      }),
    )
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
