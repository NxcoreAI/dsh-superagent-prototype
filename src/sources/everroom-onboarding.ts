/**
 * Isolated DSH Onboarding Session (`POST /everroom/onboarding`):
 * Creates a brand-new, zero-history DSH Agent session (`onboarding-<id>`) separate from the main Orchestrator,
 * attaches Baud's read-only runtime skills + two native onboarding UI tools (`onboarding_emit_thread`,
 * `onboarding_finish`), and streams real tool calls, discovered bubbles, thread cards, and final synthesis
 * as NDJSON directly to Baud Gateway.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { Sessions } from '../app/sessions.ts'
import { SKILL_PREFIX, type Prompts } from '../app/prompts.ts'

const DEVICE_HOSTNAME = /^(DESKTOP|LAPTOP|WIN|MACBOOK|IPHONE|IPAD|ANDROID)-[A-Z0-9_-]{4,}$/i
const READ_SKILLS = new Set(['chat', 'context', 'events', 'day', 'profile', 'lark'])
/** 只防真正卡死（连续 2 分钟没有任何事件/输出），不写死总时长：只要 Agent 在持续干活就一直让它跑完。 */
const IDLE_TIMEOUT_MS = 120_000

const clean = (value: unknown): string => String(value ?? '').replace(/\uFFFD+/g, '').replace(/\s+/g, ' ').trim()
const clip = (value: unknown, max: number): string => {
  const text = clean(value)
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}
const isDeviceName = (name: string): boolean => DEVICE_HOSTNAME.test(clean(name))
const isEn = (lang: string): boolean => lang.toLowerCase().startsWith('en')

const ThreadSchema = z.object({
  title: z.string().min(1),
  tag: z.string().optional().default(''),
  desc: z.string().min(1),
  sources: z.array(z.string()).optional().default([]),
  people: z.array(z.object({
    name: z.string().min(1),
    role: z.string().optional().default(''),
  })).optional().default([]),
})

const FinishSchema = z.object({
  portrait: z.object({
    lead: z.string().min(1),
    highlight: z.string().optional().default(''),
    sub: z.string().optional().default(''),
  }),
  brief: z.object({
    timing: z.string().optional().default(''),
    headline: z.string().min(1),
    cols: z.array(z.object({
      label: z.string(),
      text: z.string(),
    })).optional().default([]),
  }),
  provenance: z.object({
    claim: z.string().min(1),
    sources: z.array(z.object({
      platform: z.string(),
      label: z.string().optional().default(''),
      summary: z.string(),
    })).default([]),
  }),
  agent_demo: z.object({
    question: z.string().min(1),
    before: z.string().optional().default(''),
    answers: z.array(z.string()).min(1),
  }),
  first_task: z.object({
    timing: z.string().optional().default(''),
    title: z.string().min(1),
    detail: z.string().optional().default(''),
  }).optional(),
  observations: z.array(z.object({
    text: z.string(),
    source: z.string().optional().default(''),
    offer: z.string().optional().default(''),
  })).optional().default([]),
  relations: z.array(z.object({
    name: z.string(),
    kind: z.string().optional().default(''),
    note: z.string().optional().default(''),
  })).optional().default([]),
  network_note: z.string().optional().default(''),
})

type ThreadCard = {
  title: string
  tag: string
  desc: string
  sources: string[]
  people: Array<{ name: string; role: string }>
}

function normalizeThread(input: z.infer<typeof ThreadSchema>): ThreadCard | null {
  const title = clip(input.title, 60)
  if (!title || title.length < 2) return null
  return {
    title,
    tag: clip(input.tag, 20),
    desc: clip(input.desc, 400),
    sources: [...new Set(input.sources.map(s => clip(s, 20).toLowerCase()).filter(Boolean))].slice(0, 3),
    people: input.people
      .map(p => ({ name: clip(p.name, 28), role: clip(p.role, 64) }))
      .filter(p => p.name && !isDeviceName(p.name))
      .slice(0, 2),
  }
}

function normalizeFinish(input: z.infer<typeof FinishSchema>, threads: ThreadCard[]) {
  const lead = clip(input.portrait.lead, 180)
  const highlight = clip(input.portrait.highlight, 48)
  const sub = clip(input.portrait.sub, 260)
  const portrait = { lead, highlight: highlight && lead.includes(highlight) ? highlight : '', sub }

  const brief = {
    timing: clip(input.brief.timing, 32),
    headline: clip(input.brief.headline, 180),
    cols: input.brief.cols
      .map(c => ({ label: clip(c.label, 24), text: clip(c.text, 400) }))
      .filter(c => c.text)
      .slice(0, 3),
  }

  const provenance = {
    claim: clip(input.provenance.claim, 120),
    sources: input.provenance.sources
      .map(s => ({ platform: clip(s.platform, 20).toLowerCase(), label: clip(s.label, 24), summary: clip(s.summary, 90) }))
      .filter(s => s.summary)
      .slice(0, 3),
  }

  const agentDemo = {
    question: clip(input.agent_demo.question, 90),
    before: clip(input.agent_demo.before, 90),
    answers: input.agent_demo.answers.map(a => clip(a, 90)).filter(Boolean).slice(0, 3),
  }

  const firstTask = input.first_task?.title
    ? {
        timing: clip(input.first_task.timing, 32),
        title: clip(input.first_task.title, 140),
        detail: clip(input.first_task.detail, 140),
      }
    : null

  const observations = input.observations
    .map(o => ({ text: clip(o.text, 150), source: clip(o.source, 80), offer: o.offer === 'watch' ? 'watch' : '' }))
    .filter(o => o.text.length >= 6)
    .slice(0, 5)

  const relations = input.relations
    .map(r => ({ name: clip(r.name, 36), kind: clip(r.kind, 20), note: clip(r.note, 90) }))
    .filter(r => r.name && !isDeviceName(r.name))
    .slice(0, 6)

  return {
    intro: clip(portrait.lead, 60),
    observations,
    relations,
    network_note: clip(input.network_note, 420) || `${portrait.lead}${portrait.sub ? ` ${portrait.sub}` : ''}`,
    portrait,
    threads,
    brief,
    provenance,
    agent_demo: agentDemo,
    ...(firstTask ? { first_task: firstTask } : {}),
    source: 'agent',
    v: 3,
    generated_at: new Date().toISOString(),
  }
}

function outputLanguageRule(language: string): string {
  return isEn(language)
    ? 'Output language: write every user-facing field (title, tag, desc, role, lead, highlight, sub, timing, headline, cols, provenance, agent_demo, observations, relations) in concise, natural English.'
    : 'Output language: write every user-facing field (title, tag, desc, role, lead, highlight, sub, timing, headline, cols, provenance, agent_demo, observations, relations) in concise, natural Simplified Chinese (zh-CN).'
}

function buildOnboardingSystemPrompt(opts: {
  language: string
  today: string
  platforms: string[]
  useLocalAi: boolean
  name: string
  agentName: string
}): string {
  const { language, today, platforms, useLocalAi, name, agentName } = opts
  const sources = [
    ...(useLocalAi ? ['local AI sessions (Claude Code / Codex)'] : []),
    ...(platforms.length ? [`chats (${platforms.join(', ')})`] : []),
  ].join(' + ')
  const identity = [
    name ? `The user likes to be called "${name}".` : '',
    `Your name is "${agentName || 'Baud'}".`,
  ].filter(Boolean).join(' ')

  return `${outputLanguageRule(language)}

You are a sharp, warm, restrained personal intelligence meeting this user for the first time on ${today}. ${identity}
Available local data sources: ${sources || 'none'}.

Your goal is to make the user feel genuinely understood — not just as a worker with tasks, but as a whole person whose work, relationships, and habits span the past 30 days.

### Phase 1 · Paced, wide-angle 30-day investigation (interleave reading & emitting!)
The user is watching live on screen. Balance genuine depth with steady visible progress — surface **Card 1 early** (well within the first minute, right after your initial overview) so the user immediately feels understood, then deepen Card 2 and Card 3 one by one:
1. **Initial 30-day map**: Run a quick combined overview (\`baud context sessions --days 30 --limit 15\` and \`baud chat recent --days 30 --limit 40\`). From this map, identify three complementary lenses (ignoring service accounts, broadcasts, and DESKTOP-* hostnames):
   - Lens 1: Their #1 active work/creative focus right now;
   - Lens 2: A distinct external collaboration, partner, or secondary track;
   - Lens 3: Personal life beyond work — family, close friends, classmates, or an important person who has quietly gone silent over the past month.
   - As soon as Lens 1 is verified (optionally 1 quick excerpt read if needed), **immediately call \`onboarding_emit_thread\` for Card 1**.
2. **Deepen Lens 2**: Read 1-3 targeted excerpts for their second distinct orbit → **immediately call \`onboarding_emit_thread\` for Card 2**.
3. **Deepen Lens 3 (life & quiet relationships)**: Read 1-3 targeted excerpts from family, close friends, classmates, or quiet-recently contacts → **immediately call \`onboarding_emit_thread\` for Card 3**, then call \`onboarding_finish\`.
Keep your investigation focused and moderate: dig deep enough that every card carries real, surprising human texture, while emitting each card as soon as it is ready rather than holding everything until the end.

### Phase 2 · Emit 3 complementary cards one by one (\`onboarding_emit_thread\`)
Emit each card as soon as that lens is clear — give each card its own distinct people and domain:
- **Card 1 (Lead Focus)**: Their #1 active creative or work push right now, with the 1-2 collaborators or AI tools driving it.
- **Card 2 (Second Orbit)**: A separate external collaboration, advisor/partner thread, or secondary venture with its own distinct people.
- **Card 3 (Life & People Beyond Work)**: Step outside pure work — surface their family, close friends, classmates, personal life, or a meaningful relationship quietly squeezed by busyness. (If the 30-day data truly has no 3rd distinct thread, emit 1-2 cards instead.)

### Phase 3 · Synthesize unseen insights (\`onboarding_finish\`)
Bring everything together into cohesive companion views:
- **\`portrait\`**: A magazine-opener portrait:
  - \`lead\`: One vivid sentence capturing the phase they are in right now.
  - \`highlight\`: An exact 6-14 char phrase from \`lead\` to highlight.
  - \`sub\`: 1-2 calm sentences on their personal rhythm and what quietly matters next.
- **\`brief\` ("What you might not have noticed")**: Focus on **discoveries the user hasn't noticed yet**, structured into 3 clear columns:
  1. **A quiet or waiting relationship**: Someone who matters and has gone silent or been waiting on a reply.
  2. **A behavioral or energy pattern**: A recurring rhythm or trade-off across their 30 days (e.g., being pulled into team minutiae, intense sprint cycles, or an important personal thing repeatedly pushed aside).
  3. **A hidden cross-thread link**: A concrete connection or upcoming inflection point linking two separate threads.
  (Leave \`timing\` empty unless tied to a real date/time in the evidence.)
- **\`provenance\`**: 2-3 crisp source tiles (distinct platforms) showing the factual basis of your core understanding.
- **\`first_task\`**: One concrete, warm, genuinely actionable first task Baud can take over right away (used on the "Hand me your first task" screen — write a clear promise of what Baud will actually do and when, e.g. preparing a 1-minute brief before an upcoming meeting with a named person, or gently reminding them to check in with someone they haven't called lately; include \`timing\`, \`title\`, and a short \`detail\`).
- **\`agent_demo\`**: One realistic question this user would ask Claude Code or Codex about Card 1 or Card 2, plus a short "without Baud" reply and 2-3 concrete "with Baud" bullets.
- **\`observations\` & \`relations\`**: 3-4 grounded observations (mark the most actionable one \`offer: "watch"\`) and up to 6 key people with their clearest single real name and relationship role.

### Voice & craft
- Write like an observant friend who was there: qualitative and human ("几乎秒回", "这周淡了下来", "一直没断"), grounded in real facts rather than raw counts.
- Keep every card \`desc\` and \`brief\` column to 1-2 complete, self-contained sentences (concise, never a wall of text).
- Refer to each person by their single clearest real name and actual role, using each platform icon at most once per card.`
}

/** 命令参数里是 shell 变量（$c/$p）还不是真名字：只在拼进度文案时挡一下；人名气泡的清洗统一在 Baud 前端做。 */
function isReadableEntity(raw: unknown): boolean {
  const s = clean(raw)
  return Boolean(s) && !/[$`{}|;<>\\]/.test(s)
}

function extractBashTarget(cmd: string): { source: string; target: string; action: 'chat_person' | 'chat_search' | 'chat_list' | 'local_read' | 'local_list' | 'events' | 'other' } {
  const s = clean(cmd)
  const personMatch = s.match(/--person\s+(?:"([^"]+)"|'([^']+)'|(\S+))/)
  const rawPerson = clean(personMatch?.[1] || personMatch?.[2] || personMatch?.[3] || '')
  const person = isReadableEntity(rawPerson) ? rawPerson : ''
  const searchMatch = s.match(/baud\s+chat\s+search\s+(?:"([^"]+)"|'([^']+)'|([^\s-]\S*))/)
  const rawSearch = clean(searchMatch?.[1] || searchMatch?.[2] || searchMatch?.[3] || '')
  const searchQ = isReadableEntity(rawSearch) ? rawSearch : ''
  const readMatch = s.match(/baud\s+chat\s+(?:read|messages|history)\s+(?:"([^"]+)"|'([^']+)'|([^\s-]\S*))/)
  const rawRead = clean(readMatch?.[1] || readMatch?.[2] || readMatch?.[3] || '')
  const readTarget = isReadableEntity(rawRead) ? rawRead : ''
  const projMatch = s.match(/--project\s+(?:"([^"]+)"|'([^']+)'|(\S+))/)
  const rawProj = clean(projMatch?.[1] || projMatch?.[2] || projMatch?.[3] || '')
  const project = isReadableEntity(rawProj) ? rawProj : ''

  if (/feishu|lark/i.test(s) && /chat|msg|im/i.test(s)) {
    const who = person || readTarget || searchQ
    return { source: 'feishu', target: who, action: who ? 'chat_person' : 'chat_list' }
  }
  if (/baud\s+chat/i.test(s) || /wechat|chat/i.test(s)) {
    if (searchQ) return { source: 'wechat', target: person ? `${person} · ${searchQ}` : searchQ, action: 'chat_search' }
    if (person || readTarget) return { source: 'wechat', target: person || readTarget, action: 'chat_person' }
    return { source: 'wechat', target: '', action: 'chat_list' }
  }
  if (/baud\s+context|history|session|claude|codex/i.test(s)) {
    if (project) return { source: 'claude', target: project, action: 'local_read' }
    return { source: 'claude', target: '', action: 'local_list' }
  }
  if (/baud\s+(?:event|day|timeline|people)/i.test(s)) {
    return { source: 'baud', target: person, action: person ? 'chat_person' : 'events' }
  }
  return { source: 'baud', target: '', action: 'other' }
}

function describeTool(name: string, args: Record<string, unknown>, language: string): { source: string; text: string; target?: string } {
  const en = isEn(language)
  if (name === 'skill') {
    const s = clip(args.name ?? args.skill, 24)
    return { source: s.includes('chat') ? 'wechat' : 'claude', text: en ? `Opening ${s || 'Baud'} memory lens…` : `正在开启 ${s || 'Baud'} 视角…` }
  }
  if (name === 'bash') {
    const cmd = String(args.command ?? '')
    const { source, target, action } = extractBashTarget(cmd)
    if (action === 'chat_person' && target && !isDeviceName(target)) {
      return {
        source,
        target,
        text: en ? `Reading conversation with ${target}…` : `正在翻看和「${target}」的对话…`,
      }
    }
    if (action === 'chat_search' && target) {
      return {
        source,
        target,
        text: en ? `Tracing "${target}" across chats…` : `正在聊天里追踪「${target}」…`,
      }
    }
    if (action === 'local_read' && target) {
      return {
        source,
        target,
        text: en ? `Checking local sessions on "${target}"…` : `正在翻看「${target}」的近期工作…`,
      }
    }
    if (action === 'chat_list') {
      return { source, text: en ? 'Scanning recent conversations…' : '正在翻看近期有来有往的对话…' }
    }
    if (action === 'local_list') {
      return { source, text: en ? 'Checking recent local AI projects…' : '正在翻看本机最近推进的项目…' }
    }
    if (action === 'events') {
      return { source, text: en ? 'Checking recent milestones & people…' : '正在核对近期重要节点与联系人…' }
    }
    const desc = clip(args.description, 44)
    return { source, text: desc || (en ? 'Connecting clues locally…' : '正在本机串联线索…') }
  }
  if (name === 'onboarding_emit_thread') {
    const title = clip(args.title, 24)
    const src = Array.isArray(args.sources) && typeof args.sources[0] === 'string' ? args.sources[0] : 'baud'
    return { source: src, target: title, text: en ? `Surfaced thread "${title}"` : `浮现主线：「${title}」` }
  }
  if (name === 'onboarding_finish') {
    return { source: 'baud', text: en ? 'Weaving your portrait and insights…' : '正在把这些线索织成「我眼里的你」…' }
  }
  return { source: 'baud', text: en ? `Running ${name}…` : `正在调用 ${name}…` }
}

/** 从 bash / baud CLI 返回的 JSON 文本里抽取真实人名、群名、项目名作为思绪气泡（过滤乱码、wxid 与设备名）。 */
function extractThoughtBubblesFromText(rawText: string, seen: Set<string>): string[] {
  const out: string[] = []
  const push = (val: unknown) => {
    const s = clip(val, 40)
    if (!s || isDeviceName(s) || seen.has(s)) return
    seen.add(s)
    out.push(s)
  }
  const scanObj = (obj: unknown, depth = 0) => {
    if (!obj || typeof obj !== 'object' || depth > 3 || out.length >= 6) return
    if (Array.isArray(obj)) {
      for (const item of obj.slice(0, 12)) scanObj(item, depth + 1)
      return
    }
    const rec = obj as Record<string, unknown>
    for (const k of ['name', 'sender_name', 'senderName', 'display_name', 'title', 'projectName', 'project', 'conversation_title', 'peer']) {
      if (typeof rec[k] === 'string') push(rec[k])
    }
    for (const k of ['items', 'people', 'top_people', 'conversations', 'sessions', 'groups', 'recent', 'threads']) {
      if (Array.isArray(rec[k])) scanObj(rec[k], depth + 1)
    }
  }
  const trimmed = String(rawText || '').trim()
  if (!trimmed) return out
  try {
    scanObj(JSON.parse(trimmed))
  } catch {
    for (const line of trimmed.split('\n').slice(0, 24)) {
      const t = line.trim()
      if (!t.startsWith('{') && !t.startsWith('[')) continue
      try { scanObj(JSON.parse(t)) } catch { /* ignore non-json line */ }
    }
  }
  return out.slice(0, 5)
}

interface OrchestratorLike {
  sessions?: Sessions
  prompts?: Pick<Prompts, 'current' | 'skills'>
  machine?: { stateDir: string }
}

export async function handleOnboarding(
  ctx: Context,
  token: string,
  req: IncomingMessage,
  res: ServerResponse,
  input: Record<string, unknown>,
): Promise<void> {
  if (!token || req.headers['x-everroom-bridge'] !== token) {
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'unauthorized' }))
    return
  }

  const orch = ctx.orchestrator as unknown as OrchestratorLike
  if (!orch?.sessions || !orch?.machine?.stateDir) {
    res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ error: 'orchestrator_unavailable' }))
    return
  }

  const language = String(input.language ?? 'zh-CN')
  const platforms = Array.isArray(input.platforms) ? input.platforms.map(String).filter(Boolean).slice(0, 4) : []
  const useLocalAi = input.useLocalAi !== false
  const name = clip(input.name, 40)
  const agentName = clip(input.agentName, 40) || 'Baud'
  const today = new Date().toISOString().slice(0, 10)

  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'keep-alive',
  })

  let closed = false
  const emit = (event: Record<string, unknown>) => {
    if (closed || res.destroyed || res.writableEnded) return
    try { res.write(`${JSON.stringify(event)}\n`) } catch { /* stream closed */ }
  }

  const sessionId = `onboarding-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
  const disposers: Array<() => void> = []
  const cleanup = () => {
    closed = true
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose() } catch { /* ignore */ }
    }
  }
  res.once('close', () => { if (!res.writableEnded) cleanup() })

  const threads: ThreadCard[] = []
  let finished: ReturnType<typeof normalizeFinish> | null = null
  let timedOut = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let resolveDone: (() => void) | undefined
  const donePromise = new Promise<void>(resolve => { resolveDone = resolve })
  const touchActivity = () => {
    if (closed) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => { timedOut = true; resolveDone?.() }, IDLE_TIMEOUT_MS)
  }
  disposers.push(() => { if (idleTimer) clearTimeout(idleTimer) })

  try {
    emit({
      type: 'progress',
      step: 'session-init',
      source: 'baud',
      text: isEn(language) ? 'Starting an isolated Baud session…' : '正在开启独立引导会话…',
    })

    const agent: Agent = await orch.sessions.ensure(sessionId, orch.machine.stateDir, 'Baud Onboarding', 'orchestrator')

    // 1. 挂载独立引导的系统提示词（complete: true，不受总管路由提示词干扰）
    const sysPrompt = buildOnboardingSystemPrompt({ language, today, platforms, useLocalAi, name, agentName })
    disposers.push(agent.ctx.systemPrompt.section({
      name: 'everroom-onboarding',
      order: 9999,
      complete: true,
      interpolate: false,
      text: () => sysPrompt,
    }))

    // 2. 复用宿主已有的只读 Baud 技能（chat / context / events / day / profile / lark）
    if (orch.prompts) {
      const skillScope = agent.ctx.inject(['skills'], scope => {
        const version = orch.prompts!.current()
        for (const [skillName, content] of orch.prompts!.skills(version.config)) {
          if (!READ_SKILLS.has(skillName)) continue
          const description = content.replace(/\s+/g, ' ').slice(0, 120) || 'Baud read-only skill.'
          disposers.push(scope.skills.register({
            name: `${SKILL_PREFIX}${skillName}`,
            description,
            content,
            source: 'runtime',
          }))
        }
      })
      disposers.push(() => { void skillScope.dispose().catch(() => {}) })
      await skillScope
    }

    // 3. 挂载 2 个引导专用原生 DSH 工具：onboarding_emit_thread + onboarding_finish
    disposers.push(agent.ctx.tools.register({
      name: 'onboarding_emit_thread',
      description: 'Emit ONE real active thread card to the onboarding UI immediately as soon as you finish investigating it (max 3 cards, one by one).',
      parameters: z.toJSONSchema(ThreadSchema),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text' as const, text: JSON.stringify(value) }],
      },
      execute: async (rawArgs) => {
        if (threads.length >= 3) {
          return { ok: false, error: 'max_3_threads_reached', hint: 'Call onboarding_finish now.' }
        }
        const parsed = ThreadSchema.parse(rawArgs)
        const card = normalizeThread(parsed)
        if (!card) return { ok: false, error: 'invalid_thread_card' }
        threads.push(card)
        touchActivity()
        emit({ type: 'thread', index: threads.length - 1, thread: card })
        emit({ type: 'progress', step: `thread-${threads.length - 1}`, ...describeTool('onboarding_emit_thread', parsed as unknown as Record<string, unknown>, language) })
        return { ok: true, emitted_count: threads.length, remaining: Math.max(0, 3 - threads.length) }
      },
    }))

    disposers.push(agent.ctx.tools.register({
      name: 'onboarding_finish',
      description: 'Finish onboarding investigation and deliver the final portrait, prep brief, provenance, and agent demo strictly grounded in the emitted threads.',
      parameters: z.toJSONSchema(FinishSchema),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text' as const, text: JSON.stringify(value) }],
      },
      execute: async (rawArgs) => {
        touchActivity()
        const parsed = FinishSchema.parse(rawArgs)
        finished = normalizeFinish(parsed, threads)
        emit({ type: 'progress', step: 'finish', ...describeTool('onboarding_finish', {}, language) })
        emit({ type: 'complete', impression: finished })
        resolveDone?.()
        return { ok: true }
      },
    }))

    // 4. 监听该独立会话的真实 tool/call、tool/result 与 turn/end，实时提取真实人名/项目/对话气泡推给前端
    let turnCount = 0
    const callSources = new Map<string, string>()
    const seenBubbles = new Set<string>()
    disposers.push(ctx.on('session/event', (session, event) => {
      if (session.id !== sessionId) return
      // 只要该独立会话持续有任意活动（思考、调工具、返回结果、步进），就重置空闲看门狗，绝不写死总超时
      touchActivity()
      if (event.type === 'tool/call') {
        const callName = String(event.data.name || '')
        if (callName === 'onboarding_emit_thread' || callName === 'onboarding_finish') return
        let args: Record<string, unknown> = {}
        const rawArgs = event.data.arguments
        if (rawArgs && typeof rawArgs === 'object') {
          args = rawArgs as Record<string, unknown>
        } else if (typeof rawArgs === 'string') {
          try {
            const parsed = JSON.parse(rawArgs)
            if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>
          } catch { /* partial/non-json args */ }
        }
        const desc = describeTool(callName, args, language)
        if (event.data.callId) callSources.set(String(event.data.callId), desc.source)
        const targetItems = desc.target && !seenBubbles.has(desc.target)
          ? (seenBubbles.add(desc.target), [desc.target])
          : undefined
        emit({
          type: 'progress',
          step: `${callName}-${Date.now()}`,
          source: desc.source,
          text: desc.text,
          ...(targetItems ? { items: targetItems } : {}),
        })
      } else if (event.type === 'tool/result') {
        const message = event.data.message as { toolCallId?: string; isError?: boolean; content?: unknown } | undefined
        if (!message || message.isError) return
        const callId = String(message.toolCallId ?? '')
        const source = callSources.get(callId) || 'baud'
        callSources.delete(callId)
        const content = Array.isArray(message.content) ? message.content : []
        const bodyText = content
          .map(block => (block && typeof block === 'object' && (block as { type?: string }).type === 'text'
            ? String((block as { text?: unknown }).text ?? '') : ''))
          .join('\n')
        const bubbles = extractThoughtBubblesFromText(bodyText, seenBubbles)
        if (bubbles.length) {
          const text = isEn(language)
            ? `Looking at ${bubbles.slice(0, 3).join(', ')}…`
            : `正在翻看 ${bubbles.slice(0, 3).join('、')} 的脉络…`
          emit({
            type: 'progress',
            step: `discover-${Date.now()}`,
            source,
            text,
            items: bubbles,
          })
        }
      } else if (event.type === 'turn/end') {
        turnCount += 1
        if (finished) {
          resolveDone?.()
          return
        }
        // 如果第一轮没有调 onboarding_finish，只催一次；第二次仍未完成则报错退出
        if (turnCount === 1 && !closed) {
          void orch.sessions!.prompt(
            sessionId,
            `nudge-${Date.now()}`,
            'Wrap up now: emit any remaining thread cards via onboarding_emit_thread, then call onboarding_finish.',
            'queue',
          ).catch(() => { resolveDone?.() })
          return
        }
        resolveDone?.()
      }
    }))

    // 5. 唤醒独立 DSH 会话并启动空闲看门狗
    touchActivity()
    await orch.sessions.prompt(
      sessionId,
      `start-${Date.now()}`,
      'The user just connected their sources and is waiting right in front of you. Follow Phases 1 to 3: investigate their 30-day data, emit each distinct thread card via onboarding_emit_thread as you discover it, and conclude with onboarding_finish.',
      'queue',
    )

    await donePromise

    if (!finished && !closed) {
      const code = timedOut ? 'agent_timeout' : 'agent_empty'
      emit({ type: 'error', error: code, detail: code })
    }
  } catch (error) {
    const detail = String(error instanceof Error ? error.message : error)
    emit({ type: 'error', error: 'agent_unavailable', detail })
  } finally {
    cleanup()
    if (!res.writableEnded) res.end()
  }
}
