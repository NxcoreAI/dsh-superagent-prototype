/** The Everroom chat routes everything: a message never goes straight to a ticket the thread already has, so the router decides. */
import { afterEach, expect, it } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'
import { everroomKind } from '../src/sources/everroom.ts'
import type { Trigger } from '../src/core/index.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

const THREAD = 'everroom:main'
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
  expect(h.candidates()).toContain(next.id)
  expect(h.runtime.store.triggers.disposition(next.id)).toMatchObject({ fanout: [], evalId: expect.any(String) })
})

it('keeps the thread subscribed after routing, and a routed follow-up still reaches the ticket it is attached to', async () => {
  h = await started()
  const { ticket, sessionId } = await h.acceptedTicket(ask('1', '在任务目录新建 hi.txt'))
  const next = ask('2', '顺便把 note.md 也写三行')
  h.runtime.receive(next)
  await h.runtime.idle()
  expect(h.candidates()).toContain(next.id)
  // The router attaches it to the ticket that owns the work; the worker then has it, and later messages go back to the router.
  expect(await h.route({ kind: 'attach', ticket_id: ticket.id, trigger_id: next.id })).toMatchObject({ ticket: expect.objectContaining({ ticket_id: ticket.id }) })
  await h.runtime.idle()
  expect(h.relays(sessionId)).toContainEqual(expect.objectContaining({ trigger_id: next.id, text: next.text }))
  h.deliveries.mockClear()
  const third = ask('3', '今天日记整理好了吗')
  h.runtime.receive(third)
  await h.runtime.idle()
  expect(h.candidates()).toContain(third.id)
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
