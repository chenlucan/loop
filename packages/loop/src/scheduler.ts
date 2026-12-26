import { Store } from "./store.ts"
import { Runner, outputChanged, running } from "./runner.ts"
import type { Agent } from "./store.ts"
import { Budget } from "./budget.ts"

const concurrency = Number(process.env.LOOP_CONCURRENCY ?? 4)
const tickMs = 15_000
// A triggered agent runs at most once per cooldown, so agents that trigger each other can't loop quickly.
const cooldownMs = Number(process.env.LOOP_TRIGGER_COOLDOWN_MIN ?? 5) * 60_000

// Agents waiting to run because an agent they follow published new output: agent ID → who triggered it.
const pending = new Map<string, string>()

// Due agents the scheduler didn't start, and why (Budget.hold): agent ID → reason. Shown on their cards.
const held = new Map<string, NonNullable<ReturnType<typeof Budget.hold>>>()

function queueFollowers(source: Agent) {
  Store.agents(source.projectId)
    .filter((agent) => agent.id !== source.id && agent.enabled)
    .filter((agent) => agent.triggerAfter.includes(source.name) || agent.triggerAfter.includes(source.role))
    .forEach((agent) => pending.set(agent.id, source.name))
}

// Starts due agents every tick, oldest-due first, never more than `concurrency` at once.
export const Scheduler = {
  // The header switch. Off until the user turns it on the first time; remembered across restarts.
  enabled: () => Store.setting("scheduler") === "on",

  setEnabled: (on: boolean) => Store.setSetting("scheduler", on ? "on" : "off"),

  pending: () => new Map(pending),

  held: (agentId: string) => held.get(agentId),

  start() {
    Store.failOrphanedRuns()
    outputChanged.add((agent) => {
      queueFollowers(agent)
      tick()
    })
    const tick = () => {
      if (!Scheduler.enabled()) return
      const now = Date.now()
      const due = Store.agents()
        .filter((agent) => agent.enabled && agent.intervalMinutes > 0 && !running.has(agent.id))
        .map((agent) => {
          const last = Store.lastRun(agent.id)
          return { agent, dueAt: last ? last.startedAt + agent.intervalMinutes * 60_000 : 0 }
        })
        .filter((entry) => entry.dueAt <= now)
        .map((entry) => ({ ...entry, reason: undefined as string | undefined }))
      const triggered = [...pending.entries()]
        .map(([id, source]) => ({ agent: Store.agent(id), source }))
        .filter((entry): entry is { agent: Agent; source: string } => !!entry.agent && entry.agent.enabled && !running.has(entry.agent.id))
        .filter((entry) => now - (Store.lastRun(entry.agent.id)?.startedAt ?? 0) >= cooldownMs)
        .filter((entry) => !due.some((item) => item.agent.id === entry.agent!.id))
        .map((entry) => ({ agent: entry.agent, dueAt: 0, reason: `Triggered by new output from ${entry.source}.` }))
      // A hold lasts while the agent stays due: one that ran meanwhile (Run now) or stopped being due loses it.
      const candidates = new Set([...triggered, ...due].map((entry) => entry.agent.id))
      for (const id of held.keys()) if (!candidates.has(id)) held.delete(id)
      const promised = new Set<string>()
      const queue = [...triggered, ...due]
        .filter((entry) => {
          const project = Store.project(entry.agent.projectId)
          const hold = project && Budget.hold(project, entry.agent, entry.reason !== undefined, promised)
          if (hold) held.set(entry.agent.id, hold)
          else held.delete(entry.agent.id)
          return !hold
        })
        .sort((a, b) => a.dueAt - b.dueAt)
      queue.slice(0, Math.max(0, concurrency - running.size)).forEach((entry) => {
        // Any run reads the latest outputs, so it also answers a pending trigger.
        pending.delete(entry.agent.id)
        Runner.run(entry.agent, { reason: entry.reason })
          .then(
            (run) => console.log(`[loop] ${entry.agent.name}: ${run.status}${run.error ? ` (${run.error.split("\n")[0]})` : ""}`),
            (error) => console.error(`[loop] ${entry.agent.name}: ${error instanceof Error ? error.message : error}`),
          )
          // A freed slot goes to the next queued agent now, not at the next tick.
          .finally(tick)
        console.log(`[loop] ${entry.agent.name}: started`)
      })
    }
    tick()
    return setInterval(tick, tickMs)
  },
}
