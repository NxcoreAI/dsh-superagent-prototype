/**
 * Everroom 的「过程流」：总管（和任务 Agent）这一轮到底在做什么——在想什么、要调哪个工具、结果如何。
 *
 * 聊天窗口只拿 outbox 里的最终回复，中间几十秒就只能对着一个转圈。DSH 本身有实时事件
 * （`agent/assistant-stream` 的模型增量、`session/event` 的工具调用与结果、`agent/status` 的忙闲），
 * 这里把它们写进宿主自己的 SQLite（orchestrator.sqlite），交给 `/everroom/activity` 让本地 Gateway 轮询。
 *
 * 不存内存：进程重启、宿主重开，已经写下的过程都还在；序号由数据库自增负责，
 * 所以游标跨重启仍然有效，不需要把「从 0 重读」当成新的一轮。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { DatabaseSync } from 'node:sqlite'
import type { SourceHost } from './host.ts'
import type { Ticket } from '../core/index.ts'
import { roomOfSession, roomThread } from '../app/rooms.ts'

/** 交给界面的过程条目；字段尽量短，界面每几百毫秒取一次。 */
export interface ActivityEntry {
  /** 数据库自增序号；跨宿主重启保持连续。 */
  seq: number
  at: string
  /** 哪个对话：目前都是 everroom 的 main。 */
  thread: string
  /** orchestrator = 总管，worker = 任务 Agent。 */
  role: 'orchestrator' | 'worker'
  /** 任务 Agent 所属的工单。 */
  ticket?: string
  /** 工单的标题：界面用它把「这件事的任务」和总管的活动分开标。 */
  title?: string
  /**
   * thinking / say：模型正在流出的思考与正文；
   * tool-live：参数还在生成，还没真正调用；tool：已经开始调用；result：调用结束；
   * status：会话进入 busy（running）或空闲（idle）。
   */
  kind: 'thinking' | 'say' | 'tool-live' | 'tool' | 'result' | 'status'
  callId?: string
  name?: string
  text?: string
  args?: string
  ok?: boolean
}

/** 单条正文和工具参数的上限：界面只需要看个大概。 */
const CLIP = 2000
/** 模型增量攒这么久再发一次，别一个 chunk 一条。 */
const THROTTLE_MS = 150
/** 一次读多少：界面每 400ms 取一次，够跟上就不会把长会话整表拖出来。 */
const PAGE = 400

const clip = (text: string, max = CLIP): string => (text.length > max ? `${text.slice(0, max)}…` : text)

export interface ActivityLog {
  /**
   * 过程条目：`after` 是上一批最后一条的数据库序号，从这里往后翻；
   * `after` 为 null 或 0（这一轮刚开始，只要一个起点）时取最新的一批。
   * `thread` 为空表示所有对话。
   */
  read(after: number | null, thread?: string): { entries: ActivityEntry[]; cursor: number; boot: number }
}

interface ActivityRow {
  seq: number
  at: string
  thread: string
  role: 'orchestrator' | 'worker'
  ticket: string | null
  title: string | null
  kind: ActivityEntry['kind']
  call_id: string | null
  name: string | null
  text: string | null
  args: string | null
  ok: number | null
}

/** 宿主运行时的数据库；activity 不另开文件，直接用总管那一份。 */
interface ActivityHost extends SourceHost {
  readonly store?: { readonly db?: DatabaseSync }
}

interface OrchestratorRuntime extends SourceHost {
  /** 总管会话的 id；Runtime 上的公开字段。 */
  readonly masterId: string
}

/**
 * 订阅宿主事件，攒出 Everroom 的过程流。只认两路会话：总管的，和任务 Agent 的（`worker-<ticketId>`）；
 * 子 Agent 和维护用的会话不在这里露脸。`ticketOf` 用来把任务 Agent 挂回它那个 Everroom 对话。
 */
export function registerActivity(ctx: Context, ticketOf: (id: string) => Ticket | undefined): ActivityLog {
  // 过程不是最后一轮才要的东西：宿主重启后还要能翻回来，所以写进总管自己的库。
  // 序号由 SQLite 自增，跨进程连续；boot 因此固定，客户端不会再把重启当成「序号归零」。
  const boot = 0
  const db = (ctx.orchestrator as ActivityHost).store?.db
  if (!db) {
    ctx.logger?.warn('everroom activity: orchestrator database unavailable; activity is not recorded')
    return { read: (after) => ({ entries: [], cursor: after ?? 0, boot }) }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS everroom_activity (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      thread TEXT NOT NULL,
      role TEXT NOT NULL,
      ticket TEXT,
      title TEXT,
      kind TEXT NOT NULL,
      call_id TEXT,
      name TEXT,
      text TEXT,
      args TEXT,
      ok INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_everroom_activity_thread ON everroom_activity(thread, seq);
  `)
  const insert = db.prepare(`INSERT INTO everroom_activity
    (at, thread, role, ticket, title, kind, call_id, name, text, args, ok)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const push = (entry: Omit<ActivityEntry, 'seq' | 'at'>): void => {
    insert.run(new Date().toISOString(), entry.thread, entry.role, entry.ticket ?? null, entry.title ?? null,
      entry.kind, entry.callId ?? null, entry.name ?? null, entry.text ?? null, entry.args ?? null,
      entry.ok === undefined ? null : entry.ok ? 1 : 0)
  }
  const runtime = ctx.orchestrator as OrchestratorRuntime
  /** 会话 → 对话与角色；不是这两路会话就返回 undefined。 */
  const where = (sessionId: string): { thread: string; role: 'orchestrator' | 'worker'; ticket?: string; title?: string } | undefined => {
    if (runtime.masterId && sessionId === runtime.masterId) return { thread: 'main', role: 'orchestrator' }
    // 对象房间：过程记在房间自己的线上，界面上和总管的消息混在一起，用作者区分。
    const room = roomOfSession(sessionId)
    if (room) return { thread: roomThread(room), role: 'orchestrator' }
    if (!sessionId.startsWith('worker-')) return undefined
    const ticket = sessionId.slice('worker-'.length)
    let thread = 'main'
    let title: string | undefined
    try {
      const found = ticketOf(ticket)
      // 工单可能刚被删掉：那就当它还在 main 上说。
      thread = found?.channels.find(channel => channel.source === 'everroom')?.thread ?? 'main'
      title = found?.title ? clip(found.title, 12) : undefined
    } catch { /* 读不到工单不影响过程流 */ }
    return { thread, role: 'worker', ticket, ...title ? { title } : {} }
  }

  // 模型增量按会话 × 类别攒着，够时间或流结束时发一条。
  const buffers = new Map<string, { text: string; at: number }>()
  const flush = (sessionId: string, kind: 'thinking' | 'say'): void => {
    const key = `${sessionId}:${kind}`
    const buffer = buffers.get(key)
    if (!buffer?.text) return
    const meta = where(sessionId)
    if (meta) push({ ...meta, kind, text: clip(buffer.text) })
    buffers.set(key, { text: '', at: Date.now() })
  }
  const stream = (sessionId: string, kind: 'thinking' | 'say', delta: string): void => {
    const key = `${sessionId}:${kind}`
    const buffer = buffers.get(key) ?? { text: '', at: 0 }
    buffer.text += delta
    if (Date.now() - buffer.at >= THROTTLE_MS) {
      buffers.set(key, { text: '', at: Date.now() })
      const meta = where(sessionId)
      if (meta) push({ ...meta, kind, text: clip(buffer.text) })
    } else {
      buffers.set(key, buffer)
    }
  }

  /** 已经为哪一次尝试的哪个 block 报过「正在准备调用」。 */
  const live = new Set<string>()
  /** toolCallId → 工具名：`tool/result` 自己不带你调的是谁。 */
  const names = new Map<string, string>()
  ctx.effect(() => {
    const disposers = [
      ctx.on('agent/assistant-stream', ({ agent, frame }) => {
        const sessionId = agent.session.id
        // 总管的会话和任务 Agent 的会话可能同时在流：`live` 按尝试编号记，不随另一个会话的开始清空。
        if (frame.type === 'start') return
        if (frame.type === 'end') {
          // 这一次尝试结束了：把它记过的 block 放掉，`live` 别越攒越大。
          for (const key of live) if (key.startsWith(`${frame.attemptId}:`)) live.delete(key)
          flush(sessionId, 'thinking')
          flush(sessionId, 'say')
          return
        }
        const chunk = frame.chunk
        if (chunk.type === 'reasoning-delta') stream(sessionId, 'thinking', chunk.text)
        else if (chunk.type === 'text-delta') stream(sessionId, 'say', chunk.text)
        else if (chunk.type === 'tool-call-delta') {
          const key = `${frame.attemptId}:${chunk.index}`
          if (live.has(key)) return
          live.add(key)
          const meta = where(sessionId)
          if (meta) push({ ...meta, kind: 'tool-live', callId: chunk.id, ...chunk.name ? { name: chunk.name } : {} })
        }
      }),
      ctx.on('session/event', (session, event) => {
        const meta = where(session.id)
        if (!meta) return
        if (event.type === 'tool/call') {
          names.set(event.data.callId, event.data.name)
          push({ ...meta, kind: 'tool', callId: event.data.callId, name: event.data.name, args: clip(event.data.arguments) })
        } else if (event.type === 'tool/result') {
          const message = event.data.message as { toolCallId?: string; isError?: boolean; content?: unknown }
          const callId = String(message.toolCallId ?? '')
          const content = Array.isArray(message.content) ? message.content : []
          const body = content
            .map(block => (block && typeof block === 'object' && (block as { type?: string }).type === 'text'
              ? String((block as { text?: unknown }).text ?? '') : ''))
            .join('\n').trim()
          const name = names.get(callId)
          names.delete(callId)
          push({ ...meta, kind: 'result', callId, ...name ? { name } : {}, ok: !message.isError, text: clip(body) })
        }
      }),
      ctx.on('agent/status', ({ agent, status }) => {
        const meta = where(agent.session.id)
        if (meta) push({ ...meta, kind: 'status', text: status })
      }),
    ]
    return () => { for (const dispose of disposers) dispose() }
  }, 'everroom: activity stream')

  return {
    read(after, thread) {
      const latest = after === null || after <= 0
      const filter = [thread ? 'thread = ?' : '', latest ? '' : 'seq > ?'].filter(Boolean).join(' AND ')
      const params: Array<string | number> = []
      if (thread) params.push(thread)
      if (!latest && after !== null) params.push(after)
      const sql = `SELECT seq, at, thread, role, ticket, title, kind, call_id, name, text, args, ok
        FROM everroom_activity${filter ? ` WHERE ${filter}` : ''}
        ORDER BY seq ${latest ? 'DESC' : 'ASC'} LIMIT ${PAGE}`
      const raw = db.prepare(sql).all(...params) as unknown as ActivityRow[]
      const found = latest ? raw.reverse() : raw
      const entries = found.map((row) => {
        const entry: ActivityEntry = { seq: row.seq, at: row.at, thread: row.thread, role: row.role, kind: row.kind }
        if (row.ticket) entry.ticket = row.ticket
        if (row.title) entry.title = row.title
        if (row.call_id) entry.callId = row.call_id
        if (row.name) entry.name = row.name
        if (row.text) entry.text = row.text
        if (row.args) entry.args = row.args
        if (row.ok !== null) entry.ok = row.ok === 1
        return entry
      })
      return { entries, cursor: entries.at(-1)?.seq ?? (latest ? 0 : after ?? 0), boot }
    },
  }
}
