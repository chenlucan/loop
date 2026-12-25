import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

// Starter text for a role file that doesn't exist yet. Users edit the file afterwards; Loop never overwrites it.
const templates: Record<string, string> = {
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

export const Roles = {
  defaultPermissions: (role: string) => (advisory.has(role.toLowerCase()) ? ("readonly" as const) : ("builder" as const)),

  // Leads and reviewers plan the board instead of taking items, even when they may edit files.
  defaultItemMode: (role: string) => (advisory.has(role.toLowerCase()) || planners.has(role.toLowerCase()) ? ("plan" as const) : ("take" as const)),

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
