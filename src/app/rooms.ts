/**
 * 对象房间：一个项目、一个人或一件事各有一条专属对话，由一个独立的 dsh Session 住着。
 *
 * 房间和总管之间按 Claude Code Agent Teams 的邮箱模型互发：一方把一句话送进对方的 Session（送达即唤醒，这句话就是对方的下一条
 * prompt），同一句话也写进宿主线账本，让用户点开就能看到他们互发的会话。发消息的一方不等回复；房间因为总管的一句话而起的那一轮，
 * 结束时的最后一句自动回到总管。
 *
 * 这里只放与房间有关的 id 约定、寄送与「自上次以来」的记录；Session 的创建、提示词和工具在 `sessions.ts`、`tools/room.ts`。
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { KV } from '../kv.ts'
import { key } from '../core/index.ts'

export type RoomKind = 'person' | 'project' | 'matter' | 'peer'
/** 一间房间的对象：`id` 是状态页的规范 id，如 `person:1`、`project:dsh`、`matter:7`。 */
export interface Room { kind: RoomKind; id: string }
/** 一句话是谁说的：`master` 是总管，`room` 是房间里的 Agent。 */
export type Author = 'master' | 'room'
/** 用户上次打开这个对象的时间，由网关交来；`items` 是网关顺手带来的变化卡片，可以没有——房间自己按时间去查。 */
export interface RoomSince { since: string; at?: string; items?: unknown[] }

/** 宿主线的 thread key 前缀：`everroom:entity:<kind>:<id>`。 */
export const ENTITY_THREAD = 'entity:'
/** 群聊的宿主线：`peer:<群 id>`。它和对象房间一样是一个独立 Session，只是墙上不是对象页而是那两个人的群。 */
export const PEER_THREAD = 'peer:'
const ROOM_PREFIX = 'room-'

const KINDS: readonly RoomKind[] = ['person', 'project', 'matter', 'peer']
const safe = (text: string) => text.replace(/[^a-zA-Z0-9-]/g, '-')
const unsafe = (text: string) => text.replace(/[^a-zA-Z0-9-]/g, '_')

/** 房间的对象 id（`person:1`）与它的种类和内部 id。 */
export function parseEntity(entity: string): Room | undefined {
  const at = entity.indexOf(':')
  if (at <= 0) return undefined
  const kind = entity.slice(0, at) as RoomKind
  if (!KINDS.includes(kind)) return undefined
  const inner = entity.slice(at + 1)
  return inner ? { kind, id: entity } : undefined
}
/** 房间在宿主线上的 thread（不带 source 前缀）：`entity:person:1`；群聊是 `peer:<群 id>`。 */
export const roomThread = (room: Room): string => room.kind === 'peer' ? room.id : `${ENTITY_THREAD}${room.id}`
/** 房间的 dsh Session id：`room-person-1`；内部 id 里不能做文件名的字符换成 `_`，分隔用 `-`。 */
export const roomSessionId = (room: Room): string => `${ROOM_PREFIX}${safe(room.kind)}-${unsafe(room.id.slice(room.kind.length + 1))}`
/** 一个 dsh Session 是不是房间，是哪间的。 */
export function roomOfSession(sessionId: string): Room | undefined {
  if (!sessionId.startsWith(ROOM_PREFIX)) return undefined
  const rest = sessionId.slice(ROOM_PREFIX.length)
  const dash = rest.indexOf('-')
  return dash > 0 ? parseEntity(`${rest.slice(0, dash)}:${rest.slice(dash + 1).replace(/_/g, ':')}`) : undefined
}
/** 一条宿主线（`everroom:entity:person:1`、`peer:<群 id>`，或都不带 source 前缀）是不是房间的，是哪间的。 */
export function roomOfThread(thread: string): Room | undefined {
  // 剥掉 source 前缀（`everroom:`），但 `entity:` / `peer:` 本身也是前缀，别一起剥了。
  const at = thread.indexOf(':')
  const bare = at >= 0 && !thread.startsWith(ENTITY_THREAD) && !thread.startsWith(PEER_THREAD) ? thread.slice(at + 1) : thread
  if (bare.startsWith(PEER_THREAD)) return parseEntity(bare)
  return bare.startsWith(ENTITY_THREAD) ? parseEntity(bare.slice(ENTITY_THREAD.length)) : undefined
}
/** 「来自谁」的前缀：收到的消息来自另一个会话，不是用户。 */
export const attributed = (author: Author, text: string): string =>
  `【${author === 'master' ? '来自总管' : '来自房间'}，这不是用户说的话】${text}`

export interface RoomsHost {
  readonly store: { get<V>(key_: string & { __value?: V }): V | undefined; set<V>(key_: string & { __value?: V }, value: V): void }
  readonly sessions: {
    /** Create the room's Session if it is not there yet and wake it with `text`. */
    ensure(sessionId: string, cwd: string, title: string, role: 'room'): Promise<Agent>
    prompt(sessionId: string, requestId: string, text: string, mode: 'queue' | 'steer'): Promise<void>
    /** Wake the main Session with `text` as a relayed report. */
    relay(requestId: string, text: string): void
  }
  readonly stateDir: string
  /** Queue a message for the Everroom thread of `thread`, with its author, and deliver what is queued. */
  post(thread: string, text: string, author: Author, replyTo?: string): Promise<string>
}

/** Rooms: 寄送到房间、从房间寄回总管，和每间房「自上次以来」的记录。 */
export class Rooms {
  /** 用户在这条线上说的、房间还没回答的那一句话：`room_reply` 回答的正是它。 */
  private readonly asks = new Map<string, string>()
  /** The room Sessions this process created, which a shutdown cancels with the others. */
  private readonly known = new Set<string>()
  private readonly posted: { id: string; thread: string; text: string; author: Author }[] = []
  constructor(private readonly host: RoomsHost) {}
  sessionIds(): string[] { return [...this.known] }
  /** The messages written on walls so far, oldest first: who said what, where, under which receipt. */
  posts(): { id: string; thread: string; text: string; author: Author }[] { return [...this.posted] }

  /** The user's message on this room's thread arrived: this is what the room owes an answer to. */
  asked(sessionId: string, triggerId: string): void { this.asks.set(sessionId, triggerId) }
  /** What this room still owes an answer to, if anything: `room_reply` answers exactly this. */
  owed(sessionId: string): string | undefined { return this.asks.get(sessionId) }
  /** The room answered that message: nothing else is owed for it. */
  answered(sessionId: string): void { this.asks.delete(sessionId) }
  /** 取消时也不再催。 */
  forget(sessionId: string): void { this.asks.delete(sessionId) }

  /** Resolve or create a room's Session without waking it; its first message comes by way of `prompt`. */
  open(room: Room, name?: string): Promise<Agent> {
    if (name) this.host.store.set(KV.rooms.name(room.id), name)
    this.known.add(roomSessionId(room))
    return this.host.sessions.ensure(roomSessionId(room), this.host.stateDir, name ?? (room.kind === 'peer' ? '群聊' : `${room.id} 房间`), 'room')
  }
  /** 总管寄一句话到房间：送达即唤醒，同一句话写上房间那条线。 */
  async send(room: Room, text: string, name?: string): Promise<{ room: string; session: string; message: string }> {
    const sessionId = roomSessionId(room)
    const agent = await this.open(room, name)
    this.known.add(agent.id)
    await this.host.sessions.prompt(agent.id, `room-send:${key(text)}`, attributed('master', text), 'queue')
    const message = await this.post(roomThread(room), text, 'master')
    return { room: room.id, session: agent.id, message }
  }
  /** 房间寄一句话到总管：这是一封私信——只唤醒总管，不在房间的对话里留下副本（用户不需要看房间的内部汇报）。 */
  async sendToMaster(room: Room, text: string): Promise<{ sent: true }> {
    await this.host.sessions.relay(`master-send:${key(room.id + text)}`, attributed('room', text))
    return { sent: true as const }
  }

  private async post(thread: string, text: string, author: Author, replyTo?: string): Promise<string> {
    const id = await this.host.post(thread, text, author, replyTo)
    this.posted.push({ id, thread, text, author })
    return id
  }
  /** The gateway hands over what changed on the entity since the user last looked; the room's prompt points at it. */
  since(room: Room, diff: RoomSince): void { this.host.store.set(KV.rooms.since(room.id), diff) }
  sinceOf(room: Room): RoomSince | undefined { return this.host.store.get(KV.rooms.since(room.id)) }
  /** The room's prompt line: when the user last looked, for the room to look up what changed since itself. */
  /** The room's display name as the gateway last handed it over; `undefined` until then. */
  nameOf(room: Room): string | undefined { return this.host.store.get(KV.rooms.name(room.id)) }
  pointer(room: Room): string | undefined {
    const diff = this.sinceOf(room)
    if (!diff?.since) return undefined
    const count = diff.items?.length ?? 0
    return `## 自上次以来\n用户上次打开 ${this.nameOf(room) ?? room.id} 是 ${diff.since}。之后与它有关的变化由你自己查：先用记忆 / 历史工具按这个时间找，`
      + (count ? `网关带来的 ${count} 条在资源 room/${room.id}/since。` : `网关这次没有带清单。`)
  }
}
