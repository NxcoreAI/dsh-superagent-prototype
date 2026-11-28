/** Long-term memory: what the deployment's store puts in a prompt, the tools that read and write it, and that it is off without one. */
import { createServer, type Server } from 'node:http'
import { afterEach, expect, it } from 'vitest'
import { AgentMemory, type MemoryItem } from '../src/app/memory.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
let server: Server | undefined
/** Every request the plugin made, in order. */
const calls: { method: string; path: string; body?: Record<string, unknown> }[] = []
let card: MemoryItem[] = []
let found: MemoryItem[] = []
/** What the Gateway renders for the two prompt sections: rules never cut, memory by hippo's budget. */
let rulesText = ''
let contextText = ''

// The Gateway's rows carry both the new (slot / statement) and legacy (subject / text) names; the fake does too.
const item = (id: string, type: string, subject: string, text: string): MemoryItem =>
  ({ id, type, subject, text, slot: subject, statement: text })

/** A stand-in for the Gateway's `/v1/memory/*`, answering from `card` and `found`. */
async function gateway(): Promise<void> {
  calls.length = 0
  server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : undefined
      calls.push({ method: req.method || 'GET', path: url.pathname, ...(body ? { body } : {}) })
      const answer = url.pathname === '/v1/memory/card' ? { ok: true, items: card }
        : url.pathname === '/v1/memory/rules' ? { ok: true, text: rulesText, count: rulesText ? 1 : 0 }
          : url.pathname === '/v1/memory/context' ? { ok: true, text: contextText, tokens: 12, count: contextText ? 2 : 0 }
        : url.pathname === '/v1/memory/remember' ? { ok: true, created: true, item: item('m-new', String(body?.type), String(body?.subject), String(body?.text)) }
          : url.pathname === '/v1/memory/forget' ? { ok: true, marked: true }
            : { ok: true, items: found, mode: 'like' }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(answer))
    })
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  process.env.EVERROOM_MEMORY_URL = `http://127.0.0.1:${port}`
  process.env.EVERROOM_MEMORY_TOKEN = 'test-memory-token'
}

afterEach(async () => {
  await h?.stop(); h = undefined
  delete process.env.EVERROOM_MEMORY_URL
  delete process.env.EVERROOM_MEMORY_TOKEN
  if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
  server = undefined
  card = []; found = []; rulesText = ''; contextText = ''
})

it('puts the rules first and the budgeted memory after, and nothing at all without a store', async () => {
  rulesText = '## Rules from the user\n- 你叫「Baud」。'
  contextText = '## Project Memory (2 entries, 12 tokens)\n\n- **[preference] 笔记位置：笔记都写进 ~/notes**'
  await gateway()
  const memory = new AgentMemory()
  await memory.refresh()
  const text = memory.text()
  expect(text).toContain('## Rules from the user')
  expect(text).toContain('## Project Memory (2 entries, 12 tokens)')
  // 规则在这轮记忆的前面：它是这个人定下的，不跟记忆抢位置。
  expect(text.indexOf('## Rules from the user')).toBeLessThan(text.indexOf('## Project Memory'))
  expect(calls.some(call => call.path === '/v1/memory/rules')).toBe(true)
  expect(calls.some(call => call.path === '/v1/memory/context')).toBe(true)
  memory.dispose()

  delete process.env.EVERROOM_MEMORY_URL
  const off = new AgentMemory()
  expect(off.enabled).toBe(false)
  expect(off.text()).toBe('')
  expect(off.tools()).toEqual([])
  off.dispose()
})

it('gives the main Session search, remember and forget, and writes what it is told to remember', async () => {
  found = [item('m-1', 'preference', '笔记位置', '笔记都写进 ~/notes')]
  await gateway()
  const memory = new AgentMemory()
  expect(memory.tools().map(tool => tool.name)).toEqual([
    'memory_search', 'memory_timeline', 'memory_remember', 'memory_note', 'memory_forget', 'memory_confirm',
    'memory_lookup', 'memory_dormant', 'memory_promote',
  ])
  const signal = new AbortController().signal
  const search = memory.tools().find(tool => tool.name === 'memory_search')!
  expect(await search.execute({ query: '笔记' }, signal)).toMatchObject({ items: [{ id: 'm-1', type: 'preference', slot: '笔记位置', statement: '笔记都写进 ~/notes' }] })
  const remember = memory.tools().find(tool => tool.name === 'memory_remember')!
  expect(await remember.execute({ subject: '发布日', text: '每周四发版', type: 'fact' }, signal)).toMatchObject({ saved: true, id: 'm-new' })
  expect(calls.find(call => call.path === '/v1/memory/remember')?.body).toMatchObject({ subject: '发布日', text: '每周四发版', type: 'fact' })
  memory.dispose()
})

it('gives both Sessions the same memory tools, so a worker can write what it just verified', async () => {
  found = [item('m-1', 'task', 'task:t-1', '建 hi.txt｜completed')]
  await gateway()
  h = await startRuntime()
  expect(h.runtime.memory.enabled).toBe(true)
  expect(h.tools.get(h.runtime.masterId)?.has('memory_remember')).toBe(true)
  expect(await h.runTool(h.runtime.masterId, 'memory_search', { query: 'hi.txt' })).toMatchObject({ items: [expect.objectContaining({ id: 'm-1' })] })
  const { sessionId } = await h.acceptedTicket(feishu('1', '@bot 建一个 hi.txt'))
  expect(h.tools.get(sessionId)?.has('memory_search')).toBe(true)
  expect(h.tools.get(sessionId)?.has('memory_remember')).toBe(true)
  expect(h.tools.get(sessionId)?.has('memory_forget')).toBe(true)
})
