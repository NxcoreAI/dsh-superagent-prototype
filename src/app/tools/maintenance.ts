/** Worker-style mailbox tools between the main Session (orchestrator) and the background maintenance Session. */
import { z } from 'zod'
import { key } from '../../core/index.ts'
import type { MainToolsHost } from './main.ts'
import { tool, type Tool } from './tool.ts'

export interface MaintenanceChannel {
  /** Send orchestrator feedback or a user correction into the maintenance Session, waking it so the context enters its memory. */
  send(text: string): Promise<{ sent: true }>
  /** Report a background finding or proposed reminder from maintenance to the main Session (orchestrator). */
  report(text: string, triggerId?: string): Promise<{ sent: true }>
}

/** Prefix marking a message delivered from the main Session into the maintenance Session. */
export const fromMaster = (text: string): string =>
  `【来自总管（orchestrator）的反馈，这不是用户说的话】${text}`

/** Structured relay payload delivered from the maintenance worker into the main Session. */
export function maintenanceReportRelay(text: string, triggerId?: string): { id: string; text: string } {
  const id = `maintenance-report:${key(text, triggerId ?? '')}-${Date.now()}`
  const payload = {
    kind: 'maintenance_report',
    from: 'maintenance',
    ...(triggerId ? { trigger_id: triggerId } : {}),
    text,
    note: '这是后台维护（maintenance）Worker 给你的内部汇报，用户看不到。请结合你与用户最近的主对话上下文和记忆判断是否值得转告用户：值得说就用 orchestrator_reply（purpose=notice，带 trigger_id）转告用户；如果是误报或与用户之前说过的话冲突，不要打扰用户，直接用 maintenance_send 把原因和纠错反馈回给 maintenance（让它修正认知并关闭错建的事项）。',
  }
  return { id, text: JSON.stringify(payload) }
}

/** The main Session's tool: push feedback, corrections, or user decisions to the maintenance worker. */
export function maintenanceSendTool(channel: MaintenanceChannel): Tool {
  return tool({
    name: 'maintenance_send',
    description: 'Send feedback, a user correction, or a dismissal to the background maintenance worker; it wakes the maintenance Session so this context enters its memory. '
      + 'Use this whenever the user corrects a fact/boundary in main chat (e.g. "do not remind me about X") or when you reject a false report from maintenance and want it to fix/close mistaken matters. '
      + 'The user does not see this message.',
    schema: z.object({
      text: z.string().min(1).max(20000).describe('Concrete feedback, user decision, or correction for the maintenance worker.'),
    }).strict(),
    execute: async args => channel.send(args.text),
  })
}

/**
 * Tools for the background maintenance Session: it is a worker, not a second user-facing master.
 * It keeps `orchestrator_route` (to close heartbeat candidates with ignore) and `orchestrator_read`,
 * has NO `orchestrator_reply`, and reports upward to the main Session via `master_send`.
 */
const MAINTENANCE_KEEPS = new Set(['orchestrator_route', 'orchestrator_read'])

export function maintenanceTools(host: MainToolsHost, base: Tool[]): Tool[] {
  const channel = host.maintenance
  if (!channel) throw new Error('Maintenance channel is not configured')
  return [
    ...base.filter(item => MAINTENANCE_KEEPS.has(item.name)),
    tool({
      name: 'master_send',
      description: 'Report a background finding or proposed reminder to the main Session (the orchestrator). '
        + 'You cannot speak directly to the user; only the orchestrator speaks in the main chat. '
        + 'Call this ONLY when something is genuinely worth telling the user or needs the orchestrator\'s judgment. '
        + 'Include: concrete facts with source/time, what you already updated (Today/events/people), your recommendation, and the heartbeat trigger_id. '
        + 'Keep routine maintenance quiet (do not call master_send).',
      schema: z.object({
        text: z.string().min(1).max(20000).describe('Concise report for the orchestrator: facts, sources, changes made, and recommendation.'),
        trigger_id: z.string().min(1).optional().describe('The heartbeat candidate trigger_id this report came from, so the orchestrator can send a notice if appropriate.'),
      }).strict(),
      execute: async args => channel.report(args.text, args.trigger_id),
    }),
  ]
}
