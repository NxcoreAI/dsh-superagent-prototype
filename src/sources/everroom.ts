/**
 * Everroom Source: the personal agent's desktop chat. The local Gateway posts what the user says, so the orchestrator
 * assesses it like any other Source; the orchestrator's replies are queued here for the Gateway to poll.
 */
import type { Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { OutboundMessage, Trigger } from '../core/index.ts'
import { sourceContext, type SourceContext } from './host.ts'
import type { ChannelLink, SourceKind } from './kind.ts'
import { registerActivity, type ActivityLog } from './everroom-activity.ts'

export const SOURCE = 'everroom'
export const EverroomConfigSchema = z.object({}).strict()
export type EverroomConfig = z.infer<typeof EverroomConfigSchema>

/** One reply the Engine sent for an Everroom thread. */
interface Delivered { seq: number; id: string; thread: string; text: string; kind: OutboundMessage['kind']; ticket_id?: string; reply_to?: string; at: string }
let seq = 0
const delivered: Delivered[] = []
const KEEP = 500

export const everroomKind: SourceKind<EverroomConfig> = {
  kind: SOURCE,
  title: { zh: 'Everroom', en: 'Everroom' },
  description: { zh: '桌面端的对话窗口：用户对总管说的话从这里进来，总管和任务 Agent 的回复从这里出去。',
    en: 'The desktop chat: what the user tells the orchestrator comes in here, and the orchestration\'s replies go out here.' },
  schema: EverroomConfigSchema,
  fields: [],
  health: ['everroom'],
  // 对话窗口里说什么都可能：每条消息都先交给总管路由（直接回答、开新活、或接着某张工单做），
  // 不让同一条会话线上还开着的旧工单默默把新消息领走。
  scope: () => ({ listened: true, observed: false, direct: true }),
  channel: {
    send: async (_host, message) => {
      delivered.push({ seq: ++seq, id: message.id, thread: message.channel.thread, text: message.text, kind: message.kind,
        ...message.ticketId ? { ticket_id: message.ticketId } : {}, ...message.replyTo ? { reply_to: message.replyTo } : {},
        at: new Date().toISOString() })
      if (delivered.length > KEEP) delivered.splice(0, delivered.length - KEEP)
      return 'sent'
    },
    link: (): ChannelLink => ({ url: '', label: { zh: 'Everroom', en: 'Everroom' } }),
  },
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string(), name: z.string().optional() }).strict()).default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '可以指挥总管的人', en: 'People who may direct the orchestrator' },
      columns: [{ key: 'id', type: 'text', label: { zh: '账号', en: 'Account' } }, { key: 'name', type: 'text', optional: true, label: { zh: '名字', en: 'Name' } }] }],
    explicit: { zh: '在 Everroom 对话窗口里直接对总管说的一句话。', en: 'A message sent straight to the orchestrator in the Everroom chat.' },
  },
}

export const name = 'dsh-superagent-everroom'
export const inject = ['orchestrator', 'webServer']
export const Config = s.object({
  token: s.string().required().description('要求本地 Gateway 在 x-everroom-bridge 请求头里带上的口令。'),
})

export function apply(ctx: Context, config: { token: string }): void {
  ctx.effect(() => ctx.orchestrator.sources.register(everroomKind), 'everroom: source kind')
  // 过程流：总管和任务 Agent 在想什么、调了什么工具。聊天窗口轮询它，别只对着一个转圈。
  let source: SourceContext | undefined
  const activity = registerActivity(ctx, id => source?.tickets.get(id))
  ctx.effect(() => {
    source = sourceContext(ctx.orchestrator, everroomKind)
    const ready = source
    ready.report('everroom', { state: 'ready', detail: '' })
    return ctx.webServer.register({
      kind: 'prefix', path: '/everroom',
      handler: (req, res) => { void handle(ready, config.token, activity, req, res) },
    })
  }, 'everroom: bridge route')
}

function json(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(value))
}

async function body(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    const bytes = Buffer.from(chunk as Buffer)
    size += bytes.length
    if (size > maxBytes) throw new Error('body too large')
    chunks.push(bytes)
  }
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
  if (!parsed || typeof parsed !== 'object') throw new Error('body must be an object')
  return parsed as Record<string, unknown>
}

/** The user's message becomes one Trigger on the thread; replies already sent wait for the Gateway's next poll. */
async function handle(source: SourceContext, token: string, activity: ActivityLog, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!token || req.headers['x-everroom-bridge'] !== token) return json(res, 403, { error: 'unauthorized' })
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  // 过程流：`after` 是上次拿到的序号，`thread` 限定某个对话（空 = 所有）。
  if (req.method === 'GET' && url.pathname === '/everroom/activity') {
    const after = Number(url.searchParams.get('after') ?? 0) || 0
    return json(res, 200, activity.read(after, url.searchParams.get('thread') ?? undefined))
  }
  if (req.method === 'GET' && url.pathname === '/everroom/outbox') {
    const after = Number(url.searchParams.get('after') ?? 0) || 0
    const messages = delivered.filter(message => message.seq > after)
    return json(res, 200, { messages, cursor: messages.at(-1)?.seq ?? after })
  }
  if (req.method !== 'POST' || url.pathname !== '/everroom/messages') return json(res, 404, { error: 'not_found' })
  let input: Record<string, unknown>
  try { input = await body(req) } catch (error) { return json(res, 400, { error: String(error instanceof Error ? error.message : error) }) }
  const text = String(input.text ?? '').trim()
  if (!text) return json(res, 400, { error: 'empty text' })
  const thread = String(input.thread ?? 'main') || 'main'
  const at = Number.isFinite(Date.parse(String(input.at ?? ''))) ? new Date(String(input.at)).toISOString() : new Date().toISOString()
  const id = String(input.id ?? '') || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const trigger: Trigger = {
    id: `${SOURCE}:${id}`,
    source: SOURCE,
    threads: [{ source: SOURCE, id: thread }],
    actor: { source: SOURCE, id: String(input.actor ?? 'me') },
    human: true,
    addressed: 'direct',
    at,
    text,
    channel: { source: SOURCE, thread, address: { thread } },
    meta: { thread },
  }
  const result = await source.receive(trigger)
  source.threads.describe(`${SOURCE}:${thread}`, { label: '总管' })
  return json(res, 200, { trigger: trigger.id, result })
}
