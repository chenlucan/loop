import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { Store } from "./store.ts"
import { Runner, running } from "./runner.ts"

const run = promisify(execFile)
const opencode = process.env.LOOP_OPENCODE ?? "opencode"

export type ThreadItem =
  | { kind: "user"; text: string; scheduled: boolean; time: number }
  | { kind: "assistant"; text: string; time: number }
  | { kind: "tool"; id: string; name: string; status: string; detail: string; output: string; time: number }
  | { kind: "event"; text: string; time: number }

// An agent's conversation is its OpenCode session; Loop reads it from the OpenCode server rather than keeping a copy.
export const Thread = {
  async read(agentId: string): Promise<ThreadItem[]> {
    const agent = Store.agent(agentId)
    if (!agent) throw new Error("Not found")
    const response = await api("GET", `/api/session/${Runner.sessionID(agent)}/message`).catch(() => undefined)
    // No session yet means the agent has never run.
    if (!response) return []
    const messages = (JSON.parse(response) as { data?: Message[] }).data ?? []
    // OpenCode stores each tool call and text part as it happens, so this is live while the agent runs.
    return messages.toReversed().flatMap((message) => toItems(message, agent.name))
  },

  // A message to a running agent joins its live run; to an idle agent it starts a run with that message.
  async send(agentId: string, text: string) {
    const agent = Store.agent(agentId)
    if (!agent) throw new Error("Not found")
    if (!text.trim()) throw new Error("Message is empty")
    if (running.has(agent.id)) {
      await api("POST", `/api/session/${Runner.sessionID(agent)}/prompt`, JSON.stringify({ text }))
      return { delivered: "live" as const }
    }
    Runner.run(agent, { message: text }).catch((error) => console.error(`[loop] ${agent.name}:`, error))
    return { delivered: "new-run" as const }
  },
}

async function api(method: string, path: string, data?: string) {
  const result = await run(opencode, ["api", method, path, ...(data ? ["--data", data] : [])], { timeout: 30_000, maxBuffer: 64 * 1024 * 1024 })
  return result.stdout
}

type Part = { type?: string; id?: string; text?: string; name?: string; state?: { status?: string; input?: Record<string, unknown>; content?: { type?: string; text?: string }[] } }
type Message = { type?: string; text?: string; outcome?: string; time?: { created?: number }; content?: Part[] | string }

function toItems(message: Message, agentName: string): ThreadItem[] {
  const time = message.time?.created ?? 0
  if (message.type === "user") {
    const text = message.text ?? ""
    // Chat runs wrap the user's words with Loop's reminder (see buildChatPrompt); show only the words.
    const chat = text.match(/^Message from your human lead:\n\n([\s\S]*?)\n\n\(You are [\s\S]*\)$/)
    return [{ kind: "user", text: chat ? chat[1] : text, scheduled: !chat && text.startsWith(`You are "${agentName}"`), time }]
  }
  if (message.type === "assistant" && Array.isArray(message.content)) {
    return message.content.flatMap((part): ThreadItem[] => {
      if (part.type === "text" && part.text?.trim()) return [{ kind: "assistant", text: part.text, time }]
      if (part.type === "tool")
        return [
          {
            kind: "tool",
            id: part.id ?? "",
            name: part.name ?? "tool",
            status: part.state?.status ?? "",
            detail: toolDetail(part.state?.input ?? {}),
            output: (part.state?.content ?? []).map((item) => item.text ?? "").join("\n").slice(0, 4000),
            time,
          },
        ]
      return []
    })
  }
  if (message.type === "idle") return message.outcome && message.outcome !== "succeeded" ? [{ kind: "event", text: `Run ${message.outcome}`, time }] : []
  return []
}

// The one argument that says what a tool call did: the command, the file, or the search.
function toolDetail(input: Record<string, unknown>) {
  const value = ["command", "filePath", "path", "pattern", "url", "query", "description"].map((key) => input[key]).find((item) => typeof item === "string")
  return typeof value === "string" ? value : JSON.stringify(input).slice(0, 300)
}
