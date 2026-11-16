/**
 * Long-term memory for the main and worker Sessions, kept by the deployment's Gateway (`/v1/memory/*` on the host in
 * `EVERROOM_MEMORY_URL`, authenticated by `EVERROOM_MEMORY_TOKEN`).
 *
 * Every Session's system prompt carries a card of the facts worth remembering, a worker Session also gets the memory that
 * belongs to its ticket, and the Sessions may search the store. Without the two variables this is off and costs nothing:
 * DSH itself has no memory beyond a Session's own transcript.
 */
import { z } from 'zod'
import type { Ticket } from '../core/index.ts'
import type { Tool } from './tools/tool.ts'

/** Same shape as `tools/tool.ts` declares, defined here because importing that module at load time closes its import cycle. */
const defineTool = <S extends z.ZodType>(definition: { name: string; description: string; schema: S
  execute: (args: z.infer<S>, signal: AbortSignal) => Promise<unknown> }): Tool => definition as unknown as Tool

/** A request that takes longer than this is skipped: a prompt must not wait on the Gateway. */
const TIMEOUT_MS = 1500
const CARD_LIMIT = 10
/** How much memory text a prompt may carry, in characters; older items are dropped rather than the whole prompt growing. */
const CARD_CHARS = 1600
const RECALL_LIMIT = 4
const RECALL_CHARS = 700
/** How often the card is refetched so a fact written in one turn reaches the next one. */
const REFRESH_MS = 60_000

export interface MemoryItem {
  id: string
  type: string
  subject: string
  text: string
  pinned?: boolean
  updated_at?: number
}

const MemoryTypeSchema = z.enum(['person', 'preference', 'fact', 'decision', 'project'])

/** Trims `lines` to `max` characters, keeping their order, and says how many were left out. */
function bound(lines: string[], max: number): string {
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    if (used + line.length + 1 > max) break
    kept.push(line)
    used += line.length + 1
  }
  const rest = lines.length - kept.length
  return kept.join('\n') + (rest > 0 ? `\n（另有 ${rest} 条记忆未列出，需要时用 memory_search 查）` : '')
}

/**
 * The Gateway's memory as a Session sees it: the card in every prompt, the recall collected for a ticket before its worker
 * starts, the tools that search, write and forget, and the task memory written when a ticket ends.
 */
export class AgentMemory {
  private readonly base = process.env.EVERROOM_MEMORY_URL?.replace(/\/+$/, '') || undefined
  private readonly token = process.env.EVERROOM_MEMORY_TOKEN || undefined
  private card: { id: string; line: string }[] = []
  /** Per-ticket recall text, filled once when the worker Session starts. */
  private readonly recalls = new Map<string, string>()
  private readonly preparing = new Set<string>()
  private timer: ReturnType<typeof setInterval> | undefined
  private disposed = false
  private warned = false
  constructor(private readonly log: (line: string) => void = () => {}) {
    if (!this.enabled) return
    void this.refresh()
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS)
    this.timer.unref?.()
  }
  get enabled(): boolean { return this.base !== undefined && this.token !== undefined }

  private async request(path: string, init: RequestInit = {}): Promise<Record<string, unknown> | undefined> {
    if (!this.base || !this.token) return undefined
    try {
      const response = await fetch(`${this.base}${path}`, {
        ...init, signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { 'content-type': 'application/json', 'x-everroom-memory': this.token, ...(init.headers as Record<string, string> | undefined) },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return await response.json() as Record<string, unknown>
    } catch (error) {
      // 记忆坏了不能拖垮对话：只记第一次，之后静默重试。
      if (!this.warned) { this.warned = true; this.log(`dsh-superagent: memory unavailable: ${String((error as Error)?.message || error)}`) }
      return undefined
    }
  }

  private format(items: MemoryItem[]): string[] {
    return items.map(item => `- [${item.type}] ${item.subject}：${item.text}`)
  }

  /** Refetches the card every Session carries. A failure leaves the last card in place. */
  async refresh(): Promise<void> {
    if (!this.enabled || this.disposed) return
    const body = await this.request(`/v1/memory/card?limit=${CARD_LIMIT}`)
    const items = Array.isArray(body?.items) ? body.items as MemoryItem[] : undefined
    if (!items) return
    this.card = items.slice(0, CARD_LIMIT).map(item => ({ id: item.id, line: this.format([item])[0]! }))
    this.warned = false
  }

  /** Text appended to a Session's prompt: the card, and for a worker Session what its ticket is about. */
  text(ticket?: Ticket): string {
    if (!this.enabled) return ''
    const parts: string[] = []
    if (this.card.length) {
      parts.push(`## 长期记忆\n之前记住的事，可能过时；与用户当次说的话冲突时，以当次为准。\n${bound(this.card.map(item => item.line), CARD_CHARS)}`)
    }
    const recall = ticket ? this.recalls.get(ticket.id) : undefined
    if (recall) parts.push(`## 这张工单相关的记忆\n${recall}`)
    return parts.length ? `\n\n${parts.join('\n\n')}` : ''
  }

  /** Full-text search of the store; `type` narrows it to one kind, empty `query` returns the most recent of that kind. */
  async search(query: string, limit = 6, type?: string): Promise<MemoryItem[]> {
    const params = new URLSearchParams({ q: query, limit: String(limit) })
    if (type) params.set('type', type)
    const body = await this.request(`/v1/memory/search?${params.toString()}`)
    return Array.isArray(body?.items) ? body.items as MemoryItem[] : []
  }

  /**
   * Collects what a fresh worker Session should know beyond the card: memory matching its ticket, then the few tasks most
   * recently finished. Both are best-effort; the Session runs without them when the store does not answer in time.
   */
  async prepare(ticket: Ticket): Promise<void> {
    if (!this.enabled || this.disposed || this.recalls.has(ticket.id) || this.preparing.has(ticket.id)) return
    this.preparing.add(ticket.id)
    try {
      const seen = new Set(this.card.map(item => item.id))
      const lines: string[] = []
      const title = ticket.title.trim()
      if ([...title].length >= 3) {
        for (const item of await this.search(title, RECALL_LIMIT)) {
          if (seen.has(item.id)) continue
          seen.add(item.id)
          lines.push(...this.format([item]))
        }
      }
      for (const item of await this.search('', RECALL_LIMIT, 'task')) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        lines.push(...this.format([item]))
      }
      if (lines.length) this.recalls.set(ticket.id, bound(lines, RECALL_CHARS))
    } finally {
      this.preparing.delete(ticket.id)
    }
  }

  /** Writes one fact, superseding whatever had the same subject, then refetches the card so the next turn sees it. */
  async remember(fields: { subject: string; text: string; type?: string; pinned?: boolean; source?: string
    provenance?: Record<string, unknown> }): Promise<{ id?: string; created?: boolean }> {
    const body = await this.request('/v1/memory/remember', { method: 'POST', body: JSON.stringify(fields) })
    if (!body?.ok) return {}
    void this.refresh()
    const item = body.item as MemoryItem | undefined
    return { id: item?.id, created: body.created === true }
  }

  async forget(id: string, mode: 'wrong' | 'delete' = 'wrong'): Promise<boolean> {
    const body = await this.request('/v1/memory/forget', { method: 'POST', body: JSON.stringify({ id, mode }) })
    if (!body?.ok) return false
    void this.refresh()
    return true
  }

  /**
   * Writes how a ticket ended, as a task memory its later work can recall. The summary is the worker's own last report, cut
   * short: this is a pointer back to what was done, not a place to keep the work itself.
   */
  recordTicketEnd(ticket: Ticket): void {
    if (!this.enabled || this.disposed || !ticket.ended) return
    const report = ticket.assignments.findLast(assignment => assignment.report)?.report
    const outcome = ticket.ended.outcome
    const summary = report?.summary?.replace(/\s+/g, ' ').trim().slice(0, 220)
    const reason = ticket.ended.reason?.replace(/\s+/g, ' ').trim().slice(0, 120)
    const text = [ticket.title, `${outcome}${reason ? `：${reason}` : ''}`, summary].filter(Boolean).join('｜')
    void this.remember({ subject: `ticket:${ticket.id}`, text, type: 'task', source: 'ticket',
      provenance: { ticket_id: ticket.id, trigger_id: ticket.origin.triggerId } }).catch(() => {})
  }

  /** The tools a Session gets: search for everyone, writing and forgetting for the main Session only. */
  tools(ticket?: Ticket): Tool[] {
    if (!this.enabled) return []
    const list: Tool[] = [defineTool({
      name: 'memory_search',
      description: 'Search the long-term memory kept across sessions: who the person is, their preferences, decisions, projects and past tasks. '
        + 'Search before assuming something was never said. Returns items with id, type, subject and text.',
      schema: z.object({
        query: z.string().describe('Keywords in the language they were written in. A whole sentence matches poorly; use its main words.'),
        limit: z.number().int().min(1).max(10).optional().describe('How many items, 6 at most by default.'),
      }).strict(),
      execute: async (args) => {
        const items = await this.search(args.query, args.limit ?? 6)
        return { items: items.map(item => ({ id: item.id, type: item.type, subject: item.subject, text: item.text })) }
      },
    })]
    if (ticket) return list
    list.push(defineTool({
      name: 'memory_remember',
      description: 'Remember one durable fact about the person or their work: who someone is, how they want things done, a decision, a project. '
        + 'Write one fact per subject in one short sentence; a later call with the same subject replaces it. '
        + 'Never record task progress, conversation details, or anything only useful this once.',
      schema: z.object({
        subject: z.string().min(1).describe('What this fact is about, short and stable, such as 笔记存放位置. The same subject replaces the earlier fact.'),
        text: z.string().min(1).max(300).describe('The fact itself, one sentence in the language the person used.'),
        type: MemoryTypeSchema.default('fact'),
        pinned: z.boolean().optional().describe('Keep it in every session\'s memory card, not only among the recent ones.'),
      }).strict(),
      execute: async (args) => {
        const saved = await this.remember({ ...args, source: 'session' })
        return saved.id ? { saved: true, id: saved.id, replaced: saved.created === false } : { saved: false, reason: 'memory store unavailable' }
      },
    }), defineTool({
      name: 'memory_forget',
      description: 'Drop a memory that is wrong or no longer true. Marking it wrong keeps the row out of every later recall; deleting removes it.',
      schema: z.object({
        id: z.string().min(1).describe('The item id memory_search returned.'),
        mode: z.enum(['wrong', 'delete']).default('wrong').describe('wrong keeps the record but never recalls it; delete removes it.'),
      }).strict(),
      execute: async (args) => ({ forgotten: await this.forget(args.id, args.mode) }),
    }))
    return list
  }

  dispose(): void {
    this.disposed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.recalls.clear()
  }
}
