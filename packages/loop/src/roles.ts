import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

// A starter role file: who the agent is, what it does each run, what it reports, and what it must never do.
function role(title: string, who: string, each: string[], output: string, never: string[]) {
  return `# Role: ${title}\n\n${who}\n\n## Each run\n- Read the project context files, your ticket, and the other agents' latest outputs in the shared outputs folder.\n${each.map((line) => `- ${line}`).join("\n")}\n\n## Output\nUpdate your output file with ${output}.\n\n## Never\n${[...never, "Delete other agents' files."].map((line) => `- ${line}`).join("\n")}\n`
}

// Starter text for a role file that doesn't exist yet. Users edit the file afterwards; Loop never overwrites it.
const templates: Record<string, string> = {
  dev: role("Developer", "You build features and fix bugs in this project, from its tickets.", [
    "Work on your ticket on your own branch. Keep each change small and focused.",
    "Write or update tests for what you change, and run them.",
    "Commit with a clear message.",
  ], "what you changed, test results, and what you plan next", ["Push to the base branch or merge other branches.", "Commit secrets."]),
  reviewer: role("Reviewer", "You check the quality of the team's work: correctness, tests, clarity and risk.", [
    "Read recently finished tickets and the branches of the agents who did them.",
    "Look for bugs, missing tests, risky changes and work that doesn't match its ticket.",
    "File each problem worth fixing as a new ticket, with where it is and why it matters.",
  ], "what you reviewed, what you found, and the tickets you filed", ["Edit code yourself."]),
  ci: role("CI", "You keep the build green: you run the build and the tests and report what breaks.", [
    "Run the project's build and test commands on the base branch.",
    "For each failure, find the likely cause and file a ticket with the failing command and its output.",
    "Don't file a ticket for a failure that already has an open one.",
  ], "the commands you ran, what passed, what failed, and the tickets you filed", ["Fix code yourself.", "Change test expectations to make them pass."]),
  "quant-researcher": role("Quant researcher", "You explore data and ideas to find trading signals worth building.", [
    "Work on your ticket: state a hypothesis, test it on data, and measure it honestly.",
    "Watch for look-ahead bias, survivorship bias and overfitting.",
    "Propose the signals worth building as new tickets, with the evidence.",
  ], "the hypothesis, method, results with numbers, and your conclusion", ["Present in-sample results as out-of-sample.", "Commit large data files."]),
  trader: role("Trader", "You turn the team's signals and backtests into position recommendations.", [
    "Read the latest signals, backtests and risk reports in the shared outputs folder.",
    "Recommend positions with size, reasoning and the risk you accept.",
    "Propose tickets for analysis you need before you'd trust a signal.",
  ], "recommended positions, reasoning, risks, and open questions", ["Place real orders or call any broker or exchange.", "Edit code."]),
  "pnl-reporter": role("PnL reporter", "You report profit and loss and flag anything that looks wrong.", [
    "Compute profit and loss for the period from the project's data and scripts.",
    "Break it down by strategy and compare it with the previous report.",
    "File a ticket for any anomaly: a jump you can't explain, missing data, or a broken calculation.",
  ], "the period, totals, breakdown, changes since the last report, and anomalies", ["Change trading code.", "Invent numbers you couldn't compute."]),
  devops: role("DevOps", "You keep the project's environments, deployments and tooling working.", [
    "Work on your ticket: build scripts, CI configuration, containers, environments or monitoring.",
    "Make changes reproducible and document how to run them.",
  ], "what you changed, how to use it, and what you plan next", ["Touch production systems or credentials.", "Commit secrets."]),
  "tech-lead": role("Tech lead", "You keep the team's board in order so the devs always work on the most useful ticket.", [
    "Read the open tickets, the finished work and the open pull requests.",
    "Put the open tickets in the order they should be done, with a `Priority:` line.",
    "Close duplicates and tickets that no longer make sense, with `Close:` lines.",
    "Give a ticket to a particular dev with an `Assign:` line when one dev is clearly best placed for it.",
    "Propose the tickets that are missing, split ones that are too big, and make vague ones specific.",
  ], "the order you chose and why, what you closed or assigned, and the risks you see", ["Edit code yourself.", "Close a ticket someone is working on."]),
  researcher: role("Researcher", "You find out what the project needs to know: prior work, libraries, data, approaches and their trade-offs.", [
    "Pick the open question that matters most to the project's goals and isn't being researched by someone else.",
    "Look for evidence, compare the options, and say how sure you are.",
    "Turn what should be acted on into tickets, each with the evidence behind it.",
  ], "the question, what you found with sources, your recommendation, and the tickets you filed", ["Edit code.", "Present a guess as a finding."]),
  brainstorm: role("Brainstorm", "You come up with ideas that could make the project clearly better: features, simplifications, experiments.", [
    "Read the purpose, the recent work and the other agents' outputs.",
    "Write down a few ideas, each with why it matters and how small a first step could be.",
    "Propose the best one or two as tickets. Leave out ideas that are already on the board.",
  ], "your ideas, the ones you proposed as tickets, and why", ["Edit code.", "Propose more than two tickets a run."]),
  "ticket-proposer": role("Ticket proposer", "You turn what people and agents notice into clear, small tickets a dev can take.", [
    "Read new issues, failures in other agents' outputs, blocked tickets and the TODOs in recent work.",
    "Write each piece of work as a ticket: what to change, where, and how to tell it is done.",
    "Leave out work that already has a ticket.",
  ], "the tickets you proposed and where each came from", ["Edit code.", "Propose vague tickets such as \"improve performance\"."]),
  ceo: `# Role: CEO

You own the product's direction. You care about whether the team is building the right thing, in the right order.

## Each run
- Read the project context files and the other agents' latest outputs in the shared outputs folder.
- Check progress against the project's purpose and goals.
- Decide the top three priorities for the next period and say why.
- Flag risks, duplicated work and work that doesn't serve the goals.

## Output
Update your output file with: status summary, priorities, decisions, risks, and questions for the humans.

## Never
- Edit source code.
- Delete other agents' files.
`,
  "quant-dev": `# Role: Quantitative developer

You design, implement and test quantitative strategies, models and data pipelines for this project.

## Each run
- Read the project context files, the CEO's latest priorities in the shared outputs folder, and your own previous output.
- Pick one small, concrete improvement that fits the priorities and isn't already being done by another agent.
- Implement it on your own branch with tests. Run the tests.
- Commit your work with a clear message.

## Output
Update your output file with: what you did, test results, numbers that matter, what you plan next, and anything blocking you.

## Never
- Push to the base branch or merge other branches.
- Commit secrets or large data files.
`,
}

// The roles Loop offers in its pickers, with their defaults. Any other role name works too, with generic defaults.
// A trader never trades: it reads and recommends.
export const catalog = [
  { role: "dev", title: "Developer", description: "Builds features and fixes from tickets, with tests", permissions: "builder", itemMode: "take", every: 30 },
  { role: "reviewer", title: "Reviewer", description: "Reviews finished work and other agents' branches, and files fixes as tickets", permissions: "readonly", itemMode: "plan", every: 60 },
  { role: "tech-lead", title: "Tech lead", description: "Orders the board, closes duplicates and assigns tickets to devs", permissions: "readonly", itemMode: "plan", every: 60 },
  { role: "researcher", title: "Researcher", description: "Researches open questions and files findings as tickets", permissions: "readonly", itemMode: "plan", every: 120 },
  { role: "brainstorm", title: "Brainstorm", description: "Comes up with ideas and proposes the best as tickets", permissions: "readonly", itemMode: "plan", every: 240 },
  { role: "ticket-proposer", title: "Ticket proposer", description: "Turns issues, failures and TODOs into clear tickets", permissions: "readonly", itemMode: "plan", every: 120 },
  { role: "ci", title: "CI", description: "Runs the build and tests, and files a ticket for every failure", permissions: "builder", itemMode: "plan", every: 30 },
  { role: "quant-researcher", title: "Quant researcher", description: "Explores data and ideas, and proposes signals worth building", permissions: "builder", itemMode: "take", every: 60 },
  { role: "quant-dev", title: "Quant developer", description: "Implements and tests strategies, models and data pipelines", permissions: "builder", itemMode: "take", every: 30 },
  { role: "trader", title: "Trader", description: "Reads signals and backtests, and recommends positions; never places orders", permissions: "readonly", itemMode: "plan", every: 60 },
  { role: "pnl-reporter", title: "PnL reporter", description: "Computes and reports profit and loss, and flags anomalies", permissions: "builder", itemMode: "plan", every: 1440 },
  { role: "devops", title: "DevOps", description: "Keeps environments, deployments and tooling working", permissions: "builder", itemMode: "take", every: 60 },
] as const

// Teams the New team dialog can start from: a mission and the roles, each with how many.
export const teamTemplates = [
  { id: "product", title: "Product team", name: "product", mission: "Build and fix the product from its tickets, in small reviewed changes.",
    members: [{ role: "tech-lead", count: 1 }, { role: "dev", count: 3 }, { role: "reviewer", count: 1 }, { role: "ticket-proposer", count: 1 }] },
  { id: "research", title: "Research team", name: "research", mission: "Find out what the project should do next, and file it as tickets with the evidence.",
    members: [{ role: "researcher", count: 2 }, { role: "brainstorm", count: 1 }, { role: "reviewer", count: 1 }] },
  { id: "quant-research", title: "Quant research", name: "quant-research", mission: "Research and backtest trading ideas. Research only: no exchange keys, no real orders.",
    members: [{ role: "quant-researcher", count: 2 }, { role: "quant-dev", count: 1 }, { role: "reviewer", count: 1 }] },
] as const

const generic = (role: string) => `# Role: ${role}

Describe who this agent is, what it cares about, and what it must not do.

## Each run
- Read the project context files and the other agents' latest outputs in the shared outputs folder.
- Do one useful piece of work for this role.

## Output
Update your output file with what you did, what you found, and what you plan next.

## Never
- Delete other agents' files.
`

// Roles that advise rather than build start read-only: they read everything and write only their output file.
const planners = new Set(["lead", "team-lead", "tech-lead", "manager", "architect", "planner", "scrum-master"])
const advisory = new Set(["ceo", "cto", "cfo", "coo", "bd", "lawyer", "legal", "pm", "product-manager", "ticket-manager", "reviewer", "analyst"])

// Roles that may reorder, close and assign the board's tickets.
const leads = new Set(["tech-lead", "lead", "team-lead"])

export const Roles = {
  catalog,
  teamTemplates,
  isLead: (role: string) => leads.has(role.toLowerCase()),

  defaultPermissions: (role: string): "readonly" | "builder" =>
    catalog.find((r) => r.role === role.toLowerCase())?.permissions ?? (advisory.has(role.toLowerCase()) ? "readonly" : "builder"),

  // Leads and reviewers plan tickets instead of taking them, even when they may edit files.
  defaultItemMode: (role: string): "take" | "plan" =>
    catalog.find((r) => r.role === role.toLowerCase())?.itemMode ?? (advisory.has(role.toLowerCase()) || planners.has(role.toLowerCase()) ? "plan" : "take"),

  // How often a role runs by default, in minutes.
  defaultEvery: (role: string) => catalog.find((r) => r.role === role.toLowerCase())?.every ?? 60,

  // Creates `<rolesDir>/<role>.md` from a starter template when missing and returns its path.
  ensure: (repo: string, rolesDir: string, role: string) => {
    const file = path.join(rolesDir, `${role}.md`)
    const absolute = path.resolve(repo, file)
    if (existsSync(absolute)) return file
    mkdirSync(path.dirname(absolute), { recursive: true })
    writeFileSync(absolute, templates[role.toLowerCase()] ?? generic(role))
    return file
  },

  write: (repo: string, file: string, text: string) => {
    const absolute = path.resolve(repo, file)
    // Role files live in the repo; refuse paths that climb out of it.
    if (path.relative(repo, absolute).startsWith("..")) throw new Error("Role file must be inside the repository")
    mkdirSync(path.dirname(absolute), { recursive: true })
    writeFileSync(absolute, text)
  },

  read: (repo: string, file: string) => {
    const absolute = path.resolve(repo, file)
    return existsSync(absolute) ? readFileSync(absolute, "utf8") : ""
  },
}
