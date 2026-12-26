import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import { home, Store, type Agent, type Project, type Run } from "./store.ts"
import { Review } from "./review.ts"

// Why a scheduled run doesn't start: the team spent its daily budget, the agent's provider is paused after a credit
// or rate-limit error, or the run would be quiet (nothing waiting, nothing changed). Runs a person starts (Run now,
// chat) always run. Cost is known when a run ends, so runs already going can take a team a little over its budget.
export const Budget = {
  // The reason the scheduler should not start this agent now, or undefined to start it.
  // `triggered`: another agent's new output asked for this run, which is itself a change. `promised`: tickets
  // already promised to agents starting in the same tick, so one new ticket wakes one agent, not all of them.
  hold(project: Project, agent: Agent, triggered: boolean, promised: Set<string> = new Set()) {
    const team = Store.team(agent.teamId)
    if (team && team.budget > 0 && Budget.spentToday(team.id) >= team.budget) return { kind: "budget" as const, text: `Out of budget: ${team.name} spent $${Budget.spentToday(team.id).toFixed(2)} of $${team.budget.toFixed(2)} today` }
    const pause = Budget.pause(Budget.provider(project, agent))
    if (pause) return { kind: "provider" as const, text: pause.text }
    const ticket = agent.itemMode === "take" ? Store.ticketFor(agent, promised) : undefined
    if (ticket) promised.add(ticket.id)
    if (!ticket && !triggered && Budget.quiet(project, agent)) return { kind: "quiet" as const, text: agent.itemMode === "take" ? "No ticket to take, and nothing new since its last run" : "Nothing new since its last run" }
    return undefined
  },

  spentToday: (teamId: string) => Store.teamSpend(teamId, startOfDay()),

  // The provider part of the agent's model ("openrouter" in "openrouter/anthropic/claude-sonnet-4.6"), or "default"
  // when OpenCode picks the model.
  provider: (project: Project, agent: Agent) => (agent.model || project.defaultModel).split("/")[0] || "default",

  // A quiet run (for an agent with no ticket to take): its last run finished, no pull request waits for it, and
  // nothing it reads changed since that run started.
  quiet(project: Project, agent: Agent) {
    if (!project.quietRuns) return false
    const last = Store.lastRun(agent.id)
    if (!last || last.status !== "done" || !last.mark) return false
    if (Review.waiting(project, agent)) return false
    return last.mark === Budget.mark(project, agent)
  },

  // What the agent would see change, stored on each run so the next one can compare: the base branch's latest
  // commit, and for agents that plan rather than take tickets (reviewers, leads), tickets changed by anyone else
  // and other agents' published outputs. Agents that take tickets wake for a ticket, not for others' news, so
  // idle devs don't wake each other.
  mark(project: Project, agent: Agent) {
    if (agent.itemMode === "take") return baseHead(project)
    const outputs = path.join(home, "projects", project.name, "out")
    const published = existsSync(outputs)
      ? Math.max(0, ...readdirSync(outputs).filter((file) => file !== `${agent.name}.md`).map((file) => statSync(path.join(outputs, file)).mtimeMs))
      : 0
    return [Store.lastTicketChange(project.id, agent.id), Math.round(published), baseHead(project)].join("|")
  },

  // Called after every run: a credit error pauses the provider until a person resumes it, a rate limit for
  // 15 minutes; a run that worked on a paused provider (Run now) lifts the pause.
  noteRun(project: Project, agent: Agent, run: Run) {
    const provider = Budget.provider(project, agent)
    if (run.status === "done") return Budget.resume(provider)
    if (run.status !== "failed") return
    const kind = /credits|insufficient[ _](?:quota|funds|balance)|exceeded your current quota|billing|payment required|\b402\b/i.test(run.error)
      ? "credits"
      : /rate.?limit|too many requests|\b429\b/i.test(run.error)
        ? "rate"
        : undefined
    if (!kind) return
    const until = kind === "rate" ? Date.now() + rateLimitPauseMs : 0
    Store.setSetting(`pause:${provider}`, JSON.stringify({ kind, until, at: Date.now(), agent: agent.name, error: run.error.split("\n")[0].slice(0, 300) }))
  },

  resume: (provider: string) => Store.setSetting(`pause:${provider}`, ""),

  // The provider's pause, if it is paused now. Rate-limit pauses end on their own.
  pause(provider: string) {
    const raw = Store.setting(`pause:${provider}`)
    if (!raw) return undefined
    const pause = JSON.parse(raw) as { kind: "credits" | "rate"; until: number; at: number; agent: string; error: string }
    if (pause.until && pause.until <= Date.now()) return undefined
    const text = pause.kind === "credits"
      ? `${provider} is out of credits; its agents are paused until you resume them`
      : `${provider} is rate limited; its agents wait until ${new Date(pause.until).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
    return { provider, ...pause, text }
  },

  // Every provider paused now, for Needs you.
  pauses: () =>
    Store.settings("pause:")
      .map((row) => Budget.pause(row.key.slice("pause:".length)))
      .filter((pause) => pause !== undefined),
}

const rateLimitPauseMs = Number(process.env.LOOP_RATE_LIMIT_PAUSE_MIN ?? 15) * 60_000

const startOfDay = () => new Date(new Date().setHours(0, 0, 0, 0)).getTime()

function baseHead(project: Project) {
  try {
    return execFileSync("git", ["-C", project.repo, "rev-parse", "--verify", "--quiet", project.baseBranch], { encoding: "utf8", stdio: "pipe" }).trim().slice(0, 12)
  } catch {
    return ""
  }
}
