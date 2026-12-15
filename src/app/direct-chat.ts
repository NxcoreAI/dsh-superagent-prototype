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
  legacyReply?: boolean
  delegated?: string
  attempt?: string
}

/** Binds the main Session's public text to the human request actually consumed by its current turn. */
export class DirectChat {
  private active?: Active
  private readonly listeners = new Set<(trigger: string) => void>()
  private readonly finished = new Map<string, { trigger: string; ticket?: string; failed: boolean }>()

  constructor(private readonly store: Store, private readonly engine: Engine, private readonly outbox: Outbox) {}

  get busy() { return Boolean(this.active) }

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
        if (event.type === 'tool/call' && this.active?.legacyReply && !['orchestrator_reply', 'orchestrator_route'].includes(event.data.name)) {
          this.active.legacyReply = false
        }
        if (event.type === 'turn/end' && this.active) {
          this.finish(this.active, event.data.reason.kind === 'completed')
          wake()
        }
      } catch (error) {
        ctx.logger.warn('Everroom reply failed: %s', String(error))
      }
    })
    const streams = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
      const chat = this.active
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
    this.active = undefined
  }

  snapshot() {
    const chat = this.active
    const draft = chat?.draft.trim() === 'NO_REPLY' ? '' : chat?.draft
    return { active: chat && { trigger: chat.trigger.id, draft }, finished: [...this.finished.values()] }
  }

  private claim(message: UserMessage) {
    if ('form' in message.source && message.source.form !== 'relay') return
    this.reset()
    if (message.source.kind !== 'dsh-superagent' || message.source.form !== 'relay') return
    const first = message.content[0]
    if (first?.type !== 'text') return
    let card
    try { card = JSON.parse(first.text) } catch { return }
    if ((card?.kind !== 'conversation' && card?.kind !== 'candidate') || typeof card.trigger_id !== 'string') return
    const candidate = this.engine.candidate(card.trigger_id)
    if (!candidate || candidate.strength !== 'explicit' || candidate.thread.key !== 'everroom:main') return
    if (message.id !== messageId(key(`candidate:${candidate.evalId}`))) return
    const trigger = candidate.triggers.at(-1)
    if (!trigger || trigger.id !== card.trigger_id || !directChat(trigger)) return
    this.finished.delete(trigger.id)
    const opening = this.store.receipts.get(key('ack', trigger.id))?.text
    this.active = { trigger, evalId: candidate.evalId, draft: '', answered: false, opening }
  }

  private publish(data: SessionEvent<'assistant/message'>['data']) {
    const chat = this.active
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
      if (chat.opening || !channel) return
      this.outbox.send({ id: key('ack', triggerId), channel, kind: 'acknowledgement', replyTo: triggerId, text })
      chat.opening = text
      return
    }
    if (chat.opening !== text) this.engine.reply({ purpose: 'answer', triggerId, text })
    chat.answered = true
  }

  routed(triggerId: string, ticketId: string) {
    if (this.active?.trigger.id === triggerId) {
      this.active.delegated = ticketId
      this.active.draft = ''
    }
  }

  replied(triggerId: string) {
    if (this.active?.trigger.id === triggerId) {
      this.active.legacyReply = true
      this.active.draft = ''
    }
  }

  private finish(chat: Active, completed: boolean) {
    this.reset()
    const trigger = chat.trigger.id
    const answered = chat.answered || chat.legacyReply
    this.finished.set(trigger, { trigger, ticket: chat.delegated, failed: !chat.delegated && (!completed || !answered) })
    this.changed(trigger)
    if (this.finished.size > 32) this.finished.delete(this.finished.keys().next().value!)
    if (this.engine.candidate(trigger)?.evalId === chat.evalId) {
      this.engine.decide(trigger, { evalId: chat.evalId, kind: 'ignore', reason: answered ? 'Answered in chat' : 'Chat turn ended' })
    }
  }
}
