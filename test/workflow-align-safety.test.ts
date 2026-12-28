// #61 启动对齐安全：模板列表里暂时缺少票所属模板时，对齐不得破坏性重写票的流程快照。
// 背景：发版票（release-flow，停在 production-deploy）在 DSH 重启后被改写成 req-flow 节点 + 旧状态 +
// 旧完成方式（workflowCompletionModes=['published']）的混合快照，且每次重启重复。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { Ticket, WorkflowDef } from '../src/domain/types'

const reqFlow: WorkflowDef = {
  templateId: 'req-flow',
  name: '需求交付流程',
  version: '3',
  steps: [
    { id: 'dev', title: '开发' },
    { id: 'qa', title: '测试' },
  ],
  edges: [{ from: 'dev', to: 'qa' }],
  completionModes: [{ id: 'done', name: '已完成' }],
}

const releaseFlow: WorkflowDef = {
  templateId: 'release-flow',
  name: '发版流程',
  version: '2',
  steps: [
    { id: 'release-approval', title: '发版审批' },
    { id: 'production-deploy', title: '上线部署' },
  ],
  edges: [{ from: 'release-approval', to: 'production-deploy' }],
  completionModes: [{ id: 'published', name: '已上线', requiresVersion: true }],
}

/** 只留流程快照相关字段：用来断言「除 needsMapping / updatedAt 外逐字段不变」。 */
function snapshotOf(t: Ticket) {
  return {
    workflowId: t.workflowId,
    workflowSteps: t.workflowSteps,
    workflowEdges: t.workflowEdges,
    workflowVersion: t.workflowVersion,
    workflowCompletionModes: t.workflowCompletionModes,
    legacyStepLabels: t.legacyStepLabels,
    status: t.status,
  }
}

async function ticket(service: WorkbenchService, id: string): Promise<Ticket> {
  return (await service.read()).state.tickets.find((x) => x.id === id)!
}

async function hostActivities(service: WorkbenchService, ticketId: string) {
  return (await service.read()).state.activities.filter((a) => a.ticketId === ticketId && a.actor === 'host')
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let clock: number

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-align-safety-'))
  clock = 1_000
  store = createStore(root)
  service = new WorkbenchService(store, () => clock++)
  await service.importWorkflow(reqFlow)
  await service.importWorkflow(releaseFlow)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(root, { recursive: true, force: true })
})

/** 模拟一张停在发版流程 production-deploy 的发版票（带完整快照）。 */
async function releaseTicket(projectId: string, title = '官网上线发版车') {
  const t = await service.createTicket({ projectId, title })
  await store.update((state) => {
    const target = state.tickets.find((x) => x.id === t.id)!
    target.workflowId = releaseFlow.templateId
    target.workflowSteps = structuredClone(releaseFlow.steps) as Ticket['workflowSteps']
    target.workflowEdges = structuredClone(releaseFlow.edges) as Ticket['workflowEdges']
    target.workflowVersion = releaseFlow.version
    target.workflowCompletionModes = structuredClone(releaseFlow.completionModes) as Ticket['workflowCompletionModes']
    target.status = 'production-deploy'
  })
  return t
}

/** 让某个模板「暂时不在列表里」（同步实体启动时序），返回恢复函数。 */
async function unloadTemplate(templateId: string) {
  let saved: WorkflowDef | undefined
  await store.update((state) => {
    saved = state.workflows.find((w) => w.templateId === templateId)
    state.workflows = state.workflows.filter((w) => w.templateId !== templateId)
  })
  return async () => {
    await store.update((state) => {
      if (!state.workflows.some((w) => w.templateId === templateId)) state.workflows.push(saved!)
    })
  }
}

describe('启动对齐安全（#61）', () => {
  it('模板暂时缺失：票除 needsMapping 外逐字段不变，恰好一条活动；重复运行完全不变', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: reqFlow.templateId })
    const t = await releaseTicket(p.id)
    const before = snapshotOf(await ticket(service, t.id))
    const restore = await unloadTemplate(releaseFlow.templateId)

    const r = await service.alignProjectWorkflows(p.id)
    expect(r).toEqual({ aligned: 0, needsMapping: [t.id], templateMissing: [t.id] })
    const after = await ticket(service, t.id)
    expect(snapshotOf(after)).toEqual(before)
    expect(after.needsMapping).toBe(true)
    const activities = await hostActivities(service, t.id)
    expect(activities).toHaveLength(1)
    expect(activities[0]!.text).toContain(releaseFlow.templateId)
    expect(activities[0]!.text).toContain('已保留原流程快照')
    expect(activities[0]!.text).not.toContain('流程统一')

    // 幂等：第二次既不写活动，也不动票（updatedAt 不变）。
    const beforeSecond = await ticket(service, t.id)
    expect(await service.alignProjectWorkflows(p.id)).toEqual({ aligned: 0, needsMapping: [t.id], templateMissing: [] })
    expect(await ticket(service, t.id)).toEqual(beforeSecond)
    expect(await hostActivities(service, t.id)).toHaveLength(1)

    // 模板恢复后再对齐：票不变，needsMapping 不由对齐自动清除（交给 repairStaleNeedsMapping / 迁移工具）。
    await restore()
    expect(await service.alignProjectWorkflows(p.id)).toEqual({ aligned: 0, needsMapping: [], templateMissing: [] })
    expect(snapshotOf(await ticket(service, t.id))).toEqual(before)
    expect((await ticket(service, t.id)).needsMapping).toBe(true)
    expect(await hostActivities(service, t.id)).toHaveLength(1)
  })

  it('模板恢复后：repairStaleNeedsMapping 可以清掉标记（节点在模板里确实存在）', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: reqFlow.templateId })
    const t = await releaseTicket(p.id)
    const restore = await unloadTemplate(releaseFlow.templateId)
    await service.alignProjectWorkflows(p.id)
    expect((await ticket(service, t.id)).needsMapping).toBe(true)
    await restore()
    expect(await service.repairStaleNeedsMapping()).toEqual({ cleared: 1 })
    expect((await ticket(service, t.id)).needsMapping).toBe(false)
  })

  it('状态不在自身节点内的票（模板存在）→ 对齐后 needsMapping=true，快照不变', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: reqFlow.templateId })
    const t = await releaseTicket(p.id)
    await store.update((state) => {
      // 混合快照：节点是发版流程的，状态却是需求流程的节点。
      state.tickets.find((x) => x.id === t.id)!.status = 'qa'
    })
    const before = snapshotOf(await ticket(service, t.id))
    expect((await ticket(service, t.id)).needsMapping).toBe(false)

    const r = await service.alignProjectWorkflows(p.id)
    expect(r.needsMapping).toEqual([t.id])
    expect(r.aligned).toBe(0)
    expect((await ticket(service, t.id)).needsMapping).toBe(true)
    expect(snapshotOf(await ticket(service, t.id))).toEqual(before)
  })

  it('alignAllProjects：模板列表为空 → 不抛错、不改任何票、不写活动', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: reqFlow.templateId })
    const noFlow = await service.createTicket({ projectId: p.id, title: 'x' })
    const release = await releaseTicket(p.id)
    await store.update((state) => {
      state.tickets.find((x) => x.id === noFlow.id)!.workflowId = undefined as unknown as string
      state.workflows = []
    })
    const before = (await service.read()).state.tickets
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const r = await service.alignAllProjects()
    expect(r).toEqual([])
    expect((await service.read()).state.tickets).toEqual(before)
    expect(await hostActivities(service, release.id)).toHaveLength(0)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('模板列表为空'))
  })

  it('alignAllProjects：模板暂时缺失时经启动入口对齐同样不改写；日志带模板 id 列表', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: reqFlow.templateId })
    const t = await releaseTicket(p.id)
    const before = snapshotOf(await ticket(service, t.id))
    const restore = await unloadTemplate(releaseFlow.templateId)
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})

    const r = await service.alignAllProjects()
    expect(r.find((x) => x.projectId === p.id)).toMatchObject({ aligned: 0, needsMapping: [t.id], templateMissing: [t.id] })
    expect(snapshotOf(await ticket(service, t.id))).toEqual(before)
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`模板 [${reqFlow.templateId}]`))
    await restore()
  })

  it('旧用例 A / B 保持不变：没有 workflowId 的票、模板还在但没快照的票 → 仍按项目默认流程补写快照', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: reqFlow.templateId })
    const a = await service.createTicket({ projectId: p.id, title: '最老的无流程票' })
    const b = await service.createTicket({ projectId: p.id, title: '有流程没快照' })
    await store.update((state) => {
      const ta = state.tickets.find((x) => x.id === a.id)!
      ta.workflowId = undefined as unknown as string
      ta.workflowSteps = undefined as unknown as Ticket['workflowSteps']
      const tb = state.tickets.find((x) => x.id === b.id)!
      tb.workflowId = releaseFlow.templateId
      tb.workflowSteps = undefined as unknown as Ticket['workflowSteps']
    })

    const r = await service.alignProjectWorkflows(p.id)
    expect(r.aligned).toBe(2)
    expect(r.templateMissing).toEqual([])
    const ta = await ticket(service, a.id)
    expect(ta.workflowId).toBe(reqFlow.templateId)
    expect(ta.workflowSteps!.map((s) => s.id)).toEqual(['dev', 'qa'])
    const tb = await ticket(service, b.id)
    // 既有行为：补的是项目默认流程的快照（没有快照可丢，不属于 #61 的保护范围）。
    expect(tb.workflowId).toBe(reqFlow.templateId)
    expect(tb.workflowSteps!.map((s) => s.id)).toEqual(['dev', 'qa'])
    expect((await hostActivities(service, b.id))[0]!.text).toContain('补写快照')
  })
})
