import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
/**
 * A preset-mounted Schedule tool reaches a continuable delegated child, and
 * the child can arm a task for its own Session.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '../../../session/session-persistence-jsonl/src/index.ts'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import Storage from '../../../storage/storage/src/index.ts'
import { DomainFacility } from '../../../storage/storage-domain/src/index.ts'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import ScheduleService from '../../../schedule/schedule/src/index.ts'
import * as ToolSchedule from '../../../schedule/tool-schedule/src/index.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures')
const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** One host carrying the real Schedule service and a preset that mounts the real tools. */
async function setupScheduleHost(): Promise<{ ctx: Context; parent: Agent; dispatched: ReturnType<typeof vi.fn> }> {
  const ctx = new Context()
  contexts.push(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-schedule-tools-'))
  roots.push(root)
  ctx.baseUrl = pathToFileURL(FIXTURES).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(Storage)
  const pool = new MemoryMediaPool()
  const backend = new MemoryStorageBackend(pool)
  ctx.effect(() => ctx.storage.backend.register('fixture', backend))
  ctx.effect(() => async () => { await backend.close() })
  const facility = new DomainFacility(ctx, { backend: 'fixture' })
  ctx.effect(() => {
    const unmount = ctx.storage.mount('domain', facility)
    ctx.provide('storageDomain', facility)
    return async () => { await facility.closeAll(); unmount() }
  })
  // Creation validates the target without activating any Session.
  const dispatched = vi.fn(async (_sessionId: string): Promise<{ agent: Agent }> => {
    throw new Error('task creation must not activate a Session')
  })
  ctx.provide('sessionController', { resolveAgent: dispatched } as never)
  await ctx.plugin(ScheduleService)
  await ctx.plugin(AgentLoop, {})
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await ctx.plugin(AgentPresets, { default: 'coding' })
  ctx.loader.builtins['tool-schedule'] = ToolSchedule
  await ctx.agentPresets.register({ id: 'coding', plugins: [{ name: 'cordis:tool-schedule' }] })
  ctx.llm.registerAdapter(['mock'], new MockAdapter([
    toolCallResponse('schedule-call', 'schedule_create', {
      title: 'Check', prompt: 'Check', rrule: 'DTSTART:20260916T010000Z\nRRULE:FREQ=DAILY', target: 'this_session',
    }),
    textResponse('child done'),
    textResponse('reminder handled'),
  ]))
  const handle = await ctx.agents.create({
    sessionId: brandString<SessionId>('parent'),
    agentOptions: { provider: 'mock', model: 'mock' },
    setup: async (agentCtx: Context) => void await ctx.agentPresets.mount(agentCtx, 'coding'),
  })
  return { ctx, parent: handle.agent, dispatched }
}

function toolResultTexts(agent: Agent): string[] {
  return agent.session.snapshotEvents()
    .filter((event): event is SessionEvent<'tool/result'> => event.type === 'tool/result')
    .map(event => event.data.message.content.map(block => block.type === 'text' ? block.text : '').join(''))
}

describe('a continuable delegated child under a preset that mounts the Schedule tools', () => {
  it('sees the four tools and can create a task for its own Session', async () => {
    const { ctx, parent, dispatched } = await setupScheduleHost()
    const run = await ctx.subagents.startActivation({
      provider: 'spawn',
      label: 'child task',
      delivery: 'caller',
      signal: new AbortController().signal,
      parent, prompt: [{ type: 'text', text: 'child task' }],
    })

    const child = ctx.agents.get(run.childId)
    if (child === undefined) throw new Error('the child run published no agent')
    expect(child.session.header.origin).toBe('subagent')
    expect(ctx.tools.getAll(child).map(schema => schema.name)).toEqual(expect.arrayContaining([
      'schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view',
    ]))
    await run.result
    expect(toolResultTexts(child).some(text => text.includes('"target":{"kind":"session"'))).toBe(true)
    expect(await ctx.schedule.list({})).toMatchObject({
      items: [{
        title: 'Check',
        target: { kind: 'session', sessionId: run.childId },
      }],
      total: 1,
    })
    expect(dispatched).not.toHaveBeenCalled()
    await run.dispose()

    const task = (await ctx.schedule.list({})).items[0]
    if (task === undefined) throw new Error('the child task was not stored')
    dispatched.mockImplementation(async (sessionId: string) => {
      if (sessionId !== parent.id) throw new Error(`unexpected activation ${sessionId}`)
      return { agent: parent }
    })
    const delivered = await ctx.schedule.run({ id: task.id })
    expect(delivered).toMatchObject({
      id: task.id,
      target: { kind: 'session', sessionId: child.session.id },
      lastDelivery: { targetSessionId: child.session.id },
    })
    expect(dispatched).toHaveBeenCalledWith(parent.id)
    await ctx.subagents.waitForTreeWork(parent)
    expect(parent.session.snapshotEvents().some(event => event.type === 'user/message'
      && event.data.source.kind === 'subagent-settled')).toBe(false)
  })
})
