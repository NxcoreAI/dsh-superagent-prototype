/**
 * Everroom Source: the personal agent's desktop chat. The local Gateway posts what the user says, so the orchestrator
 * assesses it like any other Source; the orchestrator's replies are queued here for the Gateway to poll.
 */
import type { Context } from '@deepseek-ai/cordis'
import s from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { AttachmentStore, ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { threadKey, type OutboundMessage, type Trigger } from '../core/index.ts'
import { sourceContext, type SourceContext } from './host.ts'
import type { ChannelLink, SourceKind } from './kind.ts'
import { registerActivity, type ActivityEntry, type ActivityLog } from './everroom-activity.ts'
import { handleOnboarding } from './everroom-onboarding.ts'
import type { DirectChat } from '../app/direct-chat.ts'
import { parseEntity, roomOfThread, roomThread, type Author, type Rooms, type RoomSince } from '../app/rooms.ts'

export const SOURCE = 'everroom'
export const EverroomConfigSchema = z.object({}).strict()
export type EverroomConfig = z.infer<typeof EverroomConfigSchema>

/** The image formats the attachment service accepts; the Gateway has already sniffed and named the file. */
const IMAGE_MEDIA_TYPES: Record<string, ImageMediaType> = {
  'image/png': 'image/png',
  'image/jpeg': 'image/jpeg',
  'image/webp': 'image/webp',
  'image/gif': 'image/gif',
}

/** One reply the Engine sent for an Everroom thread. */
interface Delivered { seq: number; id: string; thread: string; text: string; kind: OutboundMessage['kind']; ticket_id?: string; reply_to?: string; at: string; ledgerThread?: string;
  /** 总管和对象房间互发时：这句话是谁说的；用户和工单的回复没有这个字段。 */
  author?: Author }
let seq = 0
const delivered: Delivered[] = []
const subscribers = new Set<() => void>()
const KEEP = 500
/** 这一进程的 outbox 身份：delivered 只活在内存里，宿主一重启序号就从头开始。网关靠它把游标归零。 */
const OUTBOX_BOOT = `${process.pid}-${Date.now()}`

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
        ...message.channel.address.ledgerThread ? { ledgerThread: message.channel.address.ledgerThread } : {},
        ...message.ticketId ? { ticket_id: message.ticketId } : {}, ...message.replyTo ? { reply_to: message.replyTo } : {},
        ...message.author ? { author: message.author } : {},
        at: new Date().toISOString() })
      if (delivered.length > KEEP) delivered.splice(0, delivered.length - KEEP)
      for (const notify of subscribers) notify()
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
export const inject = ['orchestrator', 'webServer', 'attachments']
export const Config = s.object({
  token: s.string().required().description('要求本地 Gateway 在 x-everroom-bridge 请求头里带上的口令。'),
})

/** The subset of the host `shellEnv` service this Source uses: trusted `DSH_*` values injected into every model shell call. */
interface ShellEnvLike {
  register(contributor: {
    name: string
    variables: Record<string, { description: string }>
    resolve(execution: unknown): Record<string, string>
  }): () => void
}

/** The subset of the host Schedule service this Source needs to seed a maintenance task. */
interface ScheduleLike {
  catalog(): Promise<Array<{ id: string; title: string; status: string; prompt?: string }>>
  // 两个宿主版本形状不同（见 createScheduledTask），所以这里按可变参数声明，由调用处自己选。
  create(...args: unknown[]): Promise<{ id: string; title: string }>
  /** 新版本叫 edit，参数是 { id, action:'update', patch:{ active } }。 */
  edit?(request: { id: string; action: 'update'; patch: { active: boolean } }, actorSessionId?: string, signal?: AbortSignal): Promise<unknown>
  /** 0.2.1+：立即投递一次。 */
  run?(request: { id: string }, signal?: AbortSignal): Promise<unknown>
  /** 旧版没有 edit：直接改任务行的 status（active / inactive）。 */
  getDomain?(): Promise<{ table(name: string): { get(id: string): unknown; put(id: string, value: unknown): Promise<void> } }>
  emitChanged?(): void
  runtime?: { requestDrive?(): void }
}

export function apply(ctx: Context, config: { token: string }): void {
  ctx.effect(() => ctx.orchestrator.sources.register(everroomKind), 'everroom: source kind')
  // 模型在 bash 里跑 gateway 的社区/档案命令行时要用记忆接口，可宿主给子进程的环境是清洗过的：
  // 名字里带 TOKEN / KEY / SECRET 的都不往下传，EVERROOM_MEMORY_TOKEN 因此丢了，命令只会报 memory_api_unavailable。
  // shellEnv 是宿主给「每次执行显式注入」留的口子，把地址和口令以 DSH_ 前缀单独发一份。
  const memory = { url: process.env.EVERROOM_MEMORY_URL ?? '', token: process.env.EVERROOM_MEMORY_TOKEN ?? '' }
  if (memory.url && memory.token) {
    ctx.inject(['shellEnv'], child => {
      const shellEnv = (child as unknown as { shellEnv: ShellEnvLike }).shellEnv
      shellEnv.register({
        name: 'everroom-memory',
        variables: {
          DSH_EVERROOM_MEMORY_URL: { description: 'The Everroom memory API this Agent may read and write.' },
          DSH_EVERROOM_MEMORY_TOKEN: { description: 'Credential for DSH_EVERROOM_MEMORY_URL; pass it as the x-everroom-memory header.' },
        },
        resolve: () => ({ DSH_EVERROOM_MEMORY_URL: memory.url, DSH_EVERROOM_MEMORY_TOKEN: memory.token }),
      })
    })
  }
  // 记忆维护这类后台任务由宿主自己的 Schedule 负责：Gateway 只在启动时把任务登记进来，
  // 到点由 Schedule 投给总管，不需要每晚从网关发一条消息。没有 schedule 服务的组合直接不给这条路由。
  ctx.inject(['schedule'], child => {
    const schedule = (child as unknown as { schedule: ScheduleLike }).schedule
    child.effect(() => child.webServer.register({
      kind: 'prefix', path: '/everroom/schedule',
      handler: (req, res) => { void handleSchedule(child, schedule, config.token, req, res) },
    }), 'everroom: schedule route')
  })
  // 对象房间（app/rooms.ts）：网关把「自上次以来」的变化交过来存进宿主，房间的提示词和资源都读这一份。
  const rooms = (): Rooms | undefined => (ctx.orchestrator as unknown as { rooms?: Rooms }).rooms
  // 过程流：总管和任务 Agent 在想什么、调了什么工具。聊天窗口轮询它，别只对着一个转圈。
  let source: SourceContext | undefined
  const activity = registerActivity(ctx, id => source?.tickets.get(id))
  ctx.effect(() => {
    source = sourceContext(ctx.orchestrator, everroomKind)
    const ready = source
    ready.report('everroom', { state: 'ready', detail: '' })
    return ctx.webServer.register({
      kind: 'prefix', path: '/everroom',
      handler: (req, res) => { void handle(ctx, ready, config.token, activity, req, res, rooms()) },
    })
  }, 'everroom: bridge route')
  // 工单心跳：任务 Agent 跑得久的时候，总管按规矩是不出声的。隔几分钟叫它看一眼这张工单，
  // 值得他知道就由它自己回一句进展；没新东西就什么都不发。只在 Everroom 这一路做——
  // 飞书/GitHub 的汇报规矩不一样，不能拿心跳去顶。
  ctx.effect(() => {
    const timer = setInterval(() => { heartbeat(ctx, source, activity) }, BEAT_TICK_MS)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'everroom: ticket heartbeat')
}

/** 多久扫一次；开工后等多久、同一张单两次心跳隔多久、刚说过话多久内不催。
 *  跑多久就盯多久：单子还在跑就一直每 5 分钟催一次，不设上限——
 *  以前跑到第 18 分钟就不再问了，那正好是最需要有人看一眼的时候。 */
const BEAT_TICK_MS = 30_000
const BEAT = { graceMs: 3 * 60_000, everyMs: 5 * 60_000, quietMs: 2 * 60_000 }
interface BeatState { assignment: string; sent: number; at: number }
/** 工单 → 已经催到第几次。按 assignment 认：换了新一轮就从第一次重新数。 */
const beats = new Map<string, BeatState>()
interface RelaySessions { relay?(requestId: string, text: string): void }

const oneLine = (text: string, max = 120): string => {
  const line = String(text || '').replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max)}…` : line
}

/** 任务 Agent 最后在干什么：一句人话，够总管判断要不要开口。 */
function describeEntry(entry: ActivityEntry): string {
  if (entry.kind === 'thinking') return `在想：${oneLine(entry.text ?? '')}`
  if (entry.kind === 'result') return `${entry.ok === false ? '上一步出错' : '上一步完成'}：${oneLine(entry.text ?? '')}`
  let detail = ''
  try {
    const args = JSON.parse(entry.args ?? '{}') as Record<string, unknown>
    detail = String(entry.name === 'bash'
      ? args.command ?? ''
      : args.path ?? args.file_path ?? args.pattern ?? args.query ?? args.url ?? args.command ?? '')
  } catch { /* 参数还没写完：只报动作 */ }
  return `${entry.name ?? '动作'}${detail ? `：${oneLine(detail)}` : ''}`
}

/**
 * 该不该叫总管看一眼：工单在跑、已经过了宽限期、这张单这一轮还没催够，而且人刚收到过关于它的话就先不说。
 * 发出去的是一个 relay（会唤醒总管），带 heartbeat_id：总管用它回 progress，同一次心跳只会出一条。
 */
function heartbeat(ctx: Context, source: SourceContext | undefined, activity: ActivityLog): void {
  if (!source) return
  const sessions = (ctx.orchestrator as unknown as { sessions?: RelaySessions }).sessions
  if (!sessions?.relay) return
  const now = Date.now()
  if (beats.size > 500) beats.clear()
  for (const ticket of source.tickets.open()) {
    // 只看从 Everroom 接的活：别的对话有自己的汇报方式。
    const channel = ticket.channels.find(item => item.source === SOURCE)
    if (!channel) continue
    const assignment = ticket.assignments.at(-1)
    if (assignment?.state !== 'running') { beats.delete(ticket.id); continue }
    const started = Date.parse(assignment.createdAt || ticket.createdAt)
    if (!Number.isFinite(started) || now - started < BEAT.graceMs) continue
    const seen = beats.get(ticket.id)
    const sameRun = seen?.assignment === assignment.createdAt
    if (sameRun && now - seen.at < BEAT.everyMs) continue
    // 人刚收到过这张工单的话（接单、上一条进展、结论）：先别说，别把心跳变成刷屏。
    const said = delivered.filter(item => item.ticket_id === ticket.id).at(-1)
    const saidAt = said ? Date.parse(said.at) : NaN
    if (Number.isFinite(saidAt) && now - saidAt < BEAT.quietMs) continue
    // 心跳要看的是「现在在干什么」，不是最开始那段：取最新的一屏。
    const entries = activity.read(null, channel.thread).entries
      .filter(entry => entry.role === 'worker' && entry.ticket === ticket.id)
    const last = [...entries].reverse().find(entry => entry.kind !== 'status')
    const actions = entries.filter(entry => entry.kind === 'tool').length
    // 正在跑的那一步：命令跑十几分钟也是实况，得让总管知道它「现在查到哪里」，而不是只说「上一步」。
    const call = [...entries].reverse().find(entry => entry.kind === 'tool' || entry.kind === 'tool-live')
    const done = call?.callId ? entries.some(entry => entry.kind === 'result' && entry.callId === call.callId) : true
    const running = call && !done
      ? `${describeEntry(call)}（已 ${Math.max(0, Math.floor((now - Date.parse(call.at)) / 60_000))} 分钟）` : ''
    // 最近几步：只说动作和想法，不带结果原文。够总管看出「它在往哪儿摸」，不用再翻一遍。
    const recent = entries.filter(entry => entry.kind !== 'status' && entry.kind !== 'result')
      .slice(-4).map(describeEntry)
    const beat = (sameRun ? seen.sent : 0) + 1
    const heartbeatId = `hb-${ticket.id}-${assignment.createdAt}-${beat}`
    sessions.relay(heartbeatId, JSON.stringify({
      kind: 'ticket_heartbeat',
      note: '这是宿主的心跳，不是人说的话，是提醒你该说说进展了。看一眼这些动作，用 orchestrator_reply purpose=progress（带 ticket_id 和 heartbeat_id）把进展和你的判断说给他；别只报「还在跑」，也别交代你在处理心跳。',
      heartbeat_id: heartbeatId,
      ticket: { id: ticket.id, title: ticket.title, elapsed_minutes: Math.floor((now - started) / 60_000),
        actions, recent, last_action: last ? describeEntry(last) : '', running,
        report: assignment.report?.summary ?? '', thread: channel.thread },
      read: `ticket/${ticket.id}`,
    }))
    beats.set(ticket.id, { assignment: assignment.createdAt, sent: beat, at: now })
  }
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

/**
 * Seeds one scheduled maintenance task in the host's own Schedule.
 *
 * The Gateway calls this once per host start. Identity is a marker line the Gateway puts in the prompt, not the title,
 * so a renamed task is still recognised and an unrelated task that happens to mention memory is left alone.
 */
async function handleSchedule(
  ctx: Context,
  schedule: ScheduleLike,
  token: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!token || req.headers['x-everroom-bridge'] !== token) return json(res, 403, { error: 'unauthorized' })
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (req.method !== 'POST' || url.pathname !== '/everroom/schedule') return json(res, 404, { error: 'not_found' })
  let input: Record<string, unknown>
  try { input = await body(req) } catch (error) { return json(res, 400, { error: String(error instanceof Error ? error.message : error) }) }
  const action = String(input.action ?? '').trim()
  const id = String(input.id ?? '').trim()
  if (action) {
    if (!id) return json(res, 400, { error: 'id_required' })
    if (!['pause', 'resume', 'run', 'remove'].includes(action)) return json(res, 400, { error: 'unknown_action' })
    const masterId = (ctx.orchestrator as unknown as { masterId?: string }).masterId
    if (!masterId) return json(res, 503, { error: 'master_unavailable' })
    try {
      if (action === 'remove') {
        // 删掉一条登记：几条夜间任务并成一条时用它清旧的，留着旧的会双跑。
        // 走 domain 自己的任务表删行；在用的版本没有 delete 就退化为暂停——
        // 至少不再跑，界面里多一行旧任务，行为不错。
        if (typeof schedule.getDomain === 'function') {
          const domain = await schedule.getDomain()
          const tasks = domain.table('tasks') as {
            get(id: string): unknown
            put(id: string, row: unknown): Promise<void>
            delete?(id: string): Promise<void> | void
          }
          const task = tasks.get(id) as { status?: string } | undefined
          if (!task) return json(res, 404, { error: 'schedule_not_found' })
          if (typeof tasks.delete === 'function') {
            await tasks.delete(id)
            schedule.emitChanged?.()
            schedule.runtime?.requestDrive?.()
            return json(res, 200, { ok: true, id, action, removed: true })
          }
          await tasks.put(id, { ...task, status: 'inactive' })
          schedule.emitChanged?.()
          schedule.runtime?.requestDrive?.()
          return json(res, 200, { ok: true, id, action, removed: false, paused: true })
        }
        return json(res, 501, { error: 'remove_unavailable' })
      }
      if (action === 'run') {
        if (typeof schedule.run === 'function') {
          const result = await schedule.run({ id })
          return json(res, 200, { ok: true, id, action, result })
        }
        // 0.2.1 没有 run：把这条任务的下次时间改到现在，再让 Schedule 重排，等价于立刻投递一次。
        if (typeof schedule.getDomain === 'function') {
          const domain = await schedule.getDomain()
          const tasks = domain.table('tasks')
          const task = tasks.get(id) as { status?: string; record?: Record<string, unknown> } | undefined
          if (!task) return json(res, 404, { error: 'schedule_not_found' })
          if (task.status !== 'active') return json(res, 409, { error: 'task_paused' })
          await tasks.put(id, {
            ...task,
            status: 'active',
            record: { ...(task.record || {}), scheduledAt: new Date().toISOString() },
          })
          schedule.emitChanged?.()
          schedule.runtime?.requestDrive?.()
          return json(res, 200, { ok: true, id, action, ran: true })
        }
        return json(res, 501, { error: 'run_unavailable' })
      }
      const request = { id, action: 'update' as const, patch: { active: action === 'resume' } }
      if (typeof schedule.edit === 'function') {
        const result = await schedule.edit(request, masterId)
        return json(res, 200, { ok: true, id, action, result })
      }
      // 0.2.1 的 Schedule 没有 edit；它把暂停叫 status=inactive。直接改任务行，
      // 和它自己的 update 走同一张表、同一套持久化，然后让运行时重排。
      if (typeof schedule.getDomain === 'function') {
        const domain = await schedule.getDomain()
        const tasks = domain.table('tasks')
        const task = tasks.get(id) as { status?: string } | undefined
        if (!task) return json(res, 404, { error: 'schedule_not_found' })
        await tasks.put(id, { ...task, status: action === 'resume' ? 'active' : 'inactive' })
        schedule.emitChanged?.()
        schedule.runtime?.requestDrive?.()
        return json(res, 200, { ok: true, id, action })
      }
      return json(res, 501, { error: 'pause_unavailable' })
    } catch (error) {
      return json(res, 500, { error: String(error instanceof Error ? error.message : error) })
    }
  }
  const title = String(input.title ?? '').trim()
  const prompt = String(input.prompt ?? '').trim()
  // 认任务靠我们自己写在 prompt 里的标记，不靠标题：用户把任务改名、或自己建了一条
  // 标题带「记忆」的任务，都不该影响这条任务的身份。
  const marker = String(input.marker ?? '').trim()
  if (!title || !prompt || !marker) return json(res, 400, { error: 'title_prompt_and_marker_required' })
  if (!prompt.includes(marker)) return json(res, 400, { error: 'marker_missing_from_prompt' })
  const daily = input.daily && typeof input.daily === 'object'
    ? input.daily as Record<string, unknown>
    : undefined
  const masterId = (ctx.orchestrator as unknown as { masterId?: string }).masterId
  if (!masterId) return json(res, 503, { error: 'master_unavailable' })
  let existing: { id: string; title: string } | undefined
  try {
    // 暂停、结束都算「已经在了」：用户手动停掉后，下次启动不能再建一条把它顶回来。
    // 只认 prompt 里的标记；标题只用于显示。
    existing = (await schedule.catalog()).find(task => String(task.prompt ?? '').includes(marker))
  } catch (error) {
    return json(res, 503, { error: String(error instanceof Error ? error.message : error) })
  }
  if (existing) return json(res, 200, { ok: true, existing: true, id: existing.id, title: existing.title })
  try {
    // 投给总管自己的 Session：只有它有记忆读写工具。这不是聊天消息，是 Schedule 的到点投递，
    // 会出现在「自动化」里，可以暂停、改时间、或由用户自己删掉。
    const created = await createScheduledTask(schedule, masterId, title, prompt, daily)
    return json(res, 200, { ok: true, created: true, id: created.id, title: created.title })
  } catch (error) {
    return json(res, 500, { error: String(error instanceof Error ? error.message : error) })
  }
}

/**
 * Creates the task in whichever shape the installed Schedule service takes.
 *
 * dsh 0.2.1: `create(sessionId, { title, prompt, daily | every_seconds })`.
 * dsh 0.2.2: `create({ title, prompt, timing, target }, actorSessionId)`.
 * The first call fails validation without writing anything on 0.2.2, so trying it first is safe.
 */
async function createScheduledTask(
  schedule: ScheduleLike,
  sessionId: string,
  title: string,
  prompt: string,
  daily: Record<string, unknown> | undefined,
): Promise<{ id: string; title: string }> {
  const time = { time: String(daily?.time || '03:30:00'), time_zone: String(daily?.time_zone || 'Asia/Shanghai') }
  try {
    return await schedule.create(sessionId, {
      title,
      prompt,
      ...(daily ? { daily: time } : { every_seconds: 86_400 }),
    })
  } catch (legacyError) {
    try {
      return await schedule.create({
        title,
        prompt,
        timing: daily ? { kind: 'daily', daily: time } : { kind: 'every', every_seconds: 86_400 },
        target: { kind: 'session', sessionId },
      }, sessionId)
    } catch {
      throw legacyError
    }
  }
}

/**
 * 网关把图片先存成本机文件；这里把它们交给宿主的附件服务，换成能在用户消息里直接携带的引用。
 * 读不到、格式不支持或超过部署上限就不带原生图——文字块里的路径仍然是退路。
 */
export async function nativeImages(ctx: Context, input: Record<string, unknown>): Promise<ImageAttachmentRef[]> {
  const store = ctx.get('attachments') as AttachmentStore | undefined
  if (!store) { ctx.logger?.warn('everroom: attachments service unavailable; images stay as paths'); return [] }
  if (!Array.isArray(input.images)) return []
  const images: ImageAttachmentRef[] = []
  const limit = Math.min(8, store.imageLimits.maxImagesPerMessage)
  for (const raw of input.images.slice(0, limit)) {
    if (!raw || typeof raw !== 'object') continue
    const item = raw as { path?: unknown; mime?: unknown; name?: unknown }
    const path = typeof item.path === 'string' ? item.path : ''
    const mediaType = IMAGE_MEDIA_TYPES[typeof item.mime === 'string' ? item.mime : '']
    if (!path || !isAbsolute(path) || !mediaType) continue
    try {
      const info = await stat(path)
      if (!info.isFile() || info.size > Math.min(store.imageLimits.maxImageBytes, store.imageLimits.maxMessageImageBytes)) continue
      const data = await readFile(path)
      const name = typeof item.name === 'string' ? item.name.trim().slice(0, 120) : ''
      images.push(await store.saveImage({ data, mediaType, ...(name ? { name } : {}) }))
    } catch (error) { ctx.logger?.warn(`everroom: image attach failed for ${path}: ${String(error)}`) }
  }
  return images
}

function streamReplies(res: ServerResponse, chat: DirectChat, trigger: string, after: number) {
  let cursor = after > seq ? 0 : after
  let scheduled: ReturnType<typeof setTimeout> | undefined
  let blocked = false
  const flush = () => {
    clearTimeout(scheduled)
    scheduled = undefined
    if (res.destroyed || res.writableEnded || blocked) return
    const snapshot = chat.snapshot()
    const active = snapshot.active?.trigger === trigger ? snapshot.active : undefined
    const finished = snapshot.finished.filter(item => item.trigger === trigger)
    const ticket = finished[0]?.ticket
    const messages = delivered.filter(message => message.seq > cursor && message.thread === 'main'
      && (message.reply_to === trigger || (ticket && message.ticket_id === ticket)))
    cursor = seq
    blocked = !res.write(JSON.stringify({ messages, cursor, boot: OUTBOX_BOOT, chat: { active, finished } }) + '\n')
    if (blocked) res.once('drain', () => { blocked = false; flush() })
  }
  const notify = () => {
    if (!scheduled && !blocked) scheduled = setTimeout(flush, 32)
  }
  const unsubscribe = chat.subscribe(id => { if (id === trigger) notify() })
  subscribers.add(notify)
  const pulse = setInterval(flush, 400)
  const deadline = setTimeout(() => res.end(), 610_000)
  res.once('close', () => {
    unsubscribe()
    subscribers.delete(notify)
    clearTimeout(scheduled)
    clearTimeout(deadline)
    clearInterval(pulse)
  })
  res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' })
  flush()
}

/** The user's message becomes one Trigger on the thread; replies already sent wait for the Gateway's next poll. */
async function handle(ctx: Context, source: SourceContext, token: string, activity: ActivityLog, req: IncomingMessage, res: ServerResponse, rooms?: Rooms): Promise<void> {
  if (!token || req.headers['x-everroom-bridge'] !== token) return json(res, 403, { error: 'unauthorized' })
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  // 过程流：`after` 是上次拿到的序号，`thread` 限定某个对话（空 = 所有）。
  if (req.method === 'GET' && url.pathname === '/everroom/activity') {
    // 不带 after：要最新的那一段（界面看「现在在干什么」）；带 after：从那里往后翻。
    const raw = url.searchParams.get('after')
    const after = raw === null ? null : Number(raw) || 0
    return json(res, 200, activity.read(after, url.searchParams.get('thread') ?? undefined))
  }
  if (req.method === 'GET' && url.pathname === '/everroom/outbox') {
    const after = Number(url.searchParams.get('after') ?? 0) || 0
    const direct = (ctx.orchestrator as unknown as { chat?: DirectChat }).chat
    const trigger = url.searchParams.get('stream')
    if (trigger && direct) return streamReplies(res, direct, trigger, after)
    const messages = delivered.filter(message => message.seq > after)
    // boot 让网关知道宿主重启了；head 是这一进程发到过的最新序号，旧网关也能靠它发现“游标跑到前面去了”。
    const chat = direct?.snapshot()
    return json(res, 200, { messages, cursor: messages.at(-1)?.seq ?? after, boot: OUTBOX_BOOT, head: seq, chat })
  }
  // 「自上次以来」：网关按用户上次打开的时间算好这个对象的变化，交过来存一份；房间的提示词只放一行指针，全文走资源
  // room/<entity>/since。网关下一次问同样的问题（比如重开房间）时也能从这里拿回同一份。
  if (req.method === 'POST' && url.pathname === '/everroom/rooms/since') {
    let input: Record<string, unknown>
    try { input = await body(req) } catch (error) { return json(res, 400, { error: String(error instanceof Error ? error.message : error) }) }
    const thread = String(input.thread ?? '')
    const room = roomOfThread(thread) ?? parseEntity(String(input.entity ?? ''))
    if (!room) return json(res, 400, { error: 'not a room thread' })
    // 网关顺手带来对象的名字：房间从此知道自己是为谁开的（提示词前言、Session 标题）。
    if (typeof input.name === 'string' && input.name.trim()) void rooms?.open(room, input.name.trim())
    const diff: RoomSince = { since: String(input.since ?? ''), ...(input.at ? { at: String(input.at) } : {}),
      ...(Array.isArray(input.items) ? { items: input.items } : {}) }
    rooms?.since(room, diff)
    return json(res, 200, { thread: roomThread(room), since: diff.since, items: diff.items?.length ?? 0, ...(rooms ? { pointer: rooms.pointer(room) } : {}) })
  }
  if (req.method === 'POST' && url.pathname === '/everroom/onboarding') {
    let input: Record<string, unknown>
    try { input = await body(req) } catch (error) { return json(res, 400, { error: String(error instanceof Error ? error.message : error) }) }
    return handleOnboarding(ctx, token, req, res, input)
  }
  if (req.method !== 'POST' || url.pathname !== '/everroom/messages') return json(res, 404, { error: 'not_found' })
  let input: Record<string, unknown>
  try { input = await body(req) } catch (error) { return json(res, 400, { error: String(error instanceof Error ? error.message : error) }) }
  const text = String(input.text ?? '').trim()
  if (!text) return json(res, 400, { error: 'empty text' })
  const images = await nativeImages(ctx, input)
  const trigger = messageTrigger(input, text, images)
  const thread = trigger.channel!.thread
  const host = trigger.meta.host === true
  const room = roomOfThread(thread)
  if (room && typeof input.entity_name === 'string' && input.entity_name.trim()) void rooms?.open(room, input.entity_name.trim())
  const result = await source.receive(trigger)
  const label = room ? `${rooms?.nameOf(room) ?? room.id} 房间` : '总管'
  source.threads.describe(threadKey(trigger.threads[0]!), { label: host ? `${label} 后台` : label })
  return json(res, 200, { trigger: trigger.id, result })
}

/** One posted Everroom message as a Trigger. Gateway background events queue on their own thread but answer on the conversation's channel. */
export function messageTrigger(input: Record<string, unknown>, text: string, images: readonly ImageAttachmentRef[] = []): Trigger {
  const thread = String(input.thread ?? 'main') || 'main'
  const at = Number.isFinite(Date.parse(String(input.at ?? ''))) ? new Date(String(input.at)).toISOString() : new Date().toISOString()
  const id = String(input.id ?? '') || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  // 网关自己的后台事件（心跳门铃）：不是「我」发的，human=false + meta.host 才过策略门。
  const host = input.host === true
  const ledgerThread = !host && thread === 'main' && typeof input.ledgerThread === 'string' ? input.ledgerThread : undefined
  // 一条线同一时间只判一条候选。网关的后台事件排在自己的线上，不占用户那条线的名额：
  const queue = host ? `${thread}:host` : thread
  return {
    id: `${SOURCE}:${id}`,
    source: SOURCE,
    threads: [{ source: SOURCE, id: queue }],
    actor: { source: SOURCE, id: host ? 'host' : String(input.actor ?? 'me') },
    human: !host,
    addressed: 'direct',
    at,
    text,
    channel: { source: SOURCE, thread, address: { thread, ...(ledgerThread ? { ledgerThread } : {}) } },
    // 对象房间的一条线：thread 是 entity:<kind>:<id>；entity 是状态页的对象 id（person:1），网关一起送来。
    // images 是已进宿主附件库的图片引用；评估投递时会和文字一起放进主 Session 的用户消息。
    meta: { thread, ...(host ? { host: true, heartbeat: true } : {}),
      ...(images.length ? { images: [...images] } : {}),
      ...typeof input.entity === 'string' && parseEntity(input.entity) ? { entity: input.entity } : {},
      ...typeof input.entity_name === 'string' && input.entity_name.trim() ? { entity_name: input.entity_name.trim() } : {} },
  }
}
