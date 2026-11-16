/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model,
    ...(model.reasoningEffort ? { reasoningEffort: ReasoningEffortId(model.reasoningEffort) } : {}) })
  return { provider: value.provider, model: value.model, ...(value.reasoningEffort ? { reasoningEffort: value.reasoningEffort } : {}) }
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<void> {
  if (!model) return
  if (agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection')) return
  const selected = await resolveRoleModel(ctx, model)
  // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
  agent.session.append('model/selection', selected)
  let initial = true
  let assembled: ModelSelection | undefined
  agent.ctx.effect(() => {
    const disposers = [
      agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
        const selection = initial ? selected : undefined
        const result = await next()
        assembled = selection
        return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
      }, { prepend: true }),
      agent.ctx.on('agent/request', async (_payload, next) => {
        const result = await next()
        if (!assembled) return result
        const { reasoningEffort: _inherited, ...rest } = result
        return { ...rest, ...assembled }
      }, { prepend: true }),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  await ctx.sessionPersistence.flush()
}

/** The deployment's default route, read through the optional service so a bundle without it still loads. */
function defaultModel(ctx: Context): RoleModel | null {
  const service = ctx.get('agentDefaultModel') as { currentSelection(): ModelSelection } | undefined
  if (!service) return null
  const selected = service.currentSelection()
  return { provider: selected.provider, model: selected.model,
    ...(selected.reasoningEffort ? { reasoningEffort: String(selected.reasoningEffort) } : {}) }
}

/** Whether the live provider registry still offers a Session's pinned route. */
async function offered(ctx: Context, route: { provider: string; model: string }): Promise<boolean> {
  if (!ctx.llm.listProviders().some(provider => provider.id === route.provider)) return false
  try {
    return (await ctx.llm.listModels(route.provider)).some(model => model.id === route.model)
  } catch { return false }
}

/** The last selection this Session recorded, if any, so a repeated reconcile appends nothing. */
function lastSelection(agent: Agent): ModelSelection | undefined {
  const events = agent.session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.type === 'model/selection') return event.data as ModelSelection
  }
  return undefined
}

/**
 * Move a resumed Session off a route the host no longer offers. A deployment can replace its model under a Session
 * that already ran: a relay renaming its slots, an account switching plans, an operator editing the profile. The
 * Session's pin then outlives the model, every turn fails with `UNKNOWN_MODEL`, and because the failure arrives
 * before any answer it reads to the person as an assistant that stopped replying. The configured role model wins;
 * without one, the deployment default does. A pin the host still offers is a deliberate choice and stays.
 */
export async function reconcileRoleModel(ctx: Context, agent: Agent, model: RoleModel | null): Promise<boolean> {
  const pinned = agent.session.requestHeader()?.config
  if (!pinned) return false
  if (await offered(ctx, pinned)) return false
  const next = model ?? defaultModel(ctx)
  if (!next || (next.provider === pinned.provider && next.model === pinned.model)) return false
  const recorded = lastSelection(agent)
  if (recorded && recorded.provider === next.provider && recorded.model === next.model) return false
  let selected: ModelSelection
  try {
    selected = await resolveRoleModel(ctx, next)
  } catch (error) {
    ctx.logger?.warn('dsh-superagent: Session %s is pinned to %s/%s, which the host no longer offers, and %s/%s did not resolve: %s',
      agent.id, pinned.provider, pinned.model, next.provider, next.model, String(error))
    return false
  }
  agent.session.append('model/selection', selected)
  await ctx.sessionPersistence.flush()
  ctx.logger?.info('dsh-superagent: Session %s moves from %s/%s to %s/%s', agent.id, pinned.provider, pinned.model, selected.provider, selected.model)
  return true
}
