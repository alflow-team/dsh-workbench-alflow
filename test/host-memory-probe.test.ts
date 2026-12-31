// #157：编排会话可达性探测不再物化 agent；内存临界不探测、不判无主。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'
import { createWorkObligationWorker } from '../src/host/work-obligation-worker'
import type { AgentLike } from '../src/host/platform-services'
import { createAgentLeaseRegistry } from '../src/host/agent-lease'

const flow: WorkflowDef = {
  templateId: 't-probe',
  name: 'probe flow',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'qa', title: '质量验收', assigneeRole: 'tester', gate: true },
  ],
  edges: [{ from: 'dev', to: 'qa' }, { from: 'qa', to: 'done' }],
}

let root: string
let service: WorkbenchService
let projectId: string
let clock: { t: number }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-probe-'))
  clock = { t: Date.now() }
  service = new WorkbenchService(createStore(root), () => clock.t)
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-probe' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const parentAgent = (id: string): AgentLike => ({ id, status: 'idle', steer() {}, followup() {} })

function makeWorker(options: {
  resolveAgent?: (sessionId: string) => Promise<{ agent?: AgentLike; error?: unknown }>
  sessionExists?: (sessionId: string) => Promise<boolean | undefined>
  memory?: { isCritical(): boolean; isElevated(): boolean }
  leases?: ReturnType<typeof createAgentLeaseRegistry>
} = {}) {
  // 不用 vi.fn 包 resolveAgent：开源导出目录的 vitest 类型与私库不同，Mock 类型会顶掉函数签名。
  const resolveCalls: string[] = []
  const resolveAgent = options.resolveAgent ?? (async (id: string) => {
    resolveCalls.push(id)
    return { agent: parentAgent(id) }
  })
  const leases = options.leases ?? createAgentLeaseRegistry()
  return {
    resolveAgent,
    resolveCalls,
    leases,
    worker: createWorkObligationWorker({
      service,
      getAgents: () => ({ get: () => undefined }),
      getSessionController: () => ({ resolveAgent }),
      getSubagents: () => undefined,
      ...(options.sessionExists ? { sessionExists: options.sessionExists } : {}),
      ...(options.memory ? { memory: options.memory } : {}),
      leases,
      now: () => clock.t,
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    }),
  }
}

const ticketOf = async (id: string) => (await service.read()).state.tickets.find((ticket) => ticket.id === id)!

describe('#157 编排会话探测', () => {
  it('有会话目录时不再冷恢复：resolveAgent 一次都不调用', async () => {
    const ticket = await service.createTicket({ projectId, title: '探测票', creatorSessionId: 'main-a' })
    const sessionExists = vi.fn(async (id: string) => id === 'main-a')
    const { worker, leases } = makeWorker({ sessionExists })
    await worker.runOnce()
    expect(sessionExists).toHaveBeenCalledWith('main-a')
    // 探测不再物化 agent：没有任何冷恢复租约（派发路径解析父会话不登记租约）。
    expect(leases.entries()).toEqual([])
    expect((await ticketOf(ticket.id)).orchestratorOrphaned).toBeUndefined()
    worker.dispose()
  })

  it('目录里没有该会话 → 连续不可达 ≥ 阈值后标记 session_gone（不靠冷恢复）', async () => {
    const ticket = await service.createTicket({ projectId, title: '失联票', creatorSessionId: 'gone-main' })
    const { worker, leases } = makeWorker({ sessionExists: async () => false })
    await worker.runOnce()
    expect((await ticketOf(ticket.id)).orchestratorOrphaned).toBeUndefined()
    clock.t += 11 * 60_000
    await worker.runOnce()
    expect((await ticketOf(ticket.id)).orchestratorOrphaned).toMatchObject({ reason: 'session_gone', sessionId: 'gone-main' })
    expect(leases.entries()).toEqual([])
    worker.dispose()
  })

  it('内存临界：不探测（目录与冷恢复都不调用），也不因此把票判成无主', async () => {
    const ticket = await service.createTicket({ projectId, title: '临界票', creatorSessionId: 'main-b' })
    const sessionExists = vi.fn(async () => false)
    const { worker, leases, resolveCalls } = makeWorker({
      sessionExists,
      resolveAgent: async () => ({ error: new Error('not found') }),
      memory: { isCritical: () => true, isElevated: () => true },
    })
    await worker.runOnce()
    clock.t += 11 * 60_000
    await worker.runOnce()
    expect(sessionExists).not.toHaveBeenCalled()
    // 临界时连 dispatch / recover 都不领取：不会为新子代理物化任何会话。
    expect(resolveCalls).toEqual([])
    expect(leases.entries()).toEqual([])
    expect((await ticketOf(ticket.id)).orchestratorOrphaned).toBeUndefined()
    worker.dispose()
  })

  it('宿主不支持目录时回退冷恢复，并登记可释放的租约', async () => {
    const ticket = await service.createTicket({ projectId, title: '回退票', creatorSessionId: 'main-c' })
    const leases = createAgentLeaseRegistry()
    const { worker, resolveCalls } = makeWorker({ leases })
    await worker.runOnce()
    expect(resolveCalls).toContain('main-c')
    const entry = leases.entries().find((item) => item.sessionId === 'main-c')
    expect(entry).toMatchObject({ purpose: 'probe', owned: true, active: 0 })
    expect((await ticketOf(ticket.id)).orchestratorOrphaned).toBeUndefined()
    worker.dispose()
  })

  it('内存临界时沿用上次结论：之前可达的票不会被翻成无主', async () => {
    const ticket = await service.createTicket({ projectId, title: '沿用票', creatorSessionId: 'main-d' })
    let critical = false
    const sessionExists = vi.fn(async () => true)
    const { worker } = makeWorker({
      sessionExists,
      memory: { isCritical: () => critical, isElevated: () => critical },
    })
    await worker.runOnce()
    expect(sessionExists).toHaveBeenCalledTimes(1)
    critical = true
    clock.t += 11 * 60_000
    await worker.runOnce()
    expect(sessionExists).toHaveBeenCalledTimes(1)
    expect((await ticketOf(ticket.id)).orchestratorOrphaned).toBeUndefined()
    worker.dispose()
  })
})
