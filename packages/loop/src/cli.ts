#!/usr/bin/env node
import { parseArgs } from "node:util"
import { Store, home } from "./store.ts"
import { Loop } from "./loop.ts"
import { Runner } from "./runner.ts"
import { Scheduler } from "./scheduler.ts"
import { serve } from "./server.ts"

const usage = `loop — run many role-based OpenCode agents on schedules

  loop serve [--port 7420] [--no-scheduler]
  loop project create <name> --repo <path> [--context a.md,b.md] [--model provider/model] [--base <branch>] [--roles <dir>]
  loop agent add <project> --role <role> [--count n] [--every <minutes>] [--model provider/model]
                 [--task "..."] [--inputs a,b] [--output path.md] [--workspace worktree|repo] [--sync] [--permissions p] [--after a,b]

  --sync: merge the project's base branch into the agent's worktree before each run
  --after a,b: also run this agent when any of these agents (names) or roles publish a changed output file
    (at most once per LOOP_TRIGGER_COOLDOWN_MIN, default 5 minutes; only while the scheduler is on)
  --permissions readonly|builder|full: readonly reads everything and writes only its output file (default for
    CEO, CTO, BD, lawyer and similar roles); builder may do anything except change OpenCode config (default for
    other roles); full uses OpenCode's own defaults
  loop agent set <agent> [--every m] [--model m] [--task "..."] [--enable|--disable] [--sync|--no-sync] [--permissions p] [--after a,b]
  loop agent run <agent>
  loop list
  loop models

State lives in ${home} (set LOOP_HOME to change it).`

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: "string", default: "7420" },
    "no-scheduler": { type: "boolean" },
    repo: { type: "string" },
    context: { type: "string" },
    model: { type: "string" },
    base: { type: "string" },
    roles: { type: "string" },
    role: { type: "string" },
    count: { type: "string" },
    every: { type: "string" },
    task: { type: "string" },
    inputs: { type: "string" },
    output: { type: "string" },
    workspace: { type: "string" },
    permissions: { type: "string" },
    after: { type: "string" },
    enable: { type: "boolean" },
    sync: { type: "boolean" },
    "no-sync": { type: "boolean" },
    disable: { type: "boolean" },
    help: { type: "boolean", short: "h" },
  },
})

const csv = (value?: string) => (value ? value.split(",").map((item) => item.trim()).filter(Boolean) : undefined)
const command = positionals.slice(0, 2).join(" ")

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
}

async function main() {
  if (values.help || positionals.length === 0) return console.log(usage)

  if (command === "serve" || positionals[0] === "serve") {
    const port = Number(values.port)
    // Started by the desktop app: exit with it, even if it is killed and can't stop us itself.
    const parent = Number(process.env.LOOP_PARENT_PID)
    if (parent)
      setInterval(() => {
        try {
          process.kill(parent, 0)
        } catch {
          process.exit(0)
        }
      }, 2_000).unref()
    const scheduler = !values["no-scheduler"]
    serve(port, { scheduler })
    if (scheduler) Scheduler.start()
    const state = !scheduler ? "no scheduler" : Scheduler.enabled() ? "scheduler on" : "scheduler paused; turn it on in the header"
    return console.log(`Loop is running at http://127.0.0.1:${port} (${state})`)
  }

  if (command === "project create") {
    const project = Loop.createProject({
      name: positionals[2] ?? "",
      repo: values.repo ?? process.cwd(),
      contextFiles: csv(values.context),
      defaultModel: values.model,
      baseBranch: values.base,
      rolesDir: values.roles,
    })
    return console.log(`Created project ${project.name} (${project.repo}, base ${project.baseBranch})`)
  }

  if (command === "agent add") {
    const agents = Loop.addAgents(positionals[2] ?? "", {
      role: values.role ?? "",
      count: values.count ? Number(values.count) : 1,
      intervalMinutes: values.every ? Number(values.every) : undefined,
      model: values.model,
      task: values.task,
      inputs: csv(values.inputs),
      output: values.output,
      workspace: values.workspace === "repo" ? "repo" : undefined,
      syncBeforeRun: values.sync,
      permissions: permissionsFlag(values.permissions),
      triggerAfter: csv(values.after),
    })
    return agents.forEach((agent) => console.log(`Added ${agent.name} (${agent.roleFile}, every ${agent.intervalMinutes} min, ${agent.model || "default model"})`))
  }

  if (command === "agent set") {
    const agent = requireAgent(positionals[2])
    const updated = Store.updateAgent(agent.id, {
      ...(values.every !== undefined && { intervalMinutes: Number(values.every) }),
      ...(values.model !== undefined && { model: values.model }),
      ...(values.task !== undefined && { task: values.task }),
      ...(values.enable && { enabled: true }),
      ...(values.disable && { enabled: false }),
      ...(values.sync && { syncBeforeRun: true }),
      ...(values["no-sync"] && { syncBeforeRun: false }),
      ...(values.permissions !== undefined && { permissions: permissionsFlag(values.permissions) }),
      ...(values.after !== undefined && { triggerAfter: csv(values.after) ?? [] }),
    })
    if (updated) Runner.refreshAgentConfig(updated)
    return console.log(JSON.stringify(updated, null, 2))
  }

  if (command === "agent run") {
    const agent = requireAgent(positionals[2])
    console.log(`Running ${agent.name} with ${agent.model || "the default model"}…`)
    const run = await Runner.run(agent)
    console.log(`\n${run.status.toUpperCase()} in ${Math.round(((run.finishedAt ?? Date.now()) - run.startedAt) / 1000)} s, $${run.cost.toFixed(4)}, ${run.tokensIn} in / ${run.tokensOut} out`)
    if (run.notes) console.log(run.notes)
    if (run.error) console.log(`Error: ${run.error}`)
    return console.log(`\n${run.reply}`)
  }

  if (command === "list" || positionals[0] === "list") {
    return Store.projects().forEach((project) => {
      console.log(`${project.name}  ${project.repo}  (base ${project.baseBranch})`)
      Store.agents(project.id).map(Loop.view).forEach((agent) => {
        const status = agent.running ? "running" : agent.lastRun?.status ?? "never run"
        console.log(`  ${agent.name.padEnd(20)} ${agent.role.padEnd(14)} every ${String(agent.intervalMinutes).padStart(4)} min  ${(agent.model || "default").padEnd(36)} ${agent.enabled ? status : "paused"}`)
      })
    })
  }

  if (command === "models" || positionals[0] === "models") return Loop.models().forEach((model) => console.log(model))

  console.log(usage)
  process.exit(1)
}

function permissionsFlag(value?: string) {
  if (value === undefined) return undefined
  if (value === "readonly" || value === "builder" || value === "full") return value
  throw new Error("--permissions must be readonly, builder or full")
}

function requireAgent(name?: string) {
  const agent = name ? Store.agent(name) : undefined
  if (!agent) throw new Error(`Agent ${name ?? ""} not found`)
  return agent
}
