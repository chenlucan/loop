import { execFileSync } from "node:child_process"
import { authed, Delivery, hide, remoteBase, run } from "./delivery.ts"
import { Store, type Agent, type Item, type Project } from "./store.ts"

// The review and merge gate. In a project whose finished tickets become pull requests, a reviewer agent's run
// reviews one open pull request: Loop checks its code out in the reviewer's worktree, puts the diff in the brief,
// and posts the reviewer's verdict on GitHub. "changes" sends the ticket back to the agent who made it, on the same
// branch; "approve" leaves it for merging, by a person or, if the project lets agents merge, by Loop once CI passes.
const DIFF_LIMIT = 60_000

// Pull requests being reviewed now, so two reviewers starting together take different ones.
const reviewing = new Set<string>()

export const Review = {
  // The pull request this reviewer should review: one in review that has no verdict for its latest commit.
  pick(project: Project, agent: Agent) {
    const item = Review.waiting(project, agent)
    if (item) reviewing.add(item.id)
    return item
  },

  // The pull request this reviewer would review next, without taking it.
  waiting(project: Project, agent: Agent) {
    if (!project.pullRequests || !project.github || agent.role !== "reviewer" || agent.workspace !== "worktree") return undefined
    return Store.items(project.id)
      .filter((i) => i.status === "review" && i.pr && !reviewing.has(i.id) && i.agentId !== agent.id)
      .find((i) => !i.review || i.reviewedHead !== remoteHead(project, i))
  },

  release: (item: Item) => reviewing.delete(item.id),

  // Puts the reviewer's worktree on the pull request's latest commit and returns it with the diff against its base.
  prepare(project: Project, agent: Agent, cwd: string, item: Item) {
    const branch = Delivery.branch(project, item)
    const base = remoteBase(cwd, project.baseBranch)
    authed(cwd, "fetch", "--quiet", "origin", base, branch)
    hide(cwd, agent.output.startsWith("loop/out/") ? "loop/out/" : agent.output)
    const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: "pipe", maxBuffer: 64 * 1024 * 1024 })
    git("checkout", "--quiet", "--force", "--detach", `origin/${branch}`)
    const head = git("rev-parse", "HEAD").trim()
    const stat = git("diff", "--stat", `origin/${base}...HEAD`).trim()
    const diff = git("diff", `origin/${base}...HEAD`)
    return { branch, base, head, stat, diff: diff.length > DIFF_LIMIT ? `${diff.slice(0, DIFF_LIMIT)}\n… (diff cut at ${DIFF_LIMIT} characters: read the files for the rest)` : diff }
  },

  // The brief's section for the review.
  section(item: Item, prep: { branch: string; base: string; stat: string; diff: string }, author: string) {
    return [
      `## Pull request to review: #${item.pr} ${item.title}`,
      `It delivers the ticket "${item.title}"${item.detail ? ` (${item.detail})` : ""}, made by ${author} on branch ${prep.branch}. Your working folder now holds that branch's code, so you can read any file as it is in the pull request.`,
      `### Changed files\n\n${prep.stat || "(none)"}`,
      `### Diff against ${prep.base}\n\n\`\`\`diff\n${prep.diff}\n\`\`\``,
      [
        "Review it for correctness, whether it does what the ticket asks, tests, and anything that would break. End your reply with one line:",
        "- `Review: approve — <one-sentence summary>` when it can be merged as it is,",
        "- `Review: changes — <what must change, specifically>` when it can't.",
        "Ask for changes only for real problems, not style preferences. Your review is posted on the pull request.",
      ].join("\n"),
    ].join("\n\n")
  },

  readVerdict(reply: string) {
    const line = reply.match(/^[*_\s>-]*Review[*_]*\s*:[*_]*\s*(approve[ds]?|changes?|request changes)\b[*_]*\s*(?:[—–:-]\s*)?(.*)$/im)
    if (!line) return undefined
    return { verdict: line[1].toLowerCase().startsWith("approve") ? ("approved" as const) : ("changes" as const), note: line[2].replace(/^[*_`\s]+|[*_`\s]+$/g, "").slice(0, 2000) }
  },

  // Posts the verdict on GitHub and moves the ticket: approved stays in review (marked approved), changes goes back
  // to the agent who made it.
  async apply(project: Project, agent: Agent, item: Item, head: string, reply: string) {
    const found = Review.readVerdict(reply)
    if (!found) return undefined
    const body = `${found.verdict === "approved" ? "Approved" : "Changes requested"} by ${agent.name} (#${agent.id.slice(0, 6)}) in Loop.${found.note ? `\n\n${found.note}` : ""}`
    // GitHub doesn't let an account approve or block its own pull request; Loop opened it as that account, so the
    // verdict then goes in as a comment, and Loop keeps track of it itself.
    await run(["pr", "review", String(item.pr), "-R", project.github, found.verdict === "approved" ? "--approve" : "--request-changes", "--body", body])
      .catch(() => run(["pr", "comment", String(item.pr), "-R", project.github, "--body", body]))
    if (found.verdict === "approved") return Store.updateItem(item.id, { review: "approved", reviewedHead: head, result: `Approved by ${agent.name}${found.note ? `: ${found.note}` : ""}` }, agent.id)
    return Store.updateItem(item.id, { status: "doing", review: "changes", reviewedHead: head, result: `Changes requested by ${agent.name}: ${found.note}` }, agent.id)
  },

  // For projects that let agents merge: merges an approved pull request whose checks passed (or that has none).
  async mergeIfReady(project: Project, item: Item) {
    if (project.mergePolicy !== "agents" || item.status !== "review" || item.review !== "approved" || !item.pr) return
    const checks = JSON.parse((await run(["pr", "checks", String(item.pr), "-R", project.github, "--json", "state"]).catch((error: Error) => (/no checks/i.test(error.message) ? "[]" : Promise.reject(error)))) || "[]") as { state: string }[]
    if (checks.some((c) => !["SUCCESS", "SKIPPED", "NEUTRAL"].includes(c.state.toUpperCase()))) return
    await run(["pr", "merge", String(item.pr), "-R", project.github, "--squash", "--delete-branch"])
  },
}

// The pull request's latest commit on GitHub, as last fetched (empty when the branch isn't known here).
function remoteHead(project: Project, item: Item) {
  try {
    return execFileSync("git", ["-C", project.repo, "rev-parse", `refs/remotes/origin/${Delivery.branch(project, item)}`], { encoding: "utf8", stdio: "pipe" }).trim()
  } catch {
    return ""
  }
}
