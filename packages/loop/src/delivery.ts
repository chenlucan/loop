import { execFile, execFileSync } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import type { Agent, Item, Project } from "./store.ts"

// Pull requests as the way finished work ships. In a project with pull requests on, an agent that takes a ticket
// works on that ticket's own branch, cut from the base branch as it is on GitHub. When the agent reports the ticket
// done, Loop (not the agent) pushes the branch and opens a pull request that closes the ticket's issue; the ticket
// is "in review" until the pull request merges (see GitHub.pull). Agents never push.
const gh = process.env.LOOP_GH ?? "gh"

export const Delivery = {
  // Whether this run delivers through a pull request: a ticket, pull requests on, and an agent that can commit in
  // its own worktree.
  applies: (project: Project, agent: Agent, item: Item | undefined): item is Item =>
    Boolean(item && project.pullRequests && project.github && agent.workspace === "worktree" && agent.permissions !== "readonly"),

  // One branch per ticket, whoever works on it: "loop/<project>/ticket-12-fix-the-dashboard".
  branch: (project: Project, item: Item) => `loop/${project.name}/ticket-${item.issue || item.id}-${slug(item.title)}`,

  // Before the run: puts the agent's worktree on the ticket's branch, made from the base branch on GitHub when it is
  // new. Work the agent left uncommitted on its previous branch is committed there first, so nothing is lost.
  prepare(project: Project, agent: Agent, cwd: string, item: Item) {
    const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe" }).trim()
    const base = remoteBase(cwd, project.baseBranch)
    authed(cwd, "fetch", "--quiet", "origin", base)
    // Agents' reports aren't part of the work: keep them (Loop's default folder for them, or the file) out of commits.
    hide(cwd, agent.output.startsWith("loop/out/") ? "loop/out/" : agent.output)
    if (git("status", "--porcelain")) {
      git("add", "-A")
      git("commit", "--quiet", "-m", `Loop: save work left uncommitted\n\nLoop-Agent: ${agent.name}`)
    }
    const branch = Delivery.branch(project, item)
    if (git("branch", "--list", branch)) git("checkout", "--quiet", branch)
    else git("checkout", "--quiet", "-b", branch, `origin/${base}`)
    return { branch, base }
  },

  // After a run that reported the ticket done: pushes its branch and opens its pull request (or finds the open one).
  // Returns undefined when the branch has no commits beyond the base: there is nothing to review.
  async publish(project: Project, agent: Agent, cwd: string, item: Item, delivery: { branch: string; base: string }, note: string) {
    const commits = Number(execFileSync("git", ["-C", cwd, "rev-list", "--count", `origin/${delivery.base}..HEAD`], { encoding: "utf8" }).trim())
    if (!commits) return undefined
    authed(cwd, "push", "--quiet", "--force-with-lease", "origin", `HEAD:refs/heads/${delivery.branch}`)
    const open = JSON.parse((await run(["pr", "list", "-R", project.github, "--head", delivery.branch, "--state", "open", "--json", "number,url"])) || "[]") as { number: number; url: string }[]
    if (open[0]) return { pr: open[0].number, url: open[0].url, commits }
    const body = [
      item.issue ? `Closes #${item.issue}` : "",
      note,
      `Opened by ${agent.name} (#${agent.id.slice(0, 6)}) in Loop.`,
    ].filter(Boolean).join("\n\n")
    const url = (await run(["pr", "create", "-R", project.github, "--base", delivery.base, "--head", delivery.branch, "--title", item.title, "--body", body])).trim()
    return { pr: Number(url.match(/\/pull\/(\d+)/)?.[1] ?? 0), url, commits }
  },

  // Whether a pull request merged, closed or is still open.
  async state(repo: string, pr: number) {
    const out = await run(["pr", "view", String(pr), "-R", repo, "--json", "state"])
    return (JSON.parse(out) as { state: string }).state.toUpperCase() as "OPEN" | "MERGED" | "CLOSED"
  },
}

// The branch pull requests target: the project's base branch when GitHub has it, else the repository's default.
export function remoteBase(cwd: string, baseBranch: string) {
  const heads = authed(cwd, "ls-remote", "--symref", "origin", "HEAD", `refs/heads/${baseBranch}`)
  if (heads.includes(`refs/heads/${baseBranch}`)) return baseBranch
  const fallback = heads.match(/^ref: refs\/heads\/(\S+)\s+HEAD/m)?.[1]
  if (!fallback) throw new Error(`origin has neither ${baseBranch} nor a default branch`)
  return fallback
}

// git with gh's credentials, so pushes act as the account gh is signed in with, as issues do.
export function authed(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, "-c", "credential.helper=", "-c", `credential.helper=!${gh} auth git-credential`, ...args], { encoding: "utf8", stdio: "pipe" }).trim()
}

// Keeps a file out of every commit in the repository (its info/exclude), such as an agent's report.
export function hide(cwd: string, file: string) {
  const common = execFileSync("git", ["-C", cwd, "rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim()
  const exclude = path.join(path.resolve(cwd, common), "info", "exclude")
  const current = existsSync(exclude) ? readFileSync(exclude, "utf8") : ""
  if (current.split("\n").includes(file)) return
  mkdirSync(path.dirname(exclude), { recursive: true })
  appendFileSync(exclude, `${current && !current.endsWith("\n") ? "\n" : ""}${file}\n`)
}

const slug = (title: string) => title.toLowerCase().replace(/^\w+(\([^)]*\))?:\s*/, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "work"

export function run(args: string[]) {
  return new Promise<string>((resolve, reject) =>
    execFile(gh, args, { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(new Error(`gh ${args.slice(0, 2).join(" ")}: ${String(stderr || error.message).trim().split("\n")[0]}`)) : resolve(stdout),
    ),
  )
}
