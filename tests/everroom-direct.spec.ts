/** The Everroom chat routes everything: a message never goes straight to a ticket the thread already has, so the router decides. */
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startRuntime, type Host } from './fixtures/host.ts'
import { everroomKind, messageTrigger, nativeImages } from '../src/sources/everroom.ts'
import { key, type Trigger } from '../src/core/index.ts'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'

let h: Host | undefined
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); await h?.stop(); h = undefined })

const THREAD = 'everroom:main'
const conversations = (host: Host) => host.relays(host.runtime.masterId).filter(item => item.kind === 'conversation')
/** A message the user sent in the desktop chat, as the Everroom source makes it. */
const ask = (id: string, text: string): Trigger => ({
  id: `everroom:${id}`, source: 'everroom', threads: [{ source: 'everroom', id: 'main' }],
  actor: { source: 'everroom', id: 'me' }, human: true, addressed: 'direct',
  at: new Date(Date.parse('2026-09-09T00:00:00Z') + Number(id) * 1000).toISOString(),
  text, channel: { source: 'everroom', thread: 'main', address: { thread: 'main' } }, meta: { thread: 'main' },
})

/** Registers the Everroom kind and allows the user `me`, as the deployment's settings do. */
async function started() {
  const host = await startRuntime()
  host.runtime.sources.register(everroomKind)
  const settings = host.runtime.store.settings()
  host.runtime.store.saveSettings({ ...settings, sources: { ...settings.sources, everroom: { enabled: true, config: {} } },
    policy: { ...settings.policy, sources: { ...settings.policy.sources, everroom: { allowed: [{ id: 'me', name: '我' }] } } } })
  return host
}

it('sends every message on a thread a ticket already has to the router, not to that ticket\'s worker', async () => {
  h = await started()
  const { ticket, sessionId } = await h.acceptedTicket(ask('1', '在任务目录新建 hi.txt'))
  expect(h.runtime.store.threads.get(THREAD)!.subscriptions).toContain(ticket.id)
  h.deliveries.mockClear()
  const next = ask('2', '这周有什么要我跟进的')
  h.runtime.receive(next)
  await h.runtime.idle()
  // Nothing reached the worker; the message waits on the main Session, which decides whether it is new work, a follow-up
  // to the ticket, or a question it answers itself.
  expect(h.relays(sessionId)).toEqual([])
  expect(conversations(h)).toContainEqual(expect.objectContaining({ trigger_id: next.id, text: next.text }))
  expect(h.runtime.store.triggers.disposition(next.id)).toMatchObject({ fanout: [], evalId: expect.any(String) })
})

it('keeps the thread subscribed after routing, and a routed follow-up still reaches the ticket it is attached to', async () => {
  h = await started()
  const { ticket, sessionId } = await h.acceptedTicket(ask('1', '在任务目录新建 hi.txt'))
  const next = ask('2', '顺便把 note.md 也写三行')
  h.runtime.receive(next)
  await h.runtime.idle()
  expect(conversations(h)).toContainEqual(expect.objectContaining({ trigger_id: next.id }))
  // The router attaches it to the ticket that owns the work; the worker then has it, and later messages go back to the router.
  expect(await h.route({ kind: 'attach', ticket_id: ticket.id, trigger_id: next.id })).toMatchObject({ ticket: expect.objectContaining({ ticket_id: ticket.id }) })
  await h.runtime.idle()
  expect(h.relays(sessionId)).toContainEqual(expect.objectContaining({ trigger_id: next.id, text: next.text }))
  h.deliveries.mockClear()
  const third = ask('3', '今天日记整理好了吗')
  h.runtime.receive(third)
  await h.runtime.idle()
  expect(conversations(h)).toContainEqual(expect.objectContaining({ trigger_id: third.id }))
})

it('answers a routed question without a ticket, though the ticket on the thread still subscribes to it', async () => {
  h = await started()
  await h.acceptedTicket(ask('1', '在任务目录新建 hi.txt'))
  const question = ask('2', '今天有什么要注意的')
  h.runtime.receive(question)
  await h.runtime.idle()
  // Nobody took the message up, so the main Session answers it itself: the subscription alone does not make it a ticket's.
  expect(await h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'answer', trigger_id: question.id, text: '今天没有要紧事。' }))
    .toMatchObject({ status: expect.any(String) })
})

it('carries native image refs in the trigger meta', () => {
  const image = { attachmentId: 'att-1', mediaType: 'image/png', bytes: 4, width: 1, height: 1 } as unknown as ImageAttachmentRef
  const trigger = messageTrigger({ thread: 'main' }, '看这张图', [image])
  expect(trigger.meta.images).toEqual([image])
})

it('turns gateway image paths into attachment refs, skipping paths that are not usable images', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'everroom-images-'))
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nK0AAAAASUVORK5CYII=', 'base64')
  const path = join(dir, 'dot.png')
  writeFileSync(path, png)
  const saved: Array<{ data: Uint8Array; mediaType: string; name?: string }> = []
  const store = {
    imageLimits: { maxImageBytes: 1024 * 1024, maxImagesPerMessage: 8, maxMessageImageBytes: 1024 * 1024 },
    saveImage: async (input: { data: Uint8Array; mediaType: string; name?: string }) => {
      saved.push(input)
      return { attachmentId: 'att-1', mediaType: input.mediaType, bytes: input.data.length, width: 1, height: 1 }
    },
  }
  const ctx = { get: (key: string) => key === 'attachments' ? store : undefined }
  try {
    const images = await nativeImages(ctx as never, {
      images: [
        { path, mime: 'image/png', name: 'dot.png' },
        { path: '../outside.png', mime: 'image/png' },
        { path, mime: 'image/heic' },
      ],
    })
    expect(images).toEqual([{ attachmentId: 'att-1', mediaType: 'image/png', bytes: png.length, width: 1, height: 1 }])
    expect(saved).toHaveLength(1)
    expect(saved[0]!.name).toBe('dot.png')
    expect(Buffer.from(saved[0]!.data)).toEqual(png)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

it('runs gateway heartbeats in the main Session while keeping plain text private and letting user chat cut in', async () => {
  h = await started()
  const beat = messageTrigger({ text: 'heartbeat', thread: 'main', id: 'mem-beat-1', host: true }, 'heartbeat')
  // Heartbeats stay on their own thread key (`main:host`) so DirectChat never publishes their plain text as a user reply,
  // while their channel still points to `main` for explicit notices.
  expect(beat.threads).toEqual([{ source: 'everroom', id: 'main:host' }])
  expect(beat.channel).toEqual({ source: 'everroom', thread: 'main', address: { thread: 'main' } })
  h.runtime.receive(beat)
  await h.runtime.idle()
  expect(h.relays(h.runtime.masterId)).toContainEqual(expect.objectContaining({ kind: 'candidate', trigger_id: beat.id }))
  // Plain text during a heartbeat stays private (never written to outbox).
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '后台记录' }] } })
  expect(h.runtime.store.db.prepare('SELECT id FROM outbox').all()).toHaveLength(0)
  // An explicit notice from the single main Session delivers to the user's main channel.
  const sent = await h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'notice', trigger_id: beat.id, text: '社区登录过期了。' })
  expect(sent).toMatchObject({ status: expect.any(String) })
  const notice = h.runtime.store.db.prepare("SELECT value FROM outbox WHERE value ->> '$.text' = ?").get('社区登录过期了。') as { value: string }
  expect(JSON.parse(notice.value).channel).toEqual(beat.channel)
  // While the heartbeat is still evaluating on `everroom:main:host`, a user message on `everroom:main` is not held behind it in the thread queue.
  const next = ask('2', '先帮我看一下明天的安排')
  h.runtime.receive(next)
  await h.runtime.idle()
  expect(conversations(h)).toContainEqual(expect.objectContaining({ trigger_id: next.id }))
  expect(h.runtime.store.threads.get('everroom:main:host')!.evaluating).toBeTruthy()
  expect(h.runtime.store.threads.get(THREAD)!.evaluating).toBeTruthy()
  expect(h.runtime.engine.candidate(next.id)?.strength).toBe('explicit')
})

function emit(host: Host, type: string, data: unknown, id = host.runtime.masterId) {
  const agent = host.agents.get(id) as unknown as { session: never }
  host.ctx.emit('session/event', agent.session, { type, data } as never)
}

function stream(host: Host, frame: object) {
  host.ctx.emit('agent/assistant-stream', { agent: host.agents.get(host.runtime.masterId), frame } as never)
}

it('keeps routing internal and closes a conversational turn without model tool calls', async () => {
  h = await started()
  const trigger = ask('1', '嗯，终于交了')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  const [card] = conversations(h)
  expect(card).toMatchObject({ thread: THREAD, text: trigger.text, trigger_id: trigger.id })
  for (const field of ['strength', 'mode', 'batch', 'related_tickets', 'tickets_total']) expect(card).not.toHaveProperty(field)
  expect(card?.next_action).toContain('no routing or message audit')
  expect(h.runtime.engine.candidate(trigger.id)?.strength).toBe('explicit')
  const text = '折腾这么久，今晚能松口气了。'
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text }] } })
  emit(h, 'turn/end', { reason: { kind: 'completed' } })
  await h.runtime.idle()
  expect(h.runtime.engine.candidate(trigger.id)).toBeUndefined()
  expect(h.runtime.store.receipts.get(key('reply', trigger.id, text))).toMatchObject({ status: 'sent', text })
})

it('delivers the model’s own news opening once and follows up with its result', async () => {
  vi.stubEnv('EVERROOM_WEB_SEARCH_ENABLED', '1')
  h = await started()
  const trigger = messageTrigger({ id: 'turn-news', ledgerThread: 't-other' }, '去给我看下今天最新的新闻。')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toBeUndefined()
  const card = h.relays(h.runtime.masterId).at(-1)
  expect(card?.next_action).toContain('quick check')
  expect(card?.next_action).toContain('visible text before tools')
  expect(card).not.toHaveProperty('already_sent')
  const line = '我先对一下今天的头条和原始报道。'
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: line }, { type: 'tool-call', name: 'web_search' }] } })
  await h.runtime.idle()
  const opening = h.runtime.store.receipts.get(key('ack', trigger.id))
  expect(opening).toMatchObject({ status: 'sent', kind: 'acknowledgement', replyTo: trigger.id, text: line, channel: { address: { ledgerThread: 't-other' } } })
  for (const name of ['web_search', 'web_fetch', 'web_fetch']) {
    emit(h, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'private' }, { type: 'tool-call', name }] } })
  }
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '我再去查。' }, { type: 'tool-call', name: 'web_search' }] } })
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '查询失败。' }] } })
  emit(h, 'turn/end', { reason: { kind: 'completed' } })
  await h.runtime.idle()
  expect(h.runtime.store.db.prepare('SELECT id FROM outbox ORDER BY rowid').all()).toEqual([
    { id: opening!.id },
    { id: key('progress', trigger.id, '1') },
    { id: key('reply', trigger.id, '查询失败。') },
  ])
})

it('gives the model the disabled search state without speaking on its behalf', async () => {
  vi.stubEnv('EVERROOM_WEB_SEARCH_ENABLED', '0')
  h = await started()
  const trigger = ask('1', '今天有哪些新闻？')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toBeUndefined()
  expect(h.relays(h.runtime.masterId).at(-1)?.web_search).toContain('Off in Baud')
})

it('keeps a tool-only lookup silent without publishing reasoning or tool arguments', async () => {
  h = await started()
  const trigger = ask('1', 'What happened to the company?')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toBeUndefined()
  emit(h, 'assistant/message', { message: { content: [{ type: 'reasoning', text: 'private' }, { type: 'tool-call', name: 'web_search', arguments: 'secret' }] } })
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toBeUndefined()
  expect(h.runtime.store.db.prepare('SELECT id FROM outbox').all()).toHaveLength(0)
})

it.each(['申请奇绩创坛的原因怎么写？', '你好', '只要结果，查一下新闻', '查一下日程', 'Find me a resume'])('thinking and lookup keywords never create an extra message: %s', async text => {
  h = await started()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const trigger = ask('1', text)
  h.runtime.receive(trigger)
  await h.runtime.idle()
  await vi.advanceTimersByTimeAsync(20_000)
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toBeUndefined()
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '直接回答' }] } })
  emit(h, 'turn/end', { reason: { kind: 'completed' } })
  expect(h.runtime.store.db.prepare('SELECT id FROM outbox').all()).toEqual([{ id: key('reply', trigger.id, '直接回答') }])
})

it('does not send a timer acknowledgement during a streamed reply or after completion', async () => {
  h = await started()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const trigger = ask('1', '明天有什么安排')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  stream(h, { type: 'start', attemptId: 'one' })
  stream(h, { type: 'chunk', attemptId: 'one', chunk: { type: 'text-delta', text: '上午' } })
  await vi.advanceTimersByTimeAsync(2000)
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '上午开会。' }] } })
  emit(h, 'turn/end', { reason: { kind: 'completed' } })
  await vi.advanceTimersByTimeAsync(3000)
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toBeUndefined()
})

it('streams only the current human answer, then commits the opening and final text once and releases the queue', async () => {
  h = await started()
  const trigger = messageTrigger({ id: 'turn-1', ledgerThread: 't-other' }, '之前那份简历在哪？')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  for (const form of ['instructions', 'catalog', 'snapshot', 'notice']) {
    emit(h, 'user/message', { source: { kind: 'context', form }, content: [] })
  }
  expect(h.runtime.chat.snapshot().active?.trigger).toBe(trigger.id)
  stream(h, { type: 'start', attemptId: 'one' })
  stream(h, { type: 'chunk', attemptId: 'one', chunk: { type: 'reasoning-delta', text: 'private' } })
  stream(h, { type: 'chunk', attemptId: 'one', chunk: { type: 'text-delta', text: '我去找' } })
  expect(h.runtime.chat.snapshot().active?.draft).toBe('我去找')
  stream(h, { type: 'end', attemptId: 'one', outcome: { kind: 'abandoned' } })
  expect(h.runtime.chat.snapshot().active?.draft).toBe('')
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '我去翻聊天。' }, { type: 'tool-call', name: 'bash' }] } })
  expect(h.runtime.store.receipts.get(key('ack', trigger.id))).toMatchObject({ text: '我去翻聊天。', replyTo: trigger.id })
  expect(h.runtime.engine.candidate(trigger.id)).toBeDefined()
  const answer = { message: { content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text: '找到了。' }] } }
  emit(h, 'assistant/message', answer)
  emit(h, 'assistant/message', answer)
  emit(h, 'turn/end', { reason: { kind: 'completed' } })
  await h.runtime.idle()
  expect(h.runtime.engine.candidate(trigger.id)).toBeUndefined()
  expect(h.runtime.chat.snapshot().finished).toEqual([{ trigger: trigger.id, failed: false }])
  expect(h.runtime.store.receipts.get(key('reply', trigger.id, '找到了。'))).toMatchObject({ status: 'sent', channel: { address: { ledgerThread: 't-other' } } })
  expect(h.runtime.store.db.prepare('SELECT id FROM outbox').all()).toHaveLength(2)
})

it('does not publish the closing recap after the old reply tool or interrupted drafts', async () => {
  h = await started()
  const trigger = ask('1', '你好')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  emit(h, 'assistant/message', { interrupted: true, message: { content: [{ type: 'text', text: '半句' }] } })
  await h.runTool(h.runtime.masterId, 'orchestrator_reply', { trigger_id: trigger.id, purpose: 'answer', text: '你好！' })
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '已完成回复。' }] } })
  emit(h, 'turn/end', { reason: { kind: 'completed' } })
  expect(h.runtime.store.db.prepare('SELECT id FROM outbox').all()).toEqual([{ id: key('reply', trigger.id, '你好！') }])
})

it('hands off work once and delivers the ready result to the original conversation', async () => {
  h = await started()
  const trigger = messageTrigger({ id: '1', ledgerThread: 't-project' }, '整理文件')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '我去整理。' }, { type: 'tool-call', name: 'orchestrator_route' }] } })
  const result = await h.route({ kind: 'accept', trigger_id: trigger.id, title: '整理', worktree_name: 'sort-files', acknowledgement: '收到。' })
  const ticket = (result.ticket as { ticket_id: string }).ticket_id
  await h.runtime.idle()
  for (const id of [h.runtime.masterId, `worker-${ticket}`]) {
    emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '内部记录' }] } }, id)
  }
  emit(h, 'turn/end', { reason: { kind: 'completed' } })
  expect(h.runtime.chat.snapshot().finished).toEqual([{ trigger: trigger.id, ticket, failed: false }])
  expect(h.runtime.store.db.prepare('SELECT id FROM outbox').all()).toEqual([{ id: key('ack', trigger.id) }])
  await h.runTool(`worker-${ticket}`, 'orchestrator_report', { state: 'ready', summary: '完成整理' })
  await h.runtime.idle()
  expect(h.relays(h.runtime.masterId).at(-1)).toMatchObject({ kind: 'worker_report', state: 'ready' })
  await h.runTool(h.runtime.masterId, 'orchestrator_reply', { purpose: 'result', ticket_id: ticket, text: '文件整理好了。' })
  expect(h.runtime.store.receipts.get(key('reply', ticket, '文件整理好了。'))).toMatchObject({ status: 'sent', channel: { address: { ledgerThread: 't-project' } } })
})

it('keeps consecutive chat requests separate when several arrived during a lookup', async () => {
  h = await started()
  const requests = [ask('1', '查一下'), ask('2', '有结果吗'), ask('3', '明天呢')]
  for (const request of requests) h.runtime.receive(request)
  await h.runtime.idle()
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '查到了' }] } })
  emit(h, 'turn/end', { reason: { kind: 'completed' } })
  await h.runtime.idle()
  expect(h.runtime.engine.candidate('everroom:2')?.triggers.map(item => item.id)).toEqual(['everroom:2'])
  expect(h.runtime.store.threads.get(THREAD)?.pending).toEqual(['everroom:3'])
})

it('auto-closes a heartbeat candidate on turn/end so unhandled heartbeats never stall or redeliver', async () => {
  h = await started()
  const beat = messageTrigger({ text: 'heartbeat', thread: 'main', id: 'mem-beat-auto-close', host: true }, 'heartbeat')
  h.runtime.receive(beat)
  await h.runtime.idle()
  expect(h.runtime.store.threads.get('everroom:main:host')!.evaluating).toBeTruthy()
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '已静默处理。' }] } })
  emit(h, 'turn/end', { reason: { kind: 'completed' } })
  await h.runtime.idle()
  expect(h.runtime.store.threads.get('everroom:main:host')!.evaluating).toBeFalsy()
  expect(h.runtime.engine.candidate(beat.id)).toBeUndefined()
  expect(h.runtime.store.db.prepare('SELECT id FROM outbox').all()).toHaveLength(0)
})

it('publishes multiple mid-task progress updates during long work without swallowing them', async () => {
  h = await started()
  const trigger = ask('10', '帮我查一下给 Andy 发的简历并核对日期')
  h.runtime.receive(trigger)
  await h.runtime.idle()
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '我去翻下你给 Andy 发的微信记录。' }, { type: 'tool-call', name: 'bash' }] } })
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '找到简历了，在 12/01 的聊天里，我顺手核对下里面和报名表的年份。' }, { type: 'tool-call', name: 'bash' }] } })
  emit(h, 'assistant/message', { message: { content: [{ type: 'text', text: '核对完了，简历写的是 2025.09–2025.12。' }] } })
  emit(h, 'turn/end', { reason: { kind: 'completed' } })
  const rows = h.runtime.store.db.prepare('SELECT value FROM outbox').all() as { value: string }[]
  const messages = rows.map(r => JSON.parse(r.value) as { kind: string; text: string })
  expect(messages.map(m => [m.kind, m.text])).toEqual([
    ['acknowledgement', '我去翻下你给 Andy 发的微信记录。'],
    ['progress', '找到简历了，在 12/01 的聊天里，我顺手核对下里面和报名表的年份。'],
    ['reply', '核对完了，简历写的是 2025.09–2025.12。'],
  ])
})
