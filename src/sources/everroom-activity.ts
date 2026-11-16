/**
 * Everroom 的「过程流」：总管（和任务 Agent）这一轮到底在做什么——在想什么、要调哪个工具、结果如何。
 *
 * 聊天窗口只拿 outbox 里的最终回复，中间几十秒就只能对着一个转圈。DSH 本身有实时事件
 * （`agent/assistant-stream` 的模型增量、`session/event` 的工具调用与结果、`agent/status` 的忙闲），
 * 这里把它们攒成一串带序号的条目，交给 `/everroom/activity` 让本地 Gateway 轮询。
 *
 * 只存内存：进程重启就清空（序号从 1 重新开始，响应里带 `boot` 让界面能发现），
 * 真正要留痕的东西在 outbox 和会话日志里。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent'
import type { SourceHost } from './host.ts'
import type { Ticket } from '../core/index.ts'

/** 交给界面的过程条目；字段尽量短，界面每几百毫秒取一次。 */
export interface ActivityEntry {
  /** 单调递增；宿主重启后从 1 重新开始。 */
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

/** 内存里留多少条：够界面翻回这一轮的开头，又不至于把长思考撑爆。 */
const KEEP = 1200
/** 单条正文和工具参数的上限：界面只需要看个大概。 */
const CLIP = 2000
/** 模型增量攒这么久再发一次，别一个 chunk 一条。 */
const THROTTLE_MS = 150

const clip = (text: string, max = CLIP): string => (text.length > max ? `${text.slice(0, max)}…` : text)

export interface ActivityLog {
  /** `after` 之后的过程条目，`thread` 为空表示所有对话。 */
  read(after: number, thread?: string): { entries: ActivityEntry[]; cursor: number; boot: number }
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
  const boot = Date.now()
  const entries: ActivityEntry[] = []
  let seq = 0
  const push = (entry: Omit<ActivityEntry, 'seq' | 'at'>): void => {
    entries.push({ seq: ++seq, at: new Date().toISOString(), ...entry })
    if (entries.length > KEEP) entries.splice(0, entries.length - KEEP)
  }
  const runtime = ctx.orchestrator as OrchestratorRuntime
  /** 会话 → 对话与角色；不是这两路会话就返回 undefined。 */
  const where = (sessionId: string): { thread: string; role: 'orchestrator' | 'worker'; ticket?: string; title?: string } | undefined => {
    if (runtime.masterId && sessionId === runtime.masterId) return { thread: 'main', role: 'orchestrator' }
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
      const list = entries.filter(entry => entry.seq > after && (!thread || entry.thread === thread))
      const shown = list.slice(0, 400)
      return { entries: shown, cursor: shown.at(-1)?.seq ?? after, boot }
    },
  }
}
