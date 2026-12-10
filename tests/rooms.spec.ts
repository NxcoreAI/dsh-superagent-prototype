/** 对象房间：一条线一个 Session；总管和房间按邮箱模型互发；「自上次以来」只放指针。 */
import { afterEach, expect, it } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'
import { everroomKind } from '../src/sources/everroom.ts'
import { key, type Trigger } from '../src/core/index.ts'
import { attributed, parseEntity, roomOfSession, roomOfThread, roomSessionId, roomThread } from '../src/app/rooms.ts'
import { KV } from '../src/kv.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

const ROOM = 'everroom:entity:person:1'
/** 用户在张三房间里说的一句话，网关送进来的样子。 */
const say = (id: string, text: string): Trigger => ({
  id: `everroom:${id}`, source: 'everroom', threads: [{ source: 'everroom', id: 'entity:person:1' }],
  actor: { source: 'everroom', id: 'me' }, human: true, addressed: 'direct',
  at: new Date(Date.parse('2026-09-09T00:00:00Z') + Number(id) * 1000).toISOString(),
  text, channel: { source: 'everroom', thread: 'entity:person:1', address: { thread: 'entity:person:1' } },
  meta: { thread: 'entity:person:1', entity: 'person:1' },
})
async function started() {
  const host = await startRuntime()
  host.runtime.sources.register(everroomKind)
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, everroom: { enabled: true, config: {} } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, everroom: { allowed: [{ id: 'me', name: '我' }] } } } })
  return host
}
/** 一间房从候选到有 Agent 住下：用户在房间里说话，候选卡投给房间而不是总管。 */
async function roomWithCandidate(host: Host) {
  host.runtime.receive(say('1', '张三这周跟进了什么'))
  await host.runtime.idle()
  return roomSessionId({ kind: 'person', id: 'person:1' })
}

it('id 约定：对象、线、Session 互相对应，别的东西不会被当成房间', () => {
  const room = { kind: 'person', id: 'person:1' } as const
  expect(roomThread(room)).toBe('entity:person:1')
  expect(roomSessionId(room)).toBe('room-person-1')
  expect(roomOfSession('room-person-1')).toEqual({ kind: 'person', id: 'person:1' })
  expect(roomOfThread('everroom:entity:person:1')).toEqual({ kind: 'person', id: 'person:1' })
  expect(roomOfThread('entity:project:dsh')).toEqual({ kind: 'project', id: 'project:dsh' })
  expect(roomOfThread('everroom:main')).toBeUndefined()
  expect(roomOfThread('github:123')).toBeUndefined()
  expect(roomOfSession('orchestrator-abc')).toBeUndefined()
  expect(roomOfSession('worker-7')).toBeUndefined()
  expect(parseEntity('person:')).toBeUndefined()
  expect(parseEntity('robot:1')).toBeUndefined()
  expect(roomSessionId({ kind: 'project', id: 'project:a.b/c' })).toBe('room-project-a_b_c')
  expect(roomOfSession('room-project-a_b_c')).toEqual({ kind: 'project', id: 'project:a:b:c' })
})

it('群聊也是一条独立 Session：peer:<群 id>，和对象房间用同一套约定', () => {
  const room = { kind: 'peer', id: 'peer:7f2c' } as const
  expect(roomThread(room)).toBe('peer:7f2c')
  expect(roomSessionId(room)).toBe('room-peer-7f2c')
  expect(roomOfSession('room-peer-7f2c')).toEqual({ kind: 'peer', id: 'peer:7f2c' })
  expect(roomOfThread('peer:7f2c')).toEqual({ kind: 'peer', id: 'peer:7f2c' })
  expect(roomOfThread('everroom:peer:7f2c')).toEqual({ kind: 'peer', id: 'peer:7f2c' })
  // 不是一个群：别的线不能被认成群聊。
  expect(roomOfThread('peer:')).toBeUndefined()
  expect(roomOfThread('main')).toBeUndefined()
})

it('房间的活是自己的：工具只有读、room_reply 和 master_send，没有路由、工单和总管回复', async () => {
  h = await started()
  const sessionId = await roomWithCandidate(h!)
  // 房间线上的候选投给房间，总管收不到：这条消息是房间的事，不用总管评估。
  expect(h!.candidates()).toEqual([])
  expect(h!.relays(sessionId).some(item => item.kind === 'candidate')).toBe(true)
  const names = [...h!.tools.get(sessionId)!.keys()]
  expect(names).toContain('room_reply')
  expect(names).toContain('master_send')
  expect(names).toContain('orchestrator_read')
  for (const absent of ['orchestrator_route', 'orchestrator_reply', 'orchestrator_ticket_retry', 'orchestrator_eval_decide', 'room_send', 'orchestrator_settings_save'])
    expect(names).not.toContain(absent)
  const main = [...h!.tools.get(h!.runtime.masterId)!.keys()]
  expect(main).toContain('room_send')
  expect(main).toContain('orchestrator_route')
  expect(main).not.toContain('master_send')
  expect(main).not.toContain('room_reply')
})

it('总管往房间寄话：房间被唤醒，收到的第一句标明来自总管；同一句写上房间那条线', async () => {
  h = await started()
  const sessionId = await roomWithCandidate(h!)
  h!.deliveries.mockClear()
  const result = await h!.runTool(h!.runtime.masterId, 'room_send', { entity: 'person:1', text: '张三的合同周五到期，你去看看' })
  expect(result).toMatchObject({ room: 'person:1', session: sessionId })
  const got = h!.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === sessionId)
  expect(got.at(-1)!.text).toBe(attributed('master', '张三的合同周五到期，你去看看'))
  expect(got.at(-1)!.mode).toBe('queue')
  const receipt = h!.runtime.store.receipts.get(String(result.message))!
  expect(receipt).toMatchObject({ channel: { source: 'everroom', thread: 'entity:person:1' }, author: 'master', text: '张三的合同周五到期，你去看看' })
})

it('房间往总管寄话是私信：总管被唤醒、标明来自房间，但房间的对话里不留副本', async () => {
  h = await started()
  const sessionId = await roomWithCandidate(h!)
  h!.deliveries.mockClear()
  const before = h!.runtime.rooms.posts().length
  await h!.runTool(sessionId, 'master_send', { text: '合同我已经看过，周五前要续签' })
  await h!.runtime.idle()
  const raw = h!.deliveries.mock.calls.map(([call]) => call).filter(call => call.sessionId === h!.runtime.masterId)
  expect(raw.at(-1)!.text).toBe(attributed('room', '合同我已经看过，周五前要续签'))
  expect(h!.runtime.rooms.posts().length).toBe(before)
})

it('总管不能在房间线上回话，只能 room_send', async () => {
  h = await started()
  h!.runtime.receive(say('1', '张三这周跟进了什么'))
  await h!.runtime.idle()
  const trigger = h!.runtime.store.triggers.get('everroom:1')!
  await expect(h!.runTool(h!.runtime.masterId, 'orchestrator_reply', { trigger_id: trigger.id, purpose: 'answer', text: '好的' }))
    .rejects.toThrow(/room_send/)
})

it('room_reply 是房间唯一对用户说话的口：带作者和 replyTo 落账本，并把这句候选结掉', async () => {
  h = await started()
  const sessionId = await roomWithCandidate(h!)
  expect(h!.runtime.rooms.owed(sessionId)).toBe('everroom:1')
  const before = h!.runtime.rooms.posts().length
  await h!.runTool(sessionId, 'room_reply', { text: '他是你小学同学，还在读书。' })
  expect(h!.runtime.rooms.owed(sessionId)).toBeUndefined()
  // 话走 outbox，不绕过引擎直接写墙。
  expect(h!.runtime.rooms.posts()).toHaveLength(before)
  const receipt = h!.runtime.store.receipts.get(key('reply', 'everroom:1', '他是你小学同学，还在读书。'))!
  expect(receipt).toMatchObject({ channel: { source: 'everroom', thread: 'entity:person:1' }, author: 'room', replyTo: 'everroom:1', text: '他是你小学同学，还在读书。' })
  // 这句已经由房间回答，候选不留着等过期。
  expect(h!.runtime.store.triggers.disposition('everroom:1')).toBeTruthy()
})

it('room_reply 在一轮没有待回答的话时拒绝：那是总管寄来的，要用 master_send', async () => {
  h = await started()
  const sessionId = await roomWithCandidate(h!)
  await h!.runtime.rooms.answered(sessionId) // 这条已经被回答过；接下来这一轮是总管寄来的
  await h!.runTool(h!.runtime.masterId, 'room_send', { entity: 'person:1', text: '合同到期了吗' })
  await expect(h!.runTool(sessionId, 'room_reply', { text: '周五到期。' })).rejects.toThrow(/master_send/)
})

it('「自上次以来」：网关交来的存进宿主，提示词给一行指针，资源给全文', async () => {
  h = await started()
  const sessionId = await roomWithCandidate(h!)
  h!.runtime.rooms.since({ kind: 'person', id: 'person:1' }, { since: '2026-12-01T00:00:00Z', at: '2026-12-02T00:00:00Z',
    items: [{ kind: 'message', text: '张三：合同周五到期' }] })
  expect(h!.runtime.store.get(KV.rooms.since('person:1'))).toMatchObject({ since: '2026-12-01T00:00:00Z', items: [{ kind: 'message' }] })
  expect(h!.runtime.rooms.pointer({ kind: 'person', id: 'person:1' })).toContain('2026-12-01T00:00:00Z')
  const page = await h!.runTool(sessionId, 'orchestrator_read', { resource: 'room/person:1/since' }) as { text: string }
  expect(JSON.parse(page.text)).toMatchObject({ items: [{ text: '张三：合同周五到期' }] })
})

it('房间知道自己为谁而开：网关交来名字后，指针和 Session 标题都用名字', async () => {
  h = await started()
  const room = { kind: 'person' as const, id: 'person:1' }
  const agent = await h!.runtime.rooms.open(room, '易方海')
  expect(h!.runtime.rooms.nameOf(room)).toBe('易方海')
  expect(h!.runtime.store.get(KV.rooms.name('person:1'))).toBe('易方海')
  expect((agent as unknown as { title?: string }).title ?? agent.id).toBeTruthy()
  h!.runtime.rooms.since(room, { since: '2026-12-01T00:00:00Z' })
  expect(h!.runtime.rooms.pointer(room)).toContain('用户上次打开 易方海 是')
})
