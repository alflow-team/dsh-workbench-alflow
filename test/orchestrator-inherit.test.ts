// #55 R3：无主票随 claim_main / claim_ticket 继承；编排候选回退项目 main；项目级聚合收件箱；R1-2 决策归属。
// #23 合入后：新会话 claim_main / 非本人绑定的 claim_ticket 必须宿主授权（hostAuthorized: true，等价面板 session.claimMain / session.bind）。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'
import { createWorkObligationWorker } from '../src/host/work-obligation-worker'
import type { AgentLike, SubagentsLike } from '../src/host/platform-services'
import { git, initGitRepository } from './helpers/git-fixture'

const steps: WorkflowDef['steps'] = [
  { id: 'dev', title: '开发', assigneeRole: 'developer' },
  { id: 'qa', title: '质量验收', assigneeRole: 'tester', gate: true },
  { id: 'user-acceptance', title: '待用户验收', gate: true, approvalBy: 'user' },
  { id: 'merge', title: '代码合并', assigneeRole: 'developer' },
]

const flow: WorkflowDef = {
  templateId: 't-inherit',
  name: 'inherit flow',
  version: '1',
  steps,
  edges: [{ from: 'dev', to: 'qa' }, { from: 'qa', to: 'user-acceptance' }, { from: 'user-acceptance', to: 'merge' }],
}

// qa pass 后有两条正向边 → decision(orchestration)。
const branchFlow: WorkflowDef = {
  templateId: 't-inherit-branch',
  name: 'branch flow',
  version: '1',
  steps,
  edges: [
    { from: 'dev', to: 'qa' },
    { from: 'qa', to: 'user-acceptance' },
    { from: 'qa', to: 'merge' },
    { from: 'user-acceptance', to: 'merge' },
  ],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let projectId: string
let clock: { t: number }

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-inherit-'))
  store = createStore(root)
  clock = { t: Date.now() }
  service = new WorkbenchService(store, () => clock.t)
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-inherit' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

const parentAgent = (id: string): AgentLike => ({ id, status: 'idle', steer() {}, followup() {} })

// gate pass 后唯一正向边指向普通节点（不需要预览 / 用户审批），用来验证「编排会话不可达时宿主仍能推进」。
const gateFlow: WorkflowDef = {
  templateId: 't-inherit-gate',
  name: 'gate flow',
  version: '1',
  steps: [
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'qa', title: '质量验收', assigneeRole: 'tester', gate: true },
    { id: 'ship', title: '交付', assigneeRole: 'developer' },
  ],
  edges: [{ from: 'dev', to: 'qa' }, { from: 'qa', to: 'ship' }],
}

function makeWorker(options: {
  live?: string[]
  cold?: string[]
  activations?: Array<{ name?: string; parent: { id: string } }>
  resolveCalls?: { count: number }
  localDeviceId?: string
} = {}) {
  const live = new Set(options.live ?? [])
  const cold = new Set(options.cold ?? [])
  const activations = options.activations ?? []
  const subagents: SubagentsLike = {
    async startActivation(spec) {
      activations.push(spec as unknown as { name?: string; parent: { id: string } })
      return { childId: `child-${activations.length}`, name: spec.name ?? 'x', dispose: async () => undefined }
    },
  }
  return createWorkObligationWorker({
    service,
    getAgents: () => ({ get: (id) => (live.has(id) ? parentAgent(id) : undefined) }),
    getSessionController: () => ({
      resolveAgent: async (id: string) => {
        if (options.resolveCalls) options.resolveCalls.count++
        if (cold.has(id)) return { agent: parentAgent(id) }
        return { error: new Error(`session ${id} not found`) }
      },
    }),
    getSubagents: () => subagents,
    ...(options.localDeviceId ? { getLocalDeviceId: () => options.localDeviceId } : {}),
    now: () => clock.t,
    bootAfterMs: null,
    intervalMs: null,
    log: () => undefined,
    warn: () => undefined,
  })
}

const orphanDedupeKey = () => `orchestrator-orphan:${projectId}`

describe('#55 R3 无主票继承', () => {
  it('AC-11 claim_main 继承 3 张无主票：2 张的 dispatch 下个周期被派发（父会话 = 新会话），autoDispatch=false 只改 sessionId；各有继承活动；聚合收件箱置已读', async () => {
    const a = await service.createTicket({ projectId, title: '孤儿 A', creatorSessionId: 'old-main' })
    const b = await service.createTicket({ projectId, title: '孤儿 B', creatorSessionId: 'old-main' })
    const c = await service.createTicket({ projectId, title: '孤儿 C（不自动派发）', creatorSessionId: 'old-main', autoDispatch: false })
    await service.applyOrchestratorOrphanMarks({
      now: clock.t,
      marks: [a, b, c].map((ticket) => ({ ticketId: ticket.id, orphan: true, reason: 'session_gone' as const, sessionId: 'old-main', probedAt: clock.t })),
    })
    const before = await service.read()
    const aggregatedBefore = before.state.inbox!.filter((e) => e.dedupeKey === orphanDedupeKey())
    expect(aggregatedBefore).toHaveLength(1)
    expect(aggregatedBefore[0]!.read).toBe(false)
    expect(aggregatedBefore[0]!.detail).toContain('3 张票等待接管')

    const claimed = await service.setMainSession(projectId, 'new-main', { hostAuthorized: true })
    expect(claimed.inheritance.inherited.map((entry) => entry.number).sort()).toEqual([a.number, b.number, c.number].sort())
    expect(claimed.inheritance.inherited.filter((entry) => entry.requeued.length === 1)).toHaveLength(2)
    expect(claimed.inheritance.inherited.find((entry) => entry.number === c.number)!.requeued).toEqual([])

    const after = await service.read()
    for (const ticket of [a, b, c]) {
      const current = after.state.tickets.find((entry) => entry.id === ticket.id)!
      expect(current.sessionId).toBe('new-main')
      expect(current.orchestratorOrphaned).toBeUndefined()
      expect(after.state.activities.some((activity) => activity.ticketId === ticket.id && activity.text.includes('编排会话继承'))).toBe(true)
    }
    expect(after.state.inbox!.find((e) => e.dedupeKey === orphanDedupeKey())!.read).toBe(true)

    const activations: Array<{ name?: string; parent: { id: string } }> = []
    const worker = makeWorker({ live: ['new-main'], activations })
    await worker.runOnce(2)
    worker.dispose()
    expect(activations).toHaveLength(2)
    expect(activations.every((spec) => spec.parent.id === 'new-main')).toBe(true)
  })

  it('AC-12 候选不可达持续 ≥ orchestratorOrphanAfterMs → orchestratorOrphaned.reason=session_gone + 活动 + 聚合收件箱「1 张票等待接管」', async () => {
    const ticket = await service.createTicket({ projectId, title: '失联', creatorSessionId: 'gone-main' })
    const worker = makeWorker({ live: [] })
    for (let cycle = 0; cycle < 130; cycle++) {
      clock.t += 5_000
      await worker.runOnce(1)
    }
    worker.dispose()
    const after = await service.read()
    const current = after.state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.orchestratorOrphaned).toMatchObject({ reason: 'session_gone', sessionId: 'gone-main' })
    expect(after.state.activities.some((activity) => activity.ticketId === ticket.id && activity.text.includes('标记为无主'))).toBe(true)
    const aggregated = after.state.inbox!.filter((e) => e.dedupeKey === orphanDedupeKey())
    expect(aggregated).toHaveLength(1)
    expect(aggregated[0]!.detail).toContain('1 张票等待接管')
    expect(aggregated[0]!.relatedTicketIds).toEqual([ticket.id])
  })

  it('AC-13 两张孤儿票先后出现：收件箱始终只有一条聚合事件（1→2），不产生逐票 no-main 事件', async () => {
    const a = await service.createTicket({ projectId, title: '无主 A' })
    const worker = makeWorker({ live: [] })
    await worker.runOnce(1)
    let inbox = (await service.read()).state.inbox!
    expect(inbox.filter((e) => e.dedupeKey === orphanDedupeKey())).toHaveLength(1)
    expect(inbox.find((e) => e.dedupeKey === orphanDedupeKey())!.detail).toContain('1 张票等待接管')

    const b = await service.createTicket({ projectId, title: '无主 B' })
    await worker.runOnce(1)
    worker.dispose()
    inbox = (await service.read()).state.inbox!
    const aggregated = inbox.filter((e) => e.dedupeKey === orphanDedupeKey())
    expect(aggregated).toHaveLength(1)
    expect(aggregated[0]!.detail).toContain('2 张票等待接管')
    expect(aggregated[0]!.relatedTicketIds).toEqual([a.id, b.id])
    expect(inbox.some((e) => e.ticketId && /没有编排会话/u.test(e.detail))).toBe(false)
    // 票面等待原因保留，文案指向「任意会话 claim_main 即可继承」。
    const current = (await service.read()).state.tickets.find((entry) => entry.id === a.id)!
    expect(current.waitReason).toBe('waiting_human')
    expect(current.orchestratorOrphaned).toMatchObject({ reason: 'no_session' })
  })

  it('AC-14 项目 main 可达、票无 sessionId：下一周期直接生成 dispatch（不生成 no-main decision），派发时 sessionId 回退为项目 main', async () => {
    await service.setMainSession(projectId, 'main-1', { hostAuthorized: true })
    const ticket = await service.createTicket({ projectId, title: '界面建票' })
    await store.update((state) => {
      state.tickets.find((entry) => entry.id === ticket.id)!.sessionId = undefined
    })
    const activations: Array<{ name?: string; parent: { id: string } }> = []
    const worker = makeWorker({ live: ['main-1'], activations })
    await worker.runOnce(1)
    worker.dispose()
    const after = await service.read()
    expect(after.state.obligations!.some((item) => item.ticketId === ticket.id && item.dedupeKey.endsWith(':no-main'))).toBe(false)
    expect(activations).toHaveLength(1)
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)!.sessionId).toBe('main-1')
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)!.orchestratorOrphaned).toBeUndefined()
  })

  it('AC-15 executionDeviceId ≠ 本机：本机不探测、不标孤儿、不改写该票', async () => {
    const ticket = await service.createTicket({ projectId, title: '别的设备', creatorSessionId: 'gone-main' })
    await store.update((state) => {
      state.tickets.find((entry) => entry.id === ticket.id)!.executionDeviceId = 'other-device'
    })
    const resolveCalls = { count: 0 }
    const worker = makeWorker({ live: [], localDeviceId: 'this-device', resolveCalls })
    for (let cycle = 0; cycle < 130; cycle++) {
      clock.t += 5_000
      await worker.runOnce(1)
    }
    worker.dispose()
    const current = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.orchestratorOrphaned).toBeUndefined()
    expect(current.sessionId).toBe('gone-main')
    expect(resolveCalls.count).toBe(0)
  })

  it('R3-5 隐式继承可关：settings.implicitOrchestratorInherit=false 时，票无 sessionId 仍生成 no-main 决策并立即标 no_session', async () => {
    await service.updateSettings({ implicitOrchestratorInherit: false })
    await service.setMainSession(projectId, 'main-1', { hostAuthorized: true })
    const ticket = await service.createTicket({ projectId, title: '不隐式继承' })
    await store.update((state) => {
      state.tickets.find((entry) => entry.id === ticket.id)!.sessionId = undefined
    })
    const worker = makeWorker({ live: ['main-1'] })
    await worker.runOnce(1)
    worker.dispose()
    const after = await service.read()
    expect(after.state.obligations!.some((item) => item.ticketId === ticket.id && item.dedupeKey.endsWith(':no-main'))).toBe(true)
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)!.orchestratorOrphaned).toMatchObject({ reason: 'no_session' })
  })

  it('AC-16 claim_ticket：未标孤儿的票只绑定（inherited=[]、派发项不动）；已标孤儿的票继承并返回 inherited[1]', async () => {
    const reachable = await service.createTicket({ projectId, title: '有人管', creatorSessionId: 'live-main' })
    const before = (await service.read()).state.obligations!.find((item) => item.ticketId === reachable.id && item.kind === 'dispatch')!
    const bound = await service.bindSession(reachable.id, 'new-main', { hostAuthorized: true })
    expect(bound.inheritance.inherited).toEqual([])
    expect((await service.read()).state.obligations!.find((item) => item.id === before.id)).toMatchObject({
      state: before.state,
      attempts: before.attempts,
      availableAt: before.availableAt,
      orchestratorSessionId: 'live-main',
    })

    const orphan = await service.createTicket({ projectId, title: '无主', creatorSessionId: 'gone-main' })
    await service.applyOrchestratorOrphanMarks({
      now: clock.t,
      marks: [{ ticketId: orphan.id, orphan: true, reason: 'session_gone', sessionId: 'gone-main', probedAt: clock.t }],
    })
    const inherited = await service.bindSession(orphan.id, 'new-main', { hostAuthorized: true })
    expect(inherited.inheritance.inherited).toHaveLength(1)
    expect(inherited.inheritance.inherited[0]).toMatchObject({ ticketId: orphan.id, nodeId: 'dev' })
    expect(inherited.inheritance.inherited[0]!.requeued).toHaveLength(1)
    const orphanAfter = (await service.read()).state.tickets.find((entry) => entry.id === orphan.id)!
    expect(orphanAfter.sessionId).toBe('new-main')
    expect(orphanAfter.orchestratorOrphaned).toBeUndefined()
  })

  it('审查 r1 P1：B 设备 claim_main / claim_ticket 不碰 A 设备的票（executionDeviceId 守门）；A 设备 claim 才继承', async () => {
    const ticket = await service.createTicket({ projectId, title: 'A 设备在编', creatorSessionId: 'old-main' })
    await store.update((state) => {
      state.tickets.find((entry) => entry.id === ticket.id)!.executionDeviceId = 'device-A'
    })
    await service.applyOrchestratorOrphanMarks({
      now: clock.t,
      marks: [{ ticketId: ticket.id, orphan: true, reason: 'session_gone', sessionId: 'old-main', probedAt: clock.t }],
    })

    const fromB = await service.setMainSession(projectId, 'b-main', { hostAuthorized: true, localDeviceId: 'device-B' })
    expect(fromB.inheritance.inherited).toEqual([])
    let current = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.sessionId).toBe('old-main')
    expect(current.orchestratorOrphaned).toMatchObject({ reason: 'session_gone' })
    const boundByB = await service.bindSession(ticket.id, 'b-main', { hostAuthorized: true, localDeviceId: 'device-B' })
    expect(boundByB.inheritance.inherited).toEqual([])
    current = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.orchestratorOrphaned).toBeTruthy()

    const fromA = await service.setMainSession(projectId, 'a-main', { hostAuthorized: true, localDeviceId: 'device-A' })
    expect(fromA.inheritance.inherited.map((entry) => entry.ticketId)).toEqual([ticket.id])
    current = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.sessionId).toBe('a-main')
    expect(current.orchestratorOrphaned).toBeUndefined()
  })

  it('审查 SR-M1：localDeviceId 缺省时不碰 executionDeviceId 已设置的票（面板入口漏传也不会跨设备误抢）', async () => {
    const ticket = await service.createTicket({ projectId, title: 'A 设备在编（缺省 id）', creatorSessionId: 'old-main' })
    await store.update((state) => {
      state.tickets.find((entry) => entry.id === ticket.id)!.executionDeviceId = 'device-A'
    })
    await service.applyOrchestratorOrphanMarks({
      now: clock.t,
      marks: [{ ticketId: ticket.id, orphan: true, reason: 'session_gone', sessionId: 'old-main', probedAt: clock.t }],
    })

    // 面板入口 = 宿主授权（#23 M-S1）；但漏传 localDeviceId（#55 SR-M1 要堵的形态）。
    const claimed = await service.setMainSession(projectId, 'panel-main', { hostAuthorized: true })
    expect(claimed.inheritance.inherited).toEqual([])
    const current = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.sessionId).toBe('old-main')
    expect(current.orchestratorOrphaned).toMatchObject({ reason: 'session_gone' })
  })

  it('审查 r1 P1：候选一次探测失败 ≠ 无主 —— 阈值未到 claim 不误抢，到达阈值并被 worker 标孤儿后才继承', async () => {
    const ticket = await service.createTicket({ projectId, title: '探测抖动', creatorSessionId: 'flaky-main' })
    const worker = makeWorker({ live: [] })
    await worker.runOnce(1)
    let current = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.orchestratorOrphaned).toBeUndefined()

    // 单次探测失败（远未到 orchestratorOrphanAfterMs）后立刻 claim：不能把 still-活着的会话的票抢走。
    const claimedEarly = await service.setMainSession(projectId, 'new-main', { hostAuthorized: true })
    expect(claimedEarly.inheritance.inherited).toEqual([])
    current = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.sessionId).toBe('flaky-main')
    expect(current.orchestratorOrphaned).toBeUndefined()

    // 执行设备 worker 持续探测到阈值 → 标孤儿；这时 claim 才继承。
    for (let cycle = 0; cycle < 130; cycle++) {
      clock.t += 5_000
      await worker.runOnce(1)
    }
    worker.dispose()
    current = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.orchestratorOrphaned).toMatchObject({ reason: 'session_gone', sessionId: 'flaky-main' })
    const claimed = await service.setMainSession(projectId, 'new-main-2', { hostAuthorized: true })
    expect(claimed.inheritance.inherited.map((entry) => entry.ticketId)).toEqual([ticket.id])
    current = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    expect(current.sessionId).toBe('new-main-2')
  })

  it('审查 r1 问题 4：孤儿票进终态后聚合收件箱置已读、无主标记清除（不永久残留）', async () => {
    const ticket = await service.createTicket({ projectId, title: '无主待收口' })
    const worker = makeWorker({ live: [] })
    await worker.runOnce(1)
    let after = await service.read()
    const aggregate = after.state.inbox!.find((event) => event.dedupeKey === orphanDedupeKey())!
    expect(aggregate.read).toBe(false)
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)!.orchestratorOrphaned).toBeTruthy()

    await store.update((state) => {
      state.tickets.find((entry) => entry.id === ticket.id)!.status = 'done'
    })
    await worker.runOnce(1)
    worker.dispose()
    after = await service.read()
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)!.orchestratorOrphaned).toBeUndefined()
    expect(after.state.inbox!.find((event) => event.dedupeKey === orphanDedupeKey())!.read).toBe(true)
  })

  it('AC-17 探测缓存 60s：连续 12 个周期（60s）遇同一不可达候选，resolveAgent 只调用 1 次', async () => {
    const ticket = await service.createTicket({ projectId, title: '探测缓存', creatorSessionId: 'gone-main' })
    await store.update((state) => {
      state.obligations = state.obligations!.map((item) => (item.ticketId === ticket.id
        ? { ...item, availableAt: clock.t + 10 * 60_000, attempts: 1, lastError: '无法加载编排会话 gone-main 的 live Agent' }
        : item))
    })
    const resolveCalls = { count: 0 }
    const worker = makeWorker({ live: [], resolveCalls })
    for (let cycle = 0; cycle < 12; cycle++) {
      await worker.runOnce(1)
      clock.t += 5_000
    }
    worker.dispose()
    expect(resolveCalls.count).toBe(1)
  })

  it('R-5 老数据没有 decisionKind：按 user 保守处理，不被继承自动关闭、也不进 pendingDecisions', async () => {
    const ticket = await service.createTicket({ projectId, title: '老决策', creatorSessionId: 'gone-main' })
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === ticket.id)!
      const base = {
        engineVersion: 5,
        ticketId: ticket.id,
        projectId,
        nodeId: 'dev',
        kind: 'decision' as const,
        state: 'waiting_user' as const,
        attempts: 0,
        availableAt: clock.t,
        createdAt: clock.t,
        updatedAt: clock.t,
      }
      state.obligations = [
        { id: 'legacy-branch', dedupeKey: `decision:${ticket.id}:dev:legacy:branch`, reason: '当前轮已有结论，但下一步不唯一，需要编排决定', ...base },
        { id: 'legacy-no-main', dedupeKey: `decision:${ticket.id}:dev:legacy:no-main`, reason: '任务没有编排会话，无法自动派发', ...base },
      ]
      current.orchestratorOrphaned = { since: clock.t, reason: 'session_gone', sessionId: 'gone-main', probedAt: clock.t }
    })
    const claimed = await service.setMainSession(projectId, 'new-main', { hostAuthorized: true })
    expect(claimed.inheritance.inherited).toHaveLength(1)
    expect(claimed.inheritance.pendingDecisions).toEqual([])
    const items = (await service.read()).state.obligations!
    expect(items.find((item) => item.id === 'legacy-branch')).toMatchObject({ state: 'waiting_user' })
    expect(items.find((item) => item.id === 'legacy-no-main')).toMatchObject({ state: 'done', closedReason: 'inherited' })
  })
})

describe('#55 R1-2 决策归属', () => {
  it('AC-5 编排会话不可达时宿主仍完成 gate pass → forward（T2）；随后 dispatch 以 orchestrator_unreachable 排队（T4）并在阈值后标孤儿', async () => {
    await service.importWorkflow(gateFlow)
    const project = await service.createProject({ name: 'P-gate', defaultWorkflowId: 't-inherit-gate' })
    const ticket = await service.createTicket({ projectId: project.id, title: '无人推进', creatorSessionId: 'gone-main' })
    await service.moveTicket({ ticketId: ticket.id, to: 'qa', actor: 'main' })
    await service.dispatch({ ticketId: ticket.id, nodeId: 'qa', orchestratorSessionId: 'gone-main', actor: 'host' })
    await service.bindNodeChild(ticket.id, 'qa', 'qa-child')
    await service.recordResult(
      { ticketId: ticket.id, nodeId: 'qa', sessionId: 'qa-child', round: 1, status: 'completed', verdict: 'pass', summary: '通过' },
      { source: 'node', actorSessionId: 'qa-child' },
    )
    const worker = makeWorker({ live: [] })
    await worker.runOnce(1)
    let after = await service.read()
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)!.status).toBe('ship')

    // ship 的 dispatch：编排会话不可达 → 派发失败退避，快照里可见 orchestrator_unreachable。
    await worker.runOnce(1)
    const snapshot = await service.orchestrationSnapshot({ projectId: project.id })
    expect(snapshot.queued.find((entry) => entry.ticketId === ticket.id)?.reason).toBe('orchestrator_unreachable')
    for (let cycle = 0; cycle < 130; cycle++) {
      clock.t += 5_000
      await worker.runOnce(1)
    }
    worker.dispose()
    after = await service.read()
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)!.orchestratorOrphaned).toMatchObject({ reason: 'session_gone', sessionId: 'gone-main' })
  })

  it('AC-3 多条正向边：decision(orchestration)，收件箱文案含「等待编排会话处理」', async () => {
    await service.importWorkflow(branchFlow)
    const project = await service.createProject({ name: 'P-branch', defaultWorkflowId: 't-inherit-branch' })
    const ticket = await service.createTicket({ projectId: project.id, title: '多分支', creatorSessionId: 'main-1' })
    await service.moveTicket({ ticketId: ticket.id, to: 'qa', actor: 'main' })
    await service.dispatch({ ticketId: ticket.id, nodeId: 'qa', orchestratorSessionId: 'main-1', actor: 'host' })
    await service.bindNodeChild(ticket.id, 'qa', 'qa-child')
    await service.recordResult(
      { ticketId: ticket.id, nodeId: 'qa', sessionId: 'qa-child', round: 1, status: 'completed', verdict: 'pass', summary: '通过' },
      { source: 'node', actorSessionId: 'qa-child' },
    )
    const items = (await service.read()).state.obligations!.filter((item) => item.ticketId === ticket.id && item.kind === 'decision')
    expect(items).toHaveLength(1)
    expect(items[0]!.decisionKind).toBe('orchestration')

    const worker = makeWorker({ live: ['main-1'] })
    await worker.runOnce(1)
    worker.dispose()
    const after = await service.read()
    const inbox = after.state.inbox!.find((event) => event.ticketId === ticket.id && event.nodeId === 'qa')!
    expect(inbox.detail).toContain('等待编排会话处理')
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)!.waitReason).toBe('waiting_human')
  })

  it('AC-4 目标节点 approvalBy=user：宿主推进到位后只写收件箱、不生成 dispatch', async () => {
    // 进入用户验收要求「当前预览 + 针对该预览的功能测试通过」：这里给一张带 worktree、当前预览与预览测试记录的票。
    const repoPath = join(root, 'repo')
    await initGitRepository(repoPath)
    const project = await service.createProject({ name: 'P-preview', repoPath, defaultWorkflowId: 't-inherit' })
    const ticket = await service.createTicket({ projectId: project.id, title: '进验收', creatorSessionId: 'main-1' })
    await service.prepareWorktree(ticket.id, join(root, 'worktrees'), { confirmSetup: false, syncBase: false })
    const prepared = (await service.read()).state.tickets.find((entry) => entry.id === ticket.id)!
    const head = await git(prepared.worktree!.path, ['rev-parse', 'HEAD'])
    await store.update((state) => {
      const current = state.tickets.find((entry) => entry.id === ticket.id)!
      current.env = {
        status: 'active',
        requestedAt: clock.t,
        preview: { runId: 'run-1', branch: current.worktree!.branch, commit: head, startedAt: clock.t },
      }
      current.functionalTest = {
        runId: 'run-1',
        commit: head,
        verdict: 'pass',
        summary: '预览测试通过',
        actor: 'qa-agent',
        testedAt: clock.t,
        evidenceKind: 'preview',
      }
    })
    await service.moveTicket({ ticketId: ticket.id, to: 'qa', actor: 'main' })
    await service.dispatch({ ticketId: ticket.id, nodeId: 'qa', orchestratorSessionId: 'main-1', actor: 'host' })
    await service.bindNodeChild(ticket.id, 'qa', 'qa-child')
    await service.recordResult(
      { ticketId: ticket.id, nodeId: 'qa', sessionId: 'qa-child', round: 1, status: 'completed', verdict: 'pass', summary: '通过' },
      { source: 'node', actorSessionId: 'qa-child' },
    )
    const worker = makeWorker({ live: ['main-1'] })
    await worker.runOnce(1)
    worker.dispose()
    const after = await service.read()
    expect(after.state.tickets.find((entry) => entry.id === ticket.id)!.status).toBe('user-acceptance')
    expect(after.state.obligations!.some((item) => item.ticketId === ticket.id && item.nodeId === 'user-acceptance' && item.kind === 'dispatch')).toBe(false)
    // #130：进入用户验收 gate 后由 host 事实生成唯一的 user.acceptance 待办（旧 legacy 提醒不再作为用户待办）。
    const inbox = after.state.inbox!.filter((event) => event.ticketId === ticket.id && event.messageType === 'user.acceptance')
    expect(inbox).toHaveLength(1)
    expect(inbox[0]!.recipient).toBe('user')
  })
})
