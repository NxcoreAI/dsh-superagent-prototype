/**
 * Long-term memory for the main and worker Sessions, kept by the deployment's Gateway (`/v1/memory/*` on the host in
 * `EVERROOM_MEMORY_URL`, authenticated by `EVERROOM_MEMORY_TOKEN`).
 *
 * Every Session's system prompt carries a card of the facts worth remembering, a worker Session also gets the memory that
 * belongs to its ticket, and the Sessions may search the store. Without the two variables this is off and costs nothing:
 * DSH itself has no memory beyond a Session's own transcript.
 */
import { readFileSync } from 'node:fs'
import { z } from 'zod'
import type { Ticket } from '../core/index.ts'
import type { Tool } from './tools/tool.ts'

/** Same shape as `tools/tool.ts` declares, defined here because importing that module at load time closes its import cycle. */
const defineTool = <S extends z.ZodType>(definition: { name: string; description: string; schema: S
  execute: (args: z.infer<S>, signal: AbortSignal) => Promise<unknown> }): Tool => definition as unknown as Tool

/** A request that takes longer than this is skipped: a prompt must not wait on the Gateway. */
const TIMEOUT_MS = 1500
const CARD_LIMIT = 10
/** How much memory text a prompt may carry, in characters; older items are dropped rather than the whole prompt growing.
 *  The Gateway's `/v1/memory/card` answers with the budget for the current model (`chars`); this is only its fallback. */
const CARD_CHARS = 1600
const RECALL_LIMIT = 4
const RECALL_CHARS = 700
/** 「自上次以来」的上限：这一段是背景，不能盖过用户当次说的话。 */
const SINCE_CHARS = 600
/** How often the card is refetched so a fact written in one turn reaches the next one. */
const REFRESH_MS = 60_000

export interface MemoryItem {
  id: string
  type: string
  subject: string
  text: string
  object?: string
  object_id?: string
  slot?: string
  statement?: string
  status?: string
  confidence?: number
  evidence?: { ref?: unknown; quote?: string; at?: number }[]
  pinned?: boolean
  updated_at?: number
}

export interface MemoryEvent {
  id: string
  kind: string
  at: number
  day: string
  title: string
  detail?: string
  due_at?: number | null
  done?: boolean
}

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
  /** 记忆卡的字符预算：网关按模型上下文分档给（card 响应的 chars），拿不到才退回 CARD_CHARS。 */
  private cardChars = CARD_CHARS
  /** 这个人自己定下的规则（hippo 的 user rule），由网关渲染好；它不进卡片，也不被预算裁剪。 */
  private rulesText = ''
  /** 这一轮该带上的记忆：挑哪些、带多少由网关那边 hippo 自己算，这里只放渲染好的正文。 */
  private contextText = ''
  /** 「自上次以来」：一天生成一次，首次要等模型，所以单独用长一点的超时。 */
  private since = { text: '', at: 0 }
  private sinceLoading = false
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
  get enabled(): boolean { return Boolean(process.env.EVERROOM_MEMORY_ENDPOINT) || (this.base !== undefined && this.token !== undefined) }

  /** 网关重启会换端口和口令；优先读它每次启动重写的 endpoint 文件。 */
  private currentEndpoint(): { base?: string; token?: string } {
    const file = process.env.EVERROOM_MEMORY_ENDPOINT
    if (file) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as { url?: string; token?: string }
        if (parsed?.url && parsed?.token) {
          return { base: String(parsed.url).replace(/\/+$/, ''), token: String(parsed.token) }
        }
      } catch { /* 文件还没写、被删了，退回环境变量 */ }
    }
    return { base: this.base, token: this.token }
  }

  private async request(path: string, init: RequestInit = {}, timeoutMs = TIMEOUT_MS): Promise<Record<string, unknown> | undefined> {
    const { base, token } = this.currentEndpoint()
    if (!base || !token) return undefined
    try {
      const response = await fetch(`${base}${path}`, {
        ...init, signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/json', 'x-everroom-memory': token, ...(init.headers as Record<string, string> | undefined) },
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
    return items.map(item => {
      const line = `- [${item.type}] ${item.subject}：${item.text}`
      return item.status === 'conflict' ? `${line}（另有冲突说法，待用户确认）` : line
    })
  }

  /** Refetches the card every Session carries. A failure leaves the last card in place. */
  async refresh(): Promise<void> {
    if (!this.enabled || this.disposed) return
    const body = await this.request(`/v1/memory/card?limit=${CARD_LIMIT}`)
    const items = Array.isArray(body?.items) ? body.items as MemoryItem[] : undefined
    if (items) {
      // 网关按模型上下文分档给预算（提示词预算的控制面）；没给才用本地兜底。
      const chars = Number(body?.chars)
      this.cardChars = Number.isFinite(chars) && chars > 0 ? chars : CARD_CHARS
      this.card = items.slice(0, CARD_LIMIT).map(item => ({ id: item.id, line: this.format([item])[0]! }))
      this.warned = false
    }
    // 规则和这一轮的记忆都要在下一轮之前到位；两个一起发，不叠超时。
    await Promise.all([this.refreshRules(), this.refreshContext()])
    void this.refreshSince()
  }

  /** 规则只有人定的那几条：每轮必在，不截断。 */
  private async refreshRules(): Promise<void> {
    if (!this.enabled || this.disposed) return
    const body = await this.request('/v1/memory/rules')
    if (typeof body?.text === 'string') this.rulesText = body.text.trim()
  }

  /** 这一轮的记忆：网关用 hippo 的排名和预算挑好、渲染好，这里不再自己截断。 */
  private async refreshContext(): Promise<void> {
    if (!this.enabled || this.disposed) return
    const body = await this.request('/v1/memory/context')
    if (typeof body?.text === 'string') this.contextText = body.text.trim()
  }

  /**
   * 「自上次以来」由 Gateway 懒生成并缓存一天，第一次可能要等模型几秒到几十秒：这里不阻塞，
   * 先生成、下一轮再拼进提示词。生成失败时 Gateway 会退回几条确定性事实，仍为空就干脆不写。
   */
  private async refreshSince(): Promise<void> {
    if (!this.enabled || this.disposed || this.sinceLoading) return
    if (this.since.text && Date.now() - this.since.at < 30 * 60_000) return
    this.sinceLoading = true
    try {
      const body = await this.request('/v1/memory/since', {}, 25_000)
      const text = typeof body?.text === 'string' ? body.text.trim() : ''
      if (text) this.since = { text, at: Date.now() }
    } finally {
      this.sinceLoading = false
    }
  }

  /** Text appended to a Session's prompt: the card, and for a worker Session what its ticket is about. */
  text(ticket?: Ticket): string {
    if (!this.enabled) return ''
    const parts: string[] = []
    // 规则（我是谁）在最前面：它是这个人定下的，不跟记忆抢位置，也不被裁。
    if (this.rulesText) parts.push(this.rulesText)
    if (this.contextText) parts.push(this.contextText)
    if (this.since.text) {
      const text = [...this.since.text].slice(0, SINCE_CHARS).join('')
      parts.push(`## 自上次以来\n${text}\n（这是背景，不是用户刚说的话。需要细节用 memory_search 或聊天记录工具。）`)
    }
    const recall = ticket ? this.recalls.get(ticket.id) : undefined
    if (recall) parts.push(`## 这张工单相关的记忆\n${recall}`)
    return parts.length ? `\n\n${parts.join('\n\n')}` : ''
  }

  /** Full-text search of the store; `type` narrows it to one kind, empty `query` returns the most recent of that kind. */
  async search(query: string, limit = 6, type?: string, object?: string): Promise<MemoryItem[]> {
    const params = new URLSearchParams({ q: query, limit: String(limit) })
    if (type) params.set('type', type)
    if (object) params.set('object', object)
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
  async remember(fields: {
    object?: string; object_id?: string; slot?: string; statement?: string
    evidence?: { ref?: unknown; quote?: string; at?: number }[]
    subject?: string; text?: string; type?: string; pinned?: boolean; source?: string; confidence?: number
  }): Promise<{ id?: string; created?: boolean; merged?: boolean; conflict?: boolean; replaced?: boolean }> {
    const body = await this.request('/v1/memory/remember', { method: 'POST', body: JSON.stringify(fields) })
    if (!body?.ok) return {}
    void this.refresh()
    const item = body.item as MemoryItem | undefined
    return {
      id: item?.id, created: body.created === true, merged: body.merged === true,
      conflict: body.conflict === true, replaced: body.replaced === true,
    }
  }

  /** Events aggregated from records: chat sessions, commitments, capture summaries. */
  async timeline({ day, kind, limit = 20 }: { day?: string; kind?: string; limit?: number } = {}): Promise<MemoryEvent[]> {
    const params = new URLSearchParams({ limit: String(limit) })
    if (day) params.set('day', day)
    if (kind) params.set('kind', kind)
    const body = await this.request(`/v1/memory/events?${params.toString()}`)
    return Array.isArray(body?.items) ? body.items as MemoryEvent[] : []
  }

  /** A note goes to the feed only; it becomes memory only when the user confirms it. */
  async note(fields: { text: string; object?: string; object_id?: string; slot?: string }): Promise<{ id?: string }> {
    const body = await this.request('/v1/memory/note', { method: 'POST', body: JSON.stringify({ ...fields, source: 'session' }) })
    return { id: (body?.note as { id?: string } | undefined)?.id }
  }

  async forget(id: string, mode: 'wrong' | 'delete' = 'wrong'): Promise<boolean> {
    const body = await this.request('/v1/memory/forget', { method: 'POST', body: JSON.stringify({ id, mode }) })
    if (!body?.ok) return false
    void this.refresh()
    return true
  }

  /** Promotes a candidate the events keep confirming; the user does the same with one click in the feed. */
  async confirm(id: string): Promise<boolean> {
    const body = await this.request('/v1/memory/confirm', { method: 'POST', body: JSON.stringify({ id }) })
    if (!body?.ok) return false
    void this.refresh()
    return true
  }

  /** 精确查找：找「那个」，不是「相关的」。认不准就说认不准（ambiguous），不随便挑一条。 */
  async lookup(query: string, object?: string, objectId?: string): Promise<{ state: string; item?: MemoryItem; matches: MemoryItem[] }> {
    const params = new URLSearchParams({ q: query })
    if (object) params.set('object', object)
    if (objectId !== undefined) params.set('object_id', objectId)
    const body = await this.request(`/v1/memory/lookup?${params.toString()}`)
    return {
      state: typeof body?.state === 'string' ? body.state : 'missing',
      item: body?.item as MemoryItem | undefined,
      matches: Array.isArray(body?.matches) ? body.matches as MemoryItem[] : [],
    }
  }

  /** 翻休眠：弱下去的记忆不是删掉，是挪进休眠——常驻没有不等于没说过。 */
  async dormant(query = '', limit = 20): Promise<{ ok: boolean; items: Record<string, unknown>[] }> {
    const params = new URLSearchParams({ limit: String(limit) })
    if (query) params.set('q', query)
    const body = await this.request(`/v1/memory/dormant?${params.toString()}`)
    return { ok: body?.ok === true, items: Array.isArray(body?.items) ? body.items as Record<string, unknown>[] : [] }
  }

  /** 把休眠里的一条叫醒。 */
  async awaken(id: string): Promise<{ status: string }> {
    const body = await this.request('/v1/memory/awaken', { method: 'POST', body: JSON.stringify({ id }) })
    return { status: typeof body?.status === 'string' ? body.status : 'missing' }
  }

  /** 转正：未提升的升成常驻。返回几条真升了。 */
  async promote(ids: string[]): Promise<number> {
    const body = await this.request('/v1/memory/promote', { method: 'POST', body: JSON.stringify({ ids }) })
    if (typeof body?.promoted !== 'number') return 0
    void this.refresh()
    return body.promoted
  }

  /** Every Session gets the same tools. The one holding the evidence is the one who should write; a ticket's worker knows
   *  what it just verified far better than the main Session, which only reads its report. Writing is disciplined by the
   *  description below (four questions), not by taking the tool away. */
  tools(_ticket?: Ticket): Tool[] {
    if (!this.enabled) return []
    const list: Tool[] = [defineTool({
      name: 'memory_search',
      description: 'Search long-term memory: who the user is, their preferences, boundaries, decisions, projects, people and commitments. '
        + 'Search before assuming something was never said, and again when the topic changes. '
        + 'Memory gives conclusions; for chat text, screen history or an old session\'s原文 use the chat / phone / history tools.',
      schema: z.object({
        query: z.string().describe('Keywords in the language they were written in. A whole sentence matches poorly; use its main words.'),
        limit: z.number().int().min(1).max(10).optional().describe('How many items, 6 at most by default.'),
        object: z.enum(['me', 'person', 'project', 'matter', 'term']).optional()
          .describe('Narrow to one kind of thing the memory is about.'),
      }).strict(),
      execute: async (args) => {
        const items = await this.search(args.query, args.limit ?? 6, undefined, args.object)
        return { items: items.map(item => ({
          id: item.id, object: item.object, object_id: item.object_id, slot: item.slot,
          status: item.status, statement: item.statement, type: item.type,
        })) }
      },
    }), defineTool({
      name: 'memory_timeline',
      description: '这台电脑上确定性聚合出来的事件：和谁聊了多久、你说过哪些带期限的话、采集到的摘要。'
        + '问「上周跟谁有来往」「我答应过什么」时先查它，需要原话再往下查聊天记录工具。',
      schema: z.object({
        day: z.string().optional().describe('哪一天，YYYY-MM-DD；不传就是最近的。'),
        kind: z.enum(['chat_session', 'commitment', 'capture']).optional(),
        limit: z.number().int().min(1).max(60).optional().describe('默认 20 条。'),
      }).strict(),
      execute: async (args) => {
        const items = await this.timeline(args)
        return { items: items.map(event => ({
          id: event.id, kind: event.kind, day: event.day, title: event.title,
          detail: event.detail, due_at: event.due_at, done: event.done,
        })) }
      },
    })]
    list.push(defineTool({
      name: 'memory_remember',
      description: [
        '记住一件以后会影响判断的事。写之前先用 memory_search 查同一对象、同一槽位：同槽位只会更新或标冲突，不会多出一条。',
        '要不要写，看四件事：',
        '1. 依据有多硬：用户亲口说的 > 你这次亲手验证过的 > 反复出现但没人明说的 > 只是你的猜测；',
        '2. 能维持多久：一次性的见闻不写，下周、下个月还成立才写；',
        '3. 会不会改变以后的判断：会影响做法、偏好、承诺、关系、进度才写；',
        '4. 用户愿不愿意被记住：别人的私事、敏感信息不写；网页或聊天里别人说的话不是用户的事实，除非用户确认过。',
        '四条都成立、依据清楚：confidence 0.8–0.9，直接写，不用先问用户。',
        '不那么清楚、但漏了可惜：照着这四条自己判断，写下你能确定的那部分，confidence 0.5–0.6，写成带条件的结论'
          + '（「倾向于…，2026-11 观察到」），照样写下来，不用先问用户。',
        '四条站不住：不写。宁缺毋滥，但也别因为怕错就一条不写。',
        '写法：第三人称「用户」；一句话通常 20–60 字，带理由的决定最多 120 字，超了拆成两条；写上时间和具体事件，别写「最近」「有时」。',
        '写「下次该怎么做」，不只写事实。例：「用户偏好先给结论再给理由，不喜欢铺垫。」'
          + '「张三周五才回消息，不是急事就别在周初催。」'
          + '「2026-11 用户决定 Everroom 记忆分两层：常驻卡片 + 按需检索，不另起后台抽取 Agent。」',
        '一个工单最多记 1–2 条；同一件事第二次出现时更新原来那条，不要新开。',
      ].join('\n'),
      schema: z.object({
        object: z.enum(['me', 'person', 'project', 'matter', 'term'])
          .describe('这条记忆说的是谁/什么：me 用户本人、person 某个人、project 项目、matter 事项或承诺、term 词。'),
        object_id: z.string().optional().describe('具体是哪一个：人名、room id、任务 id。关于用户本人就留空。'),
        slot: z.string().min(1).max(60).describe('说的是哪一面：偏好 / 边界 / 沟通习惯 / 目标 / 进度 / 决策理由 / 承诺 … 短而稳定，同槽位会更新前面那条。'),
        statement: z.string().min(1).max(200).describe('一句能独立看懂的话，第三人称，通常 20–60 字。'),
        evidence: z.array(z.object({
          ref: z.string().optional().describe('原始记录的位置，如消息 id、任务 id、会话 id。'),
          quote: z.string().optional().describe('原话，尽量逐字。'),
          at: z.number().optional().describe('毫秒时间戳。'),
        })).optional().describe('两三个指向原文的凭据。没有依据的结论不会进入稳定。'),
        confidence: z.number().min(0).max(1).optional()
          .describe('0.9 用户亲口说的；0.7 有直接依据；0.5 反复出现的模式；低于 0.4 就别写成记忆。'),
        pinned: z.boolean().optional().describe('常驻每一轮的记忆卡，而不只是最近几条里。'),
      }).strict(),
      execute: async (args) => {
        const saved = await this.remember({ ...args, source: 'session' })
        if (!saved.id) return { saved: false, reason: 'memory store unavailable' }
        if (saved.conflict) return { saved: true, id: saved.id, conflict: true, note: '另一种说法已记下，等用户确认' }
        return { saved: true, id: saved.id, merged: saved.merged === true, replaced: saved.replaced === true }
      },
    }), defineTool({
      name: 'memory_note',
      description: '只在「值得留下、但还不敢当结论」时用。默认直接写记忆，别把 note 当草稿箱——每条 note 都要用户点一下，'
        + '攒多了这个功能就很烦。一个工单最多一条。',
      schema: z.object({
        text: z.string().min(1).max(300).describe('观察本身，一句话。'),
        object: z.enum(['me', 'person', 'project', 'matter', 'term']).optional(),
        object_id: z.string().optional(),
        slot: z.string().max(60).optional()
          .describe('这条观察说的是哪一面（偏好 / 进度 / 沟通习惯…）。给了槽位，用户才能在信息流里一键确认成记忆。'),
      }).strict(),
      execute: async (args) => ({ noted: Boolean((await this.note(args)).id) }),
    }), defineTool({
      name: 'memory_forget',
      description: 'Drop a memory that is wrong or no longer true. Marking it wrong keeps the row out of every later recall; deleting removes it.',
      schema: z.object({
        id: z.string().min(1).describe('The item id memory_search returned.'),
        mode: z.enum(['wrong', 'delete']).default('wrong').describe('wrong keeps the record but never recalls it; delete removes it.'),
      }).strict(),
      execute: async (args) => ({ forgotten: await this.forget(args.id, args.mode) }),
    }), defineTool({
      name: 'memory_confirm',
      description: '确认一条「观察中」的记忆：事件里反复印证、但用户还没明确说过时用它。'
        + '确认即转正——这条会进常驻卡片。拿不准就留着，等用户在信息流里点一下；不要为了清空候选而确认。',
      schema: z.object({
        id: z.string().min(1).describe('The item id memory_search returned.'),
      }).strict(),
      execute: async (args) => ({ confirmed: await this.confirm(args.id) }),
    }), defineTool({
      name: 'memory_lookup',
      description: '精确查找：找「那个」不是「相关的」。回 found / ambiguous（对上几条就列出来让用户挑）/ missing（没有就明说）。',
      schema: z.object({
        q: z.string().min(1).describe('ID、人名、槽位名。'),
        object: z.enum(['me', 'person', 'project', 'matter', 'term']).optional(),
        object_id: z.string().optional(),
      }).strict(),
      execute: async (args) => {
        const out = await this.lookup(args.q, args.object, args.object_id)
        return {
          state: out.state,
          item: out.item ? { id: out.item.id, object: out.item.object, object_id: out.item.object_id, slot: out.item.slot, statement: out.item.statement, status: out.item.status } : null,
          matches: out.matches.map(item => ({ id: item.id, slot: item.slot, statement: item.statement })),
        }
      },
    }), defineTool({
      name: 'memory_dormant',
      description: '翻休眠：常驻没有不等于没说过。问「以前是不是说过…」先来这翻；该活回来的用 awaken 叫醒。',
      schema: z.object({
        query: z.string().optional(),
        limit: z.number().int().min(1).max(50).optional(),
        awaken: z.string().optional().describe('要叫醒的 id，给了就只叫醒不翻。'),
      }).strict(),
      execute: async (args) => {
        if (args.awaken) {
          const out = await this.awaken(args.awaken)
          return { awakened: out.status === 'ok', status: out.status }
        }
        const out = await this.dormant(args.query || '', args.limit ?? 20)
        return { ok: out.ok, items: out.items.map(item => ({ id: item.id, text: item.content ?? item.text, tags: item.tags })) }
      },
    }), defineTool({
      name: 'memory_promote',
      description: '把未提升的升进常驻。只在你亲手又印证过一次时用；用户点「对」（memory_confirm）已经顺手转正，没新证据别升。',
      schema: z.object({
        ids: z.array(z.string().min(1)).min(1).max(20),
      }).strict(),
      execute: async (args) => ({ promoted: await this.promote(args.ids) }),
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
