import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { key, type Engine, type Trigger } from '../core/index.ts'
import { messageId } from './delivery.ts'
import type { Outbox } from './outbox.ts'
import type { Store } from './store.ts'

export const directChat = (trigger: Trigger) => trigger.source === 'everroom' && trigger.human
  && trigger.channel?.source === 'everroom' && trigger.channel.thread === 'main' && !trigger.meta.host

type Active = {
  trigger: Trigger
  evalId: string
  draft: string
  answered: boolean
  opening?: string
  lastText?: string
  progressSeq: number
  legacyReply?: boolean
  delegated?: string
  attempt?: string
}

type HostTurn = {
  triggerId: string
  evalId: string
}

/** Binds the main Session's public text to the human request(s) consumed by its current turn, and auto-closes host heartbeats on turn end. */
export class DirectChat {
  private actives: Active[] = []
  private hostTurns: HostTurn[] = []
  private readonly listeners = new Set<(trigger: string) => void>()
  private readonly finished = new Map<string, { trigger: string; ticket?: string; failed: boolean }>()

  constructor(private readonly store: Store, private readonly engine: Engine, private readonly outbox: Outbox) {}

  private get current(): Active | undefined { return this.actives.at(-1) }

  get busy() { return this.actives.length > 0 }

  subscribe(listener: (trigger: string) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(trigger: string) {
    for (const listener of this.listeners) listener(trigger)
  }

  install(ctx: Context, masterId: string, wake: () => void) {
    const events = ctx.on('session/event', (session, event) => {
      if (session.id !== masterId) return
      try {
        if (event.type === 'turn/start') this.reset()
        if (event.type === 'user/message') this.claim(event.data)
        if (event.type === 'assistant/message') this.publish(event.data)
        if (event.type === 'tool/call' && this.current?.legacyReply && !['orchestrator_reply', 'orchestrator_route'].includes(event.data.name)) {
          this.current.legacyReply = false
        }
        if (event.type === 'turn/end' && (this.actives.length || this.hostTurns.length)) {
          this.finishAll(event.data.reason.kind === 'completed')
          wake()
        }
      } catch (error) {
        ctx.logger.warn('Everroom reply failed: %s', String(error))
      }
    })
    const streams = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      const chat = this.current
      if (agent.session.id !== masterId || !chat || chat.delegated || chat.answered || chat.legacyReply) return
      if (frame.type === 'start') {
        chat.attempt = frame.attemptId
        chat.draft = ''
      } else if (frame.attemptId === chat.attempt) {
        if (frame.type === 'end') chat.draft = ''
        else if (frame.chunk.type === 'text-delta') chat.draft += frame.chunk.text
        else return
        this.changed(chat.trigger.id)
      }
    })
    const disposed = ctx.on('agent/disposed', ({ agent }) => {
      if (agent.session.id === masterId) this.reset()
    })
    return () => { this.reset(); this.listeners.clear(); events(); streams(); disposed() }
  }

  private reset() {
    this.actives = []
    this.hostTurns = []
  }

  snapshot() {
    const chat = this.current
    const draft = chat?.draft.trim() === 'NO_REPLY' ? '' : chat?.draft
    return { active: chat && { trigger: chat.trigger.id, draft }, finished: [...this.finished.values()] }
  }

  private claim(message: UserMessage) {
    if ('form' in message.source && message.source.form !== 'relay') return
    if (message.source.kind !== 'dsh-superagent' || message.source.form !== 'relay') return
    const first = message.content[0]
    if (first?.type !== 'text') return
    let card
    try { card = JSON.parse(first.text) } catch { return }
    if ((card?.kind !== 'conversation' && card?.kind !== 'candidate') || typeof card.trigger_id !== 'string') return
    const candidate = this.engine.candidate(card.trigger_id)
    if (!candidate) return
    if (message.id !== messageId(key(`candidate:${candidate.evalId}`))) return
    // Track host heartbeat candidates so turn/end auto-closes them even if the model omits orchestrator_route ignore,
    // without claiming DirectChat (heartbeat plain text stays private).
    if (candidate.thread.key === 'everroom:main:host') {
      if (!this.hostTurns.some(item => item.triggerId === card.trigger_id)) {
        this.hostTurns.push({ triggerId: card.trigger_id, evalId: candidate.evalId })
      }
      return
    }
    if (candidate.strength !== 'explicit' || candidate.thread.key !== 'everroom:main') return
    const trigger = candidate.triggers.at(-1)
    if (!trigger || trigger.id !== card.trigger_id || !directChat(trigger)) return
    this.finished.delete(trigger.id)
    const opening = this.store.receipts.get(key('ack', trigger.id))?.text
    // Append rather than resetting so a steered user message mid-turn does not drop earlier unanswered messages.
    const existing = this.actives.find(item => item.trigger.id === trigger.id)
    if (!existing) {
      this.actives.push({ trigger, evalId: candidate.evalId, draft: '', answered: false, opening, lastText: opening, progressSeq: 0 })
    }
  }

  private publish(data: SessionEvent<'assistant/message'>['data']) {
    const chat = this.current
    if (!chat) return
    chat.draft = ''
    if (data.interrupted || chat.delegated || chat.answered || chat.legacyReply) return
    const blocks = data.message.content
    const calls = blocks.filter(block => block.type === 'tool-call')
    if (calls.some(call => call.name === 'orchestrator_reply')) return
    const text = blocks.filter(block => block.type === 'text').map(block => block.text).join('').trim()
    if (!text || text === 'NO_REPLY') return
    const { id: triggerId, channel } = chat.trigger
    if (calls.length) {
      if (!channel || text === chat.lastText) return
      if (!chat.opening) {
        this.outbox.send({ id: key('ack', triggerId), channel, kind: 'acknowledgement', replyTo: triggerId, text })
        chat.opening = text
      } else {
        chat.progressSeq += 1
        this.outbox.send({ id: key('progress', triggerId, String(chat.progressSeq)), channel, kind: 'progress', replyTo: triggerId, text })
      }
      chat.lastText = text
      return
    }
    if (chat.lastText !== text) this.engine.reply({ purpose: 'answer', triggerId, text })
    for (const item of this.actives) item.answered = true
  }

  routed(triggerId: string, ticketId: string) {
    const chat = this.actives.find(item => item.trigger.id === triggerId)
    if (chat) {
      chat.delegated = ticketId
      chat.draft = ''
    }
  }

  replied(triggerId: string) {
    const chat = this.actives.find(item => item.trigger.id === triggerId)
    if (chat) {
      chat.legacyReply = true
      chat.draft = ''
    }
  }

  private finishAll(completed: boolean) {
    const actives = this.actives
    const hostTurns = this.hostTurns
    this.reset()
    for (const chat of actives) {
      const trigger = chat.trigger.id
      const answered = chat.answered || chat.legacyReply
      this.finished.set(trigger, { trigger, ticket: chat.delegated, failed: !chat.delegated && (!completed || !answered) })
      this.changed(trigger)
      if (this.finished.size > 32) this.finished.delete(this.finished.keys().next().value!)
      if (this.engine.candidate(trigger)?.evalId === chat.evalId) {
        this.engine.decide(trigger, { evalId: chat.evalId, kind: 'ignore', reason: answered ? 'Answered in chat' : 'Chat turn ended' })
      }
    }
    for (const host of hostTurns) {
      if (this.engine.candidate(host.triggerId)?.evalId === host.evalId) {
        this.engine.decide(host.triggerId, { evalId: host.evalId, kind: 'ignore', reason: 'Heartbeat turn ended' })
      }
    }
  }
}
