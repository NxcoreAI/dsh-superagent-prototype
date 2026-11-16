import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { agentEvents, installModelSelection, type Agent, type ModelSelection, type ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel, reconcileRoleModel } from '../src/app/role-models.ts'
const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
/** `offered` is the provider catalog the host advertises: providers mapped to the models each one still lists. */
async function fixture(offered: Record<string, string[]> = {}) {
  const ctx = new Context(); contexts.push(ctx); await ctx.plugin(SystemPrompt)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  const listProviders = vi.fn(() => Object.keys(offered).map(id => ({ id, name: id })))
  const listModels = vi.fn(async (provider: string) => (offered[provider] ?? []).map(id => ({ id, name: id })))
  ctx.reflect.provide('llm', { resolveCallConfig: resolve, listProviders, listModels })
  ctx.reflect.provide('sessionPersistence', { flush })
  const session = Session.create(SessionId('role-model'))
  const agent = { ctx, session } as Agent
  // The controller records the selection and installs it for the next request; a Session keeps it in its log.
  const selectModel = vi.fn(async (request: { sessionId: string; provider: string; model: string; reasoningEffort?: string }) => {
    const selected = { provider: request.provider, model: request.model,
      ...(request.reasoningEffort ? { reasoningEffort: ReasoningEffortId(request.reasoningEffort) } : {}) }
    session.append('model/selection', selected)
    return { selected }
  })
  ctx.reflect.provide('sessionController', { selectModel })
  // The real projection: a recorded selection is the next route until a request header settles it.
  const stateOf = () => {
    let pending: ModelSelection | null = null
    for (const event of session.snapshotEvents()) {
      if (event.type === 'model/selection') pending = event.data as ModelSelection
      else if (event.type === 'request/header') pending = null
    }
    return { lastUsed: session.requestHeader()?.config ?? null, pending }
  }
  ctx.reflect.provide('sessionProjections', { stateOf })
  const host: ModelSelectionRef = { get current() { return session.requestHeader()?.config ?? { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') } }, assembled: undefined }
  installModelSelection(ctx, host)
  const request = () => agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ provider: 'seed', model: 'seed' }))
  const record = (selection: ModelSelection) => { const event = session.append('request/header', { header: { config: selection }, reason: 'initial' }); ctx.emit('session/event', session, event) }
  return { ctx, agent, host, resolve, flush, request, record, selectModel }
}
it('keeps prompt variables and initial routing on the role model without saving the host default', async () => {
  const { ctx, agent, request, record, flush } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect((await ctx.systemPrompt.assemble()).variables).toMatchObject({ provider: 'worker-provider', model: 'worker-model' })
  const selected = await request()
  expect(selected).toEqual({ provider: 'worker-provider', model: 'worker-model' })
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  expect(flush).toHaveBeenCalledOnce()
  record(selected)
  // A retry of the same assembled step keeps the same model even after the header is persisted.
  expect(await request()).toEqual(selected)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(selected)
})
it('lets a later explicit selection win without changing the in-flight assembled step', async () => {
  const { ctx, agent, host, request } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  Object.defineProperty(host, 'current', { value: manual, configurable: true })
  const event = agent.session.append('model/selection', manual); ctx.emit('session/event', agent.session, event)
  expect(await request()).toEqual({ provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(manual)
})
it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, request } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  await ctx.systemPrompt.assemble()
  expect(await request()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})
it('moves a resumed Session onto the role model when the host no longer offers the pinned one', async () => {
  const { ctx, agent, selectModel } = await fixture({ everroom: ['deepseek-v4.1-flash'] })
  agent.session.append('request/header', { header: { config: { provider: 'everroom', model: 'zai/glm-5.3' } }, reason: 'initial' })
  expect(await reconcileRoleModel(ctx, agent, { provider: 'everroom', model: 'deepseek-v4.1-flash' })).toBe(true)
  expect(selectModel).toHaveBeenCalledWith({ sessionId: 'role-model', provider: 'everroom', model: 'deepseek-v4.1-flash' })
  expect(agent.session.snapshotEvents().filter(event => event.type === 'model/selection')).toMatchObject([
    { data: { provider: 'everroom', model: 'deepseek-v4.1-flash' } },
  ])
})
it('moves a Session whose recorded next route the host no longer offers', async () => {
  const { ctx, agent, selectModel } = await fixture({ everroom: ['a'] })
  agent.session.append('request/header', { header: { config: { provider: 'everroom', model: 'a' } }, reason: 'initial' })
  // A deployment that changed its model twice leaves that earlier move recorded for the next request.
  agent.session.append('model/selection', { provider: 'everroom', model: 'gone' })
  expect(await reconcileRoleModel(ctx, agent, { provider: 'everroom', model: 'a' })).toBe(true)
  expect(selectModel).toHaveBeenCalledWith({ sessionId: 'role-model', provider: 'everroom', model: 'a' })
})
it('leaves a resumed Session on a model the host still offers', async () => {
  const { ctx, agent, selectModel } = await fixture({ everroom: ['a', 'b'] })
  agent.session.append('request/header', { header: { config: { provider: 'everroom', model: 'a' } }, reason: 'initial' })
  expect(await reconcileRoleModel(ctx, agent, { provider: 'everroom', model: 'b' })).toBe(false)
  expect(selectModel).not.toHaveBeenCalled()
})
it('falls back to the deployment default when no role model is configured', async () => {
  const { ctx, agent, selectModel } = await fixture({ everroom: ['new'] })
  ctx.reflect.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'everroom', model: 'new' }) })
  agent.session.append('request/header', { header: { config: { provider: 'everroom', model: 'gone' } }, reason: 'initial' })
  expect(await reconcileRoleModel(ctx, agent, null)).toBe(true)
  expect(selectModel).toHaveBeenCalledWith({ sessionId: 'role-model', provider: 'everroom', model: 'new' })
})
it('waits for a first request before reconciling, and moves a Session once', async () => {
  const { ctx, agent, selectModel } = await fixture({ everroom: ['new'] })
  expect(await reconcileRoleModel(ctx, agent, { provider: 'everroom', model: 'new' })).toBe(false)
  agent.session.append('request/header', { header: { config: { provider: 'everroom', model: 'gone' } }, reason: 'initial' })
  expect(await reconcileRoleModel(ctx, agent, { provider: 'everroom', model: 'new' })).toBe(true)
  expect(await reconcileRoleModel(ctx, agent, { provider: 'everroom', model: 'new' })).toBe(false)
  expect(selectModel).toHaveBeenCalledTimes(1)
})
