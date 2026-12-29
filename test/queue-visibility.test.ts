// #55 R4：排队 / 等待中的宿主工作项在快照里可见（queued[] + counts.queued），超时写一条告警且不重复。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef, WorkObligation } from '../src/domain/types'
import { createWorkObligationWorker } from '../src/host/work-obligation-worker'
import type { AgentLike, SubagentsLike } from '../src/host/platform-services'

const flow: WorkflowDef = {
  templateId: 't-queue',
  name: 'queue flow',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'qa', title: '质量验收', assigneeRole: 'tester', gate: true },
    { id: 'user-acceptance', title: '待用户验收', gate: true, approvalBy: 'user' },
  ],
  edges: [{ from: 'dev', to: 'qa' }, { from: 'qa', to: 'user-acceptance' }],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let clock: { t: number }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-queue-'))
  store = createStore(root)
  clock = { t: Date.now() }
  service = new WorkbenchService(store, () => clock.t)
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-queue' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function obligation(overrides: Partial<WorkObligation> & Pick<WorkObligation, 'id' | 'ticketId' | 'nodeId' | 'kind'>): WorkObligation {
  return {
    dedupeKey: `test:${overrides.id}`,
    engineVersion: 5,
    projectId,
    state: 'pending',
    reason: '测试工作项',
    attempts: 0,
    availableAt: clock.t,
    createdAt: clock.t,
    updatedAt: clock.t,
    ...overrides,
  }
}

const parentAgent = (id: string): AgentLike => ({ id, status: 'idle', steer() {}, followup() {} })

describe('#55 R4 dispatch 排队可见 + 超时告警', () => {
  it('AC-18 快照 queued[]：退避 / 环境等待 / 执行中各一条，reason 与 counts.queued 一致', async () => {
    const ticket = await service.createTicket({ projectId, title: '排队可见', creatorSessionId: 'main-1' })
    await store.update((state) => {
      state.obligations = [
        obligation({ id: 'backoff', ticketId: ticket.id, nodeId: 'dev', kind: 'dispatch', availableAt: clock.t + 5 * 60_000, attempts: 2, lastError: '429' }),
        obligation({ id: 'env', ticketId: ticket.id, nodeId: 'dev', kind: 'dispatch', state: 'waiting_user', manualOnly: true }),
        obligation({ id: 'leased', ticketId: ticket.id, nodeId: 'dev', kind: 'recover', state: 'leased', leasedBy: 'host:1', leaseUntil: clock.t + 60_000, attempts: 1 }),
      ]
    })
    const snapshot = await service.orchestrationSnapshot({ projectId })
    expect(snapshot.queued.map((q) => [q.itemId, q.reason])).toEqual([
      ['backoff', 'backoff'],
      ['env', 'waiting_env'],
      ['leased', 'executing'],
    ])
    expect(snapshot.counts.queued).toEqual({ backoff: 1, waiting_env: 1, executing: 1 })
    expect(snapshot.queued.find((q) => q.itemId === 'backoff')).toMatchObject({ kind: 'dispatch', state: 'pending', attempts: 2, lastError: '429' })
  })

  it('R4-1 编排会话不可达的派发项：reason=orchestrator_unreachable，建议 alflow_claim_main 接管', async () => {
    const ticket = await service.createTicket({ projectId, title: '编排不可达', creatorSessionId: 'gone-main' })
    await store.update((state) => {
      state.obligations = [
        obligation({ id: 'unreachable', ticketId: ticket.id, nodeId: 'dev', kind: 'dispatch', attempts: 1, lastError: '无法加载编排会话 gone-main 的 live Agent' }),
      ]
    })
    const snapshot = await service.orchestrationSnapshot({ projectId })
    expect(snapshot.queued[0]).toMatchObject({ itemId: 'unreachable', reason: 'orchestrator_unreachable' })
    expect(snapshot.queued[0]!.suggestedAction).toContain('alflow_claim_main')
  })

  it('AC-19 pending 且已到可领取时间超过阈值：20 个周期只写一条 queue-stuck:<itemId>；工作项完成后该事件 read=true', async () => {
    const ticket = await service.createTicket({ projectId, title: '排队超时', creatorSessionId: 'main-1' })
    const createdAt = clock.t - 11 * 60_000
    await store.update((state) => {
      state.obligations = [
        obligation({ id: 'stuck', ticketId: ticket.id, nodeId: 'dev', kind: 'dispatch', createdAt, availableAt: createdAt, updatedAt: createdAt }),
      ]
    })
    for (let cycle = 0; cycle < 20; cycle++) {
      clock.t += 5_000
      await service.syncWorkObligations({ now: clock.t })
    }
    const inbox = (await service.read()).state.inbox!.filter((e) => e.dedupeKey === 'queue-stuck:stuck')
    expect(inbox).toHaveLength(1)
    expect(inbox[0]!.read).toBe(false)
    expect(inbox[0]!.reason).toBe('queue_stuck')
    expect(inbox[0]!.detail).toContain('排队')
    expect((await service.read()).state.obligations!.find((o) => o.id === 'stuck')?.alertedAt).toBeTruthy()

    await service.completeWorkObligation('stuck', clock.t)
    await service.syncWorkObligations({ now: clock.t })
    expect((await service.read()).state.inbox!.find((e) => e.dedupeKey === 'queue-stuck:stuck')!.read).toBe(true)
  })

  it('计划内退避（availableAt 未到）不写 queue-stuck 告警：与「连续失败转人工」不重复', async () => {
    const ticket = await service.createTicket({ projectId, title: '退避中', creatorSessionId: 'main-1' })
    const createdAt = clock.t - 11 * 60_000
    await store.update((state) => {
      state.obligations = [
        obligation({ id: 'retrying', ticketId: ticket.id, nodeId: 'dev', kind: 'recover', createdAt, availableAt: clock.t + 15 * 60_000, updatedAt: createdAt, attempts: 3, lastError: '429' }),
      ]
    })
    await service.syncWorkObligations({ now: clock.t })
    expect((await service.read()).state.inbox!.some((e) => e.dedupeKey === 'queue-stuck:retrying')).toBe(false)
  })

  it('AC-20 nodeId ≠ ticket.status 的遗留项：reason=not_current_node，不被 worker 拾取（对账关闭）', async () => {
    const ticket = await service.createTicket({ projectId, title: '非当前节点', creatorSessionId: 'main-1', autoDispatch: false })
    await store.update((state) => {
      state.obligations = [obligation({ id: 'legacy', ticketId: ticket.id, nodeId: 'qa', kind: 'dispatch' })]
    })
    const before = await service.orchestrationSnapshot({ projectId })
    expect(before.queued.find((q) => q.itemId === 'legacy')?.reason).toBe('not_current_node')

    const activations: Array<{ name?: string }> = []
    const subagents: SubagentsLike = {
      async startActivation(spec) {
        activations.push(spec)
        return { childId: 'child-1', name: spec.name ?? 'x', dispose: async () => undefined }
      },
    }
    const worker = createWorkObligationWorker({
      service,
      getAgents: () => ({ get: (id) => (id === 'main-1' ? parentAgent(id) : undefined) }),
      getSessionController: () => undefined,
      getSubagents: () => subagents,
      now: () => clock.t,
      bootAfterMs: null,
      intervalMs: null,
      log: () => undefined,
      warn: () => undefined,
    })
    await worker.runOnce(2)
    worker.dispose()
    expect(activations).toHaveLength(0)
    expect((await service.read()).state.obligations!.find((o) => o.id === 'legacy')?.state).toBe('done')
    expect((await service.orchestrationSnapshot({ projectId })).queued.find((q) => q.itemId === 'legacy')).toBeUndefined()
  })

  it('设置：三项阈值 + 隐式继承开关可写、越界拒绝、落盘保留', async () => {
    const updated = await service.updateSettings({
      orchestratorOrphanAfterMs: 120_000,
      orchestratorProbeIntervalMs: 30_000,
      dispatchQueueAlertAfterMs: 90_000,
      implicitOrchestratorInherit: false,
    })
    expect(updated).toMatchObject({
      orchestratorOrphanAfterMs: 120_000,
      orchestratorProbeIntervalMs: 30_000,
      dispatchQueueAlertAfterMs: 90_000,
      implicitOrchestratorInherit: false,
    })
    await expect(service.updateSettings({ orchestratorOrphanAfterMs: 1 })).rejects.toMatchObject({ code: 'invalid_threshold' })
    const reopened = new WorkbenchService(createStore(root), () => clock.t)
    expect(await reopened.getSettings()).toMatchObject({ orchestratorOrphanAfterMs: 120_000, implicitOrchestratorInherit: false })
    // null 恢复默认（删字段）。
    expect(await reopened.updateSettings({ orchestratorOrphanAfterMs: null, implicitOrchestratorInherit: null })).toEqual({
      orchestratorProbeIntervalMs: 30_000,
      dispatchQueueAlertAfterMs: 90_000,
    })
  })
})
