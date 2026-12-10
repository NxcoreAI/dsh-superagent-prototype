/** Mailbox tools between the main Session and entity rooms (`rooms.ts`): each side writes into the other's Session. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { threadKey } from '../../core/index.ts'
import type { Rooms } from '../rooms.ts'
import { parseEntity, roomOfSession } from '../rooms.ts'
import type { MainToolsHost } from './main.ts'
import { tool, type Tool } from './tool.ts'

/** The main Session's tool: a sentence to a room, which wakes the room's Session; the same sentence is written on the room's wall. */
export function roomSendTool(host: { readonly rooms: Rooms }): Tool {
  return tool({
    name: 'room_send',
    description: 'Send a sentence to an entity room (person, project or matter); it wakes the room\'s agent. '
      + 'You do not wait; it answers with master_send if it has something for you. The user sees this sentence on the room\'s wall. '
      + 'The only way for the main Session to speak on a room\'s thread: orchestrator_reply refuses one.',
    schema: z.object({
      entity: z.string().min(1).describe('The room\'s entity as the candidate card names it: person:1, project:<id> or matter:<id>.'),
      text: z.string().min(1).max(20000),
    }).strict(),
    execute: async args => host.rooms.send(room(args.entity), args.text),
  })
}
/**
 * A room's tools, by role (A): a room does its own work and answers; it does not route, evaluate or open tickets.
 * So it keeps only the reads, its own reply to the user, and mail to the main Session — the main Session dispatches.
 */
const ROOM_KEEPS = new Set(['orchestrator_read'])
export function roomTools(host: MainToolsHost, agent: Agent, base: Tool[]): Tool[] {
  const room = roomOfSession(agent.id)
  const rooms = host.rooms
  if (!room || !rooms) throw new Error('Not a room Session')
  return [...base.filter(item => ROOM_KEEPS.has(item.name)),
    tool({
      name: 'room_reply',
      description: 'Say something to the user in this room. This is the only way your words reach them: nothing else you write is published. '
        + 'Answer the message he just sent, in his language; do not narrate what you did. Use master_send instead for something meant for the main Session.',
      schema: z.object({ text: z.string().min(1).max(20000) }).strict(),
      execute: async args => {
        const triggerId = rooms.owed(agent.id)
        if (!triggerId) throw new Error('Nobody is waiting for an answer here: this turn is a message from the main Session. Use master_send to answer it.')
        const reply = host.engine.reply({ purpose: 'answer', triggerId, text: args.text })
        rooms.answered(agent.id)
        // The room answered it itself, so this message needs no ticket: close its Eval without letting it expire.
        try { host.engine.decide(triggerId, { kind: 'ignore', reason: '房间自己回答了这条消息，不需要工单' }) }
        catch (error) { host.context.logger.warn('dsh-superagent could not close the Eval of %s: %s', triggerId, String(error)) }
        await host.sendReplies()
        return { status: host.store.replyStatus(reply.id) ?? reply.status }
      },
    }),
    tool({
      name: 'master_send',
      description: 'Send a private sentence to the main Session (the orchestrator); it wakes it, and it reads this as coming from this room, not from the user. '
        + 'You do not wait; its answer arrives here as a message. Nothing of this is written on the room\'s wall.',
      schema: z.object({ text: z.string().min(1).max(20000) }).strict(),
      execute: async args => rooms.sendToMaster(room, args.text),
    })]
}
/** Whether `triggerId` sits on an entity room's thread, so a reply to it must go through `room_send` instead. */
export function roomOfTrigger(store: MainToolsHost['store'], triggerId: string | undefined): string | undefined {
  const trigger = triggerId ? store.triggers.get(triggerId) : undefined
  for (const ref of trigger?.threads ?? []) {
    const key = threadKey(ref)
    const at = key.indexOf('entity:')
    const entity = at >= 0 ? key.slice(at + 'entity:'.length) : undefined
    if (entity) return parseEntity(entity)?.id
  }
  return undefined
}
export const repliesToRoom = (store: MainToolsHost['store'], triggerId: string | undefined): boolean => roomOfTrigger(store, triggerId) !== undefined
function room(entity: string) {
  const at = entity.indexOf(':')
  const kind = entity.slice(0, at)
  if (at <= 0 || !['person', 'project', 'matter', 'peer'].includes(kind) || !entity.slice(at + 1)) throw new Error(`Not an entity room: ${entity}`)
  return { kind: kind as 'person' | 'project' | 'matter', id: entity }
}
