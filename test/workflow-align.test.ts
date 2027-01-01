// 项目多流程（#18，M17「一个项目一个流程」已被推翻）：建票可以选项目登记过的流程；
// 启动对齐只处理「流程缺失 / 节点不存在」的票，不再把所有票对齐到项目默认流程。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'

const flowA: WorkflowDef = {
  templateId: 't-a',
  name: 'A 流程',
  version: '1',
  steps: [
    { id: 'spec', title: '需求' },
    { id: 'ship', title: '交付' },
  ],
  edges: [{ from: 'spec', to: 'ship' }],
}

const flowB: WorkflowDef = {
  templateId: 't-b',
  name: 'B 流程',
  version: '1',
  steps: [{ id: 'b-only', title: 'B 专属节点' }],
  edges: [],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let clock: number

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-align-'))
  clock = 1_000
  store = createStore(root)
  service = new WorkbenchService(store, () => clock++)
  await service.importWorkflow(flowA)
  await service.importWorkflow(flowB)
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('项目多流程与启动对齐', () => {
  it('#161 建项目不传模板 → 默认零模板（不再自动取第一个模板 / 内置模板）；显式传的 id 原样存（模板可能晚于项目导入）', async () => {
    const p = await service.createProject({ name: 'P' })
    expect(p.defaultWorkflowId).toBeUndefined()
    expect(p.workflowIds).toBeUndefined()
    const p2 = await service.createProject({ name: 'P2', defaultWorkflowId: 'no-such-yet' })
    expect(p2.defaultWorkflowId).toBe('no-such-yet')
  })

  it('建票选流程：登记过的流程可以建；没登记的返回 workflow_not_registered；不存在的模板仍是 workflow_not_found；不传用默认', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-a' })
    const ok = await service.createTicket({ projectId: p.id, title: 'x', workflowId: 't-a' })
    expect(ok.workflowId).toBe('t-a')
    await expect(service.createTicket({ projectId: p.id, title: 'x', workflowId: 't-b' })).rejects.toMatchObject({ code: 'workflow_not_registered' })
    await expect(service.createTicket({ projectId: p.id, title: 'x', workflowId: 'no-such' })).rejects.toMatchObject({ code: 'workflow_not_found' })
    // 不传 workflowId 永远跟项目走。
    const implicit = await service.createTicket({ projectId: p.id, title: 'y' })
    expect(implicit.workflowId).toBe('t-a')
    // 登记之后就能建了：票带自己的流程快照。
    await service.setProjectWorkflows({ projectId: p.id, workflowIds: ['t-a', 't-b'] })
    const registered = await service.createTicket({ projectId: p.id, title: 'z', workflowId: 't-b' })
    expect(registered.workflowId).toBe('t-b')
    expect(registered.workflowSteps.map((s) => s.id)).toEqual(['b-only'])
    const { state } = await service.read()
    expect(state.projects.find((x) => x.id === p.id)!.workflowIds).toEqual(['t-a', 't-b'])
  })

  it('老项目没有默认模板：第一次建票补上，之后固定', async () => {
    const p = await service.createProject({ name: 'P' })
    await store.update((state) => {
      state.projects.find((x) => x.id === p.id)!.defaultWorkflowId = undefined
    })
    const t = await service.createTicket({ projectId: p.id, title: 'x' })
    expect(t.workflowId).toBe('t-a')
    const { state } = await service.read()
    expect(state.projects.find((x) => x.id === p.id)!.defaultWorkflowId).toBe('t-a')
  })

  it('#161 alignAllProjects：没有 defaultWorkflowId 且没有登记流程的项目保持待初始化（不再补第一个模板）', async () => {
    const p = await service.createProject({ name: 'P' })
    await store.update((state) => {
      state.projects.find((x) => x.id === p.id)!.defaultWorkflowId = undefined
    })
    await service.alignAllProjects()
    const { state } = await service.read()
    expect(state.projects.find((x) => x.id === p.id)!.defaultWorkflowId).toBeUndefined()
    expect(state.projects.find((x) => x.id === p.id)!.workflowIds).toBeUndefined()
  })

  it('内置模板升级：未改过的模板覆盖并刷新活跃票快照；用户改过的不覆盖', async () => {
    // t-a 已由 beforeEach 导入（version 1、revision 缺省 = 未被用户改过）。
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-a' })
    const t = await service.createTicket({ projectId: p.id, title: 'x' })
    const v2: WorkflowDef = {
      ...flowA,
      version: '2',
      steps: [...flowA.steps, { id: 'verify', title: '验收' }],
      edges: [...flowA.edges, { from: 'ship', to: 'verify' }],
    }
    await service.seedBuiltinTemplates([v2])
    let state = (await service.read()).state
    expect(state.workflows.find((w) => w.templateId === 't-a')).toMatchObject({ version: '2' })
    expect(state.tickets.find((x) => x.id === t.id)!.workflowSteps.map((s) => s.id)).toContain('verify')
    expect(state.activities.some((a) => a.ticketId === t.id && a.text.includes('流程模板更新'))).toBe(false)
    expect(state.activities.some((a) => (
      a.projectId === p.id
      && a.type === 'workflow'
      && a.text.includes('流程模板更新')
    ))).toBe(true)

    // 用户改过（revision > 1）的模板不被内置升级覆盖。
    await store.update((s) => {
      const w = s.workflows.find((x) => x.templateId === 't-a')!
      w.revision = 2
      w.version = '2'
    })
    const v3: WorkflowDef = { ...v2, version: '3', steps: [...v2.steps, { id: 'extra', title: '多余' }] }
    await service.seedBuiltinTemplates([v3])
    state = (await service.read()).state
    expect(state.workflows.find((w) => w.templateId === 't-a')!.version).toBe('2')
  })

  it('流程升级只写项目级系统记录；旧任务迁移评论会搬走并去重，重复启动不更新票', async () => {
    const standard = JSON.parse(
      await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8'),
    ) as WorkflowDef
    await service.seedBuiltinTemplates([standard])
    const project = await service.createProject({ name: '系统记录测试', defaultWorkflowId: 'software-dev-standard' })
    const ticket = await service.createTicket({ projectId: project.id, title: '旧任务' })
    const legacyText = '流程 v7.2 迁移：测试旧噪音'
    await store.update((state) => {
      state.activities.push(
        { id: 'legacy-a', ticketId: ticket.id, type: 'comment', actor: 'host', text: legacyText, at: 10 },
        { id: 'legacy-b', ticketId: ticket.id, type: 'comment', actor: 'host', text: legacyText, at: 20 },
      )
    })

    await service.seedBuiltinTemplates([])
    let state = (await service.read()).state
    expect(state.activities.some((activity) => (
      activity.ticketId === ticket.id && activity.text === legacyText
    ))).toBe(false)
    expect(state.activities.filter((activity) => (
      activity.projectId === project.id
      && activity.type === 'workflow'
      && activity.text === legacyText
    ))).toHaveLength(1)

    const updatedAt = state.tickets.find((item) => item.id === ticket.id)!.updatedAt
    const workflowAuditCount = state.activities.filter((activity) => (
      activity.projectId === project.id && activity.type === 'workflow'
    )).length
    await service.seedBuiltinTemplates([standard])
    state = (await service.read()).state
    expect(state.tickets.find((item) => item.id === ticket.id)!.updatedAt).toBe(updatedAt)
    expect(state.activities.filter((activity) => (
      activity.projectId === project.id && activity.type === 'workflow'
    ))).toHaveLength(workflowAuditCount)
  })

  it('旧 merge-revert 票会补恢复边，清除无问题 waiting_human 并重新进入宿主工作项', async () => {
    const standard = JSON.parse(
      await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8'),
    ) as WorkflowDef
    await service.seedBuiltinTemplates([standard])
    const project = await service.createProject({ name: '恢复票测试', defaultWorkflowId: 'software-dev-standard' })
    const ticket = await service.createTicket({ projectId: project.id, title: '历史恢复票' })
    await store.update((state) => {
      const current = state.tickets.find((item) => item.id === ticket.id)!
      current.status = 'merge-revert'
      current.workflowVersion = '7.1'
      current.workflowEdges = current.workflowEdges.filter((edge) => !(
        edge.from === 'merge-revert' && edge.to === 'staging-deploy'
      ))
      current.waitReason = 'waiting_human'
      current.executionState = 'waiting_human'
      delete current.openQuestions
      state.inbox = (state.inbox ?? []).filter((event) => event.ticketId !== ticket.id || event.type === 'agent_message')
      state.activities.push({
        id: 'host-auto-to-revert',
        ticketId: ticket.id,
        type: 'transition',
        from: 'staging-deploy',
        to: 'merge-revert',
        actor: 'host',
        text: 'staging-deploy → merge-revert：当前轮未通过，等待宿主打回',
        at: clock + 100,
      })
    })

    await service.seedBuiltinTemplates([])
    let state = (await service.read()).state
    let saved = state.tickets.find((item) => item.id === ticket.id)!
    expect(saved.status).toBe('merge-revert')
    expect(saved.workflowEdges.some((edge) => (
      edge.from === 'merge-revert' && edge.to === 'staging-deploy'
    ))).toBe(true)
    expect(state.activities.some((activity) => (
      activity.ticketId === ticket.id && activity.text.includes('恢复路线修复')
    ))).toBe(false)
    expect(state.activities.some((activity) => (
      activity.projectId === project.id
      && activity.type === 'workflow'
      && activity.text.includes('恢复路线修复')
    ))).toBe(true)

    await service.syncWorkObligations({ now: clock + 1000 })
    state = (await service.read()).state
    saved = state.tickets.find((item) => item.id === ticket.id)!
    expect(saved.waitReason).toBeUndefined()
    expect(state.obligations?.some((item) => (
      item.ticketId === ticket.id
      && item.nodeId === 'merge-revert'
      && (item.state === 'pending' || item.state === 'leased')
    ))).toBe(true)
    expect(await service.legalTargets(ticket.id)).toEqual(expect.arrayContaining(['blocked', 'staging-deploy']))
  })

  it('标准流程被用户改过：升级 v5、保留自定义节点和边，已合并票保持旧快照', async () => {
    const edited: WorkflowDef = {
      templateId: 'software-dev-standard',
      name: '标准软件开发流程',
      version: '4.0',
      revision: 20,
      steps: [
        { id: 'code-review', title: '代码审查', gate: true },
        { id: 'merge', title: '代码合并' },
        { id: 'qa-testing', title: '功能测试', gate: true },
        { id: 'staging-deploy', title: '预发布部署', x: 100, y: 10 },
        { id: 'production-deploy', title: '上线部署', x: 400, y: 10 },
        { id: 'custom-review', title: '自定义安全审查', assigneeRole: 'tester', x: 700, y: 10 },
      ],
      edges: [
        { from: 'code-review', to: 'merge', id: 'code-review-merge' },
        { from: 'merge', to: 'qa-testing', id: 'merge-qa-testing' },
        { from: 'qa-testing', to: 'staging-deploy', id: 'qa-testing-staging-deploy' },
        { from: 'staging-deploy', to: 'production-deploy', id: 'staging-deploy-production-deploy' },
        { from: 'staging-deploy', to: 'blocked', id: 'staging-deploy-blocked' },
        { from: 'merge', to: 'custom-review', id: 'merge-custom' },
        { from: 'custom-review', to: 'qa-testing', id: 'custom-qa' },
        { from: 'production-deploy', to: 'custom-review', id: 'production-custom' },
      ],
    }
    // 老档里用户改过的标准流程（revision 20）：直接进 store——revision 是 store 管的字段，导入入口不认。
    await store.update((state) => {
      state.workflows.push(edited)
    })
    const p = await service.createProject({ name: '标准', defaultWorkflowId: 'software-dev-standard' })
    const t = await service.createTicket({ projectId: p.id, title: '标准票' })
    const merged = await service.createTicket({ projectId: p.id, title: '已经合并的旧票' })
    await store.update((state) => {
      const old = state.tickets.find((x) => x.id === merged.id)!
      old.status = 'qa-testing'
      old.mergedAt = 900
      old.mergedRev = 'deadbeef'
      old.workflowSteps.push({
        id: 'merge-revert',
        title: '撤销合并',
        description: '旧版：失败后一律撤销合并',
        action: '旧版动作',
        agentPrompt: '旧版提示：完成后只能进入 blocked',
        x: 880,
        y: 360,
      })
    })
    const next = JSON.parse(
      await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8'),
    ) as WorkflowDef
    await service.seedBuiltinTemplates([next])
    const state = (await service.read()).state
    const w = state.workflows.find((x) => x.templateId === 'software-dev-standard')!
    expect(w.version).toBe('7.2')
    expect(w.revision).toBe(21)
    expect(w.steps.map((s) => s.id)).toEqual([
      'code-review',
      'qa-testing',
      'user-acceptance',
      'merge',
      'staging-deploy',
      'staging-regression',
      'merge-revert',
      'release-plan',
      'release-approval',
      'production-deploy',
      'production-smoke',
      'release-rollback',
      'custom-review',
    ])
    expect(w.steps.some((s) => s.id === 'preview-deploy')).toBe(false)
    // 自定义节点标题里虽然有“安全审查”，但 ID 不是历史遗留节点，不能据此改门禁或重连边。
    expect(w.edges.some((e) => e.from === 'code-review' && e.to === 'custom-review')).toBe(false)
    expect(w.edges.some((e) => e.from === 'custom-review' && e.to === 'qa-testing')).toBe(true)
    expect(w.edges.some((e) => e.from === 'custom-review' && e.to === 'code-review' && e.kind === 'reject')).toBe(false)
    expect(w.edges.some((e) => e.from === 'code-review' && e.to === 'qa-testing')).toBe(true)
    expect(w.edges.some((e) => e.from === 'staging-regression' && e.to === 'merge-revert' && e.kind === 'reject')).toBe(true)
    expect(w.edges.some((e) => e.from === 'production-smoke' && e.to === 'release-rollback' && e.kind === 'reject')).toBe(true)
    expect(w.edges.some((e) => e.from === 'merge-revert' && e.to === 'staging-deploy')).toBe(true)
    expect(w.edges.some((e) => e.from === 'release-rollback' && e.to === 'release-plan')).toBe(true)
    expect(w.edges.some((e) => e.from === 'user-acceptance' && e.to === 'merge')).toBe(true)
    expect(w.edges.some((e) => e.from === 'merge' && e.to === 'qa-testing')).toBe(false)
    expect(w.edges.some((e) => e.from === 'production-deploy' && e.to === 'custom-review')).toBe(true)
    expect(w.steps.find((s) => s.id === 'custom-review')).toMatchObject({ assigneeRole: 'tester' })
    expect(w.steps.find((s) => s.id === 'custom-review')?.gate).toBeUndefined()
    expect(w.steps.find((s) => s.id === 'user-acceptance')).toMatchObject({ approvalBy: 'user', requiresPreview: true })
    expect(w.steps.find((s) => s.id === 'merge')).toMatchObject({ requiresAcceptedCommit: true })
    expect(w.steps.find((s) => s.id === 'release-approval')).toMatchObject({ approvalKind: 'release' })
    expect(w.steps.find((s) => s.id === 'production-deploy')).toMatchObject({ requiresReleaseApproval: true })
    expect(w.steps.find((s) => s.id === 'user-acceptance')!.x!).toBeLessThan(w.steps.find((s) => s.id === 'merge')!.x!)
    const migrated = state.tickets.find((x) => x.id === t.id)!
    expect(migrated.workflowVersion).toBe('7.2')
    expect(migrated.workflowSteps.map((s) => s.id)).toContain('user-acceptance')
    expect(migrated.workflowSteps.map((s) => s.id)).not.toContain('preview-deploy')
    const preserved = state.tickets.find((x) => x.id === merged.id)!
    expect(preserved.workflowVersion).toBe('4.0')
    expect(preserved.mergedAt).toBe(900)
    // 旧主链和验收语义不重放，但必须增量得到合并后的恢复能力。
    expect(preserved.workflowSteps.map((s) => s.id)).toEqual(
      expect.arrayContaining(['staging-deploy', 'merge-revert', 'production-deploy', 'release-rollback']),
    )
    expect(preserved.workflowEdges.some((e) => e.from === 'staging-deploy' && e.to === 'merge-revert' && e.kind === 'reject')).toBe(true)
    expect(preserved.workflowEdges.some((e) => e.from === 'production-deploy' && e.to === 'release-rollback' && e.kind === 'reject')).toBe(true)
    expect(preserved.workflowEdges.some((e) => e.from === 'staging-deploy' && e.to === 'blocked')).toBe(false)
    expect(preserved.workflowEdges.some((e) => e.from === 'merge-revert' && e.to === 'staging-deploy')).toBe(true)
    expect(preserved.workflowEdges.some((e) => e.from === 'release-rollback' && e.to === 'staging-deploy')).toBe(true)
    expect(preserved.workflowSteps.find((s) => s.id === 'merge-revert')).toMatchObject({
      title: '撤销合并',
      x: 880,
      y: 360,
    })
    expect(preserved.workflowSteps.find((s) => s.id === 'merge-revert')?.description).toContain('先核实是否需要撤销')
    expect(preserved.workflowSteps.find((s) => s.id === 'merge-revert')?.agentPrompt).not.toContain('完成后进入 blocked')
  })

  it('标准流程解除 blocked 后可以回到预发布重验，不会再次被困在 merge-revert', async () => {
    const standard = JSON.parse(
      await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8'),
    ) as WorkflowDef
    await service.seedBuiltinTemplates([standard])
    const project = await service.createProject({ name: '恢复验证', defaultWorkflowId: 'software-dev-standard' })
    const ticket = await service.createTicket({ projectId: project.id, title: '恢复验证票' })
    await store.update((state) => {
      const current = state.tickets.find((item) => item.id === ticket.id)!
      current.status = 'merge-revert'
      current.mergedAt = 100
      current.mergedRev = 'abc123'
    })

    const blocked = await service.moveTicket({ ticketId: ticket.id, to: 'blocked', actor: 'main', reason: '等待恢复判定', blockedReport: { where: '测试阻塞', tried: [{ attempt: '已有尝试', outcome: '未能解决' }], why: '测试原因', whatYouMustDo: '请处理' } })
    expect(blocked.ticket.blockedFrom).toBe('merge-revert')
    const recovered = await service.moveTicket({ ticketId: ticket.id, to: 'merge-revert', actor: 'main' })
    expect(recovered.ticket.blockedFrom).toBeUndefined()
    const redeployed = await service.moveTicket({
      ticketId: ticket.id,
      to: 'staging-deploy',
      actor: 'main',
      reason: '证据确认无需撤销，重新部署回归',
    })
    expect(redeployed.ticket.status).toBe('staging-deploy')
  })

  it('回滚后进入发布计划会作废旧计划与审批，必须重新生成后才能继续', async () => {
    const standard = JSON.parse(
      await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8'),
    ) as WorkflowDef
    await service.seedBuiltinTemplates([standard])
    const project = await service.createProject({ name: '回滚重发', defaultWorkflowId: 'software-dev-standard' })
    const ticket = await service.createTicket({ projectId: project.id, title: '回滚重发票' })
    await store.update((state) => {
      const current = state.tickets.find((item) => item.id === ticket.id)!
      current.status = 'release-rollback'
      current.mergedRev = 'fixed-commit'
      current.release = {
        plan: {
          id: 'old-plan',
          commit: 'broken-commit',
          stagingRegressionId: 'old-regression',
          createdAt: 1,
          hash: 'old-hash',
          targets: [],
        },
        approval: {
          planId: 'old-plan',
          planHash: 'old-hash',
          decision: 'approved',
          decidedBy: 'user',
          decidedAt: 2,
        },
        execution: {
          planId: 'old-plan',
          planHash: 'old-hash',
          status: 'failed',
          startedAt: 3,
          targets: [],
        },
        rollback: {
          id: 'rollback-1',
          planId: 'old-plan',
          planHash: 'old-hash',
          reason: '正式验证失败',
          status: 'rolled_back',
          startedAt: 4,
          completedAt: 5,
          targets: [],
        },
      }
    })

    const moved = await service.moveTicket({ ticketId: ticket.id, to: 'release-plan', actor: 'main' })
    expect(moved.ticket.status).toBe('release-plan')
    expect(moved.ticket.release?.plan).toBeUndefined()
    expect(moved.ticket.release?.approval).toBeUndefined()
    expect(moved.ticket.release?.execution).toBeUndefined()
    expect(moved.ticket.release?.rollback).toMatchObject({ id: 'rollback-1', status: 'rolled_back' })
    await expect(
      service.moveTicket({ ticketId: ticket.id, to: 'release-approval', actor: 'main' }),
    ).rejects.toMatchObject({ code: 'release_plan_missing' })
  })

  it('alignProjectWorkflows：流程还在的票不再被改写（项目多流程）；归档票不动', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-a' })
    const t = await service.createTicket({ projectId: p.id, title: 'x' })
    const archived = await service.createTicket({ projectId: p.id, title: '归档的' })
    await service.setTicketArchived(archived.id, true)
    // 模拟历史数据：这两张票用的是 B 模板（停在 B 自己的节点上）。
    await store.update((state) => {
      for (const id of [t.id, archived.id]) {
        const target = state.tickets.find((x) => x.id === id)!
        target.workflowId = 't-b'
        target.workflowSteps = structuredClone(flowB.steps)
        target.workflowEdges = structuredClone(flowB.edges)
        target.status = 'b-only'
      }
    })

    const r = await service.alignProjectWorkflows(p.id)
    expect(r.aligned).toBe(0)
    expect(r.needsMapping).toEqual([])
    const { state } = await service.read()
    const fixed = state.tickets.find((x) => x.id === t.id)!
    // 票停在登记过的另一套流程上：快照、节点、状态都不动。
    expect(fixed.workflowId).toBe('t-b')
    expect(fixed.workflowSteps.map((s) => s.id)).toEqual(['b-only'])
    expect(fixed.status).toBe('b-only')
    expect(fixed.needsMapping).toBe(false)
    const kept = state.tickets.find((x) => x.id === archived.id)!
    expect(kept.workflowId).toBe('t-b') // 归档票是历史快照，不动
    // 幂等：第二次没有可对齐的票。
    expect((await service.alignProjectWorkflows(p.id)).aligned).toBe(0)
  })

  it('alignProjectWorkflows（#61）：模板暂时找不到、票有快照 → 不重写、只标待映射；幂等', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-a' })
    const t = await service.createTicket({ projectId: p.id, title: 'x' })
    await store.update((state) => {
      const target = state.tickets.find((x) => x.id === t.id)!
      target.workflowId = 't-gone'
      target.workflowSteps = structuredClone(flowB.steps)
      target.workflowEdges = structuredClone(flowB.edges)
      target.status = 'b-only'
    })

    const r = await service.alignProjectWorkflows(p.id)
    expect(r).toEqual({ aligned: 0, needsMapping: [t.id], templateMissing: [t.id] })
    const { state } = await service.read()
    const fixed = state.tickets.find((x) => x.id === t.id)!
    // 模板此刻不在列表里 ≠ 模板被删：快照原样保留，绝不按默认流程重写。
    expect(fixed.workflowId).toBe('t-gone')
    expect(fixed.workflowSteps.map((s) => s.id)).toEqual(['b-only'])
    expect(fixed.legacyStepLabels).toBeUndefined()
    expect(fixed.status).toBe('b-only')
    expect(fixed.needsMapping).toBe(true)
    expect(state.activities.filter((a) => a.ticketId === t.id && a.text.includes('已保留原流程快照'))).toHaveLength(1)
    expect(state.activities.some((a) => a.ticketId === t.id && a.text.includes('流程统一'))).toBe(false)
    // 幂等：第二次不再写活动、不再计入本次变更。
    expect(await service.alignProjectWorkflows(p.id)).toEqual({ aligned: 0, needsMapping: [t.id], templateMissing: [] })
  })

  it('启动迁移删除废弃的 reverseRules / reverseLabel，真实打回仍只依赖 kind=reject 边', async () => {
    const legacy = {
      ...flowA,
      edges: [{ ...flowA.edges[0], reverseRules: '旧的反向规则', reverseLabel: '旧反向标签' }],
    } as unknown as WorkflowDef
    // 老档里带废弃字段的模板：显式覆盖导入（importWorkflow 默认拒绝撞 id）。
    await service.importWorkflow(legacy, { overwrite: true })
    const project = await service.createProject({ name: '清理反向规则', defaultWorkflowId: 't-a' })
    await service.createTicket({ projectId: project.id, title: '旧流程票' })
    await service.seedBuiltinTemplates([flowA])
    const state = (await service.read()).state
    const workflowEdge = state.workflows.find((w) => w.templateId === 't-a')!.edges[0] as unknown as Record<string, unknown>
    const ticketEdge = state.tickets.find((t) => t.projectId === project.id)!.workflowEdges[0] as unknown as Record<string, unknown>
    expect(workflowEdge).not.toHaveProperty('reverseRules')
    expect(workflowEdge).not.toHaveProperty('reverseLabel')
    expect(ticketEdge).not.toHaveProperty('reverseRules')
    expect(ticketEdge).not.toHaveProperty('reverseLabel')
  })

  it('alignProjectWorkflows：流程还在但当前节点不存在 → 只标待映射，不改写快照', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-a' })
    const t = await service.createTicket({ projectId: p.id, title: 'x' })
    await store.update((state) => {
      const target = state.tickets.find((x) => x.id === t.id)!
      target.workflowId = 't-b'
      target.workflowSteps = structuredClone(flowB.steps)
      target.workflowEdges = structuredClone(flowB.edges)
      target.status = 'spec' // B 模板和票快照里都没有这个节点
    })
    const r = await service.alignProjectWorkflows(p.id)
    expect(r).toMatchObject({ aligned: 0, needsMapping: [t.id] })
    const { state } = await service.read()
    expect(state.tickets.find((x) => x.id === t.id)).toMatchObject({ workflowId: 't-b', status: 'spec', needsMapping: true })
  })

  it('alignAllProjects：只处理未归档的项目', async () => {
    const live = await service.createProject({ name: 'live', defaultWorkflowId: 't-a' })
    const gone = await service.createProject({ name: 'gone', defaultWorkflowId: 't-a' })
    await service.setProjectArchived(gone.id, true)
    await store.update((state) => {
      for (const id of [live.id, gone.id]) {
        const target = state.projects.find((x) => x.id === id)!
        target.defaultWorkflowId = 't-b' // 项目换了模板，票还在旧快照上
      }
      for (const t of state.tickets) {
        if (t.projectId === live.id || t.projectId === gone.id) t.workflowId = 't-a'
      }
    })
    // live 项目没有票，gone 也不处理：返回长度 = 未归档项目数（1），aligned 0。
    const r = await service.alignAllProjects()
    expect(r).toHaveLength(1)
    expect(r[0]).toMatchObject({ projectId: live.id, aligned: 0 })
  })

  it('alignProjectWorkflows：已对齐但没留旧节点名的票，从「流程统一」活动里补回旧节点名', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-a' })
    const t = await service.createTicket({ projectId: p.id, title: 'x' })
    await store.update((state) => {
      const target = state.tickets.find((x) => x.id === t.id)!
      target.nodeSessions = { 'b-only': { agentName: 'a', sessionId: 's', startedAt: 1, round: 1, finishedAt: 2 } }
      state.activities.push({ id: 'act-1', ticketId: t.id, type: 'comment', actor: 'host', text: '流程统一：按项目默认模板「A 流程」重写快照（原 t-b）', at: 1 })
    })
    const r = await service.alignProjectWorkflows(p.id)
    expect(r.aligned).toBe(0)
    const { state } = await service.read()
    expect(state.tickets.find((x) => x.id === t.id)!.legacyStepLabels).toEqual({ 'b-only': 'B 专属节点' })
  })

  it('alignProjectWorkflows：票有流程但没快照时文案按原因分支（不写「流程已不存在」）', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-a' })
    const t = await service.createTicket({ projectId: p.id, title: 'x' })
    await store.update((state) => {
      const target = state.tickets.find((x) => x.id === t.id)!
      target.workflowId = 't-b'
      target.workflowSteps = []
      target.workflowEdges = []
      target.status = 'b-only'
    })
    const r = await service.alignProjectWorkflows(p.id)
    expect(r.aligned).toBe(1)
    const { state } = await service.read()
    const text = state.activities.filter((a) => a.ticketId === t.id).map((a) => a.text).join('\n')
    expect(text).toContain('票没有流程快照（流程「B 流程」仍在）')
    expect(text).toContain('补写快照')
    expect(text).not.toContain('已不存在')
  })

  it('#161 alignAllProjects：没有可用流程的项目保持待初始化（不报错、不自动写 default）；其它项目照常对齐', async () => {
    const bad = await service.createProject({ name: '未初始化项目', defaultWorkflowId: 't-gone' })
    const good = await service.createProject({ name: '好项目', defaultWorkflowId: 't-a' })
    const t = await service.createTicket({ projectId: good.id, title: 'x' })
    await store.update((state) => {
      state.tickets.find((x) => x.id === t.id)!.workflowId = 't-gone'
    })

    const r = await service.alignAllProjects()
    const badResult = r.find((x) => x.projectId === bad.id)!
    const goodResult = r.find((x) => x.projectId === good.id)!
    // 没有可用流程的项目：跳过（不抛 no_workflow、不写跨作用域 default），保持待初始化。
    expect(badResult).toMatchObject({ aligned: 0, needsMapping: [] })
    expect(badResult.error).toBeUndefined()
    expect(goodResult).toMatchObject({ aligned: 0, needsMapping: [t.id] })
    expect(goodResult.error).toBeUndefined()
    // 好项目的票指向暂时找不到的模板：#61 起只标待映射，不改写。
    expect((await service.read()).state.tickets.find((x) => x.id === t.id)).toMatchObject({ workflowId: 't-gone', needsMapping: true })
    // 未初始化项目不会被自动塞进任何模板（包括其它项目的 t-a）。
    const projects = (await service.read()).state.projects
    expect(projects.find((p) => p.id === bad.id)?.defaultWorkflowId).toBe('t-gone')
    expect(projects.find((p) => p.id === bad.id)?.workflowIds).toBeUndefined()
    expect(projects.find((p) => p.id === good.id)?.defaultWorkflowId).toBe('t-a')
  })

  it('流程 v7.x 迁移：系统态（阻塞 / 完成 / 取消）的票不标待映射、不改写快照；节点真不存在的票照常标待映射', async () => {
    const edited: WorkflowDef = {
      templateId: 'software-dev-standard',
      name: '标准软件开发流程',
      version: '4.0',
      revision: 20,
      steps: [
        { id: 'code-review', title: '代码审查', gate: true },
        { id: 'merge', title: '代码合并' },
        { id: 'qa-testing', title: '功能测试', gate: true },
        { id: 'staging-deploy', title: '预发布部署' },
      ],
      edges: [
        { from: 'code-review', to: 'merge' },
        { from: 'merge', to: 'qa-testing' },
        { from: 'qa-testing', to: 'staging-deploy' },
      ],
    }
    // 老档里用户改过的标准流程（revision 20）：不会被内置升级覆盖，只会走 v7 迁移。
    await store.update((state) => {
      state.workflows.push(edited)
    })
    const p = await service.createProject({ name: '迁移', defaultWorkflowId: 'software-dev-standard' })
    const blocked = await service.createTicket({ projectId: p.id, title: '阻塞票' })
    const done = await service.createTicket({ projectId: p.id, title: '完成票' })
    const cancelled = await service.createTicket({ projectId: p.id, title: '取消票' })
    const stale = await service.createTicket({ projectId: p.id, title: '节点已不存在的票' })
    await store.update((state) => {
      const statuses: Array<[string, string]> = [
        [blocked.id, 'blocked'],
        [done.id, 'done'],
        [cancelled.id, 'cancelled'],
        [stale.id, 'ghost-node'],
      ]
      for (const [id, status] of statuses) state.tickets.find((x) => x.id === id)!.status = status
    })

    const next = JSON.parse(
      await readFile(new URL('../templates/software-dev.json', import.meta.url), 'utf8'),
    ) as WorkflowDef
    await service.seedBuiltinTemplates([next])
    const { state } = await service.read()
    expect(state.workflows.find((w) => w.templateId === 'software-dev-standard')!.version).toBe('7.2')
    for (const id of [blocked.id, done.id, cancelled.id]) {
      const ticket = state.tickets.find((x) => x.id === id)!
      expect(ticket.needsMapping, id).not.toBe(true)
      expect(ticket.workflowVersion, id).toBe('4.0')
      expect(state.activities.some((a) => a.ticketId === id && a.text.includes('等待手工映射')), id).toBe(false)
    }
    // 非系统态、节点真不存在的票照常标待映射。
    expect(state.tickets.find((x) => x.id === stale.id)!.needsMapping).toBe(true)
    expect(state.activities.some((a) => a.ticketId === stale.id && a.text.includes('等待手工映射'))).toBe(true)
  })

  it('alignProjectWorkflows：系统态的票跳过（不标待映射、不重写快照）；非系统态照常', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-a' })
    const blocked = await service.createTicket({ projectId: p.id, title: '阻塞' })
    const done = await service.createTicket({ projectId: p.id, title: '完成' })
    const cancelled = await service.createTicket({ projectId: p.id, title: '取消' })
    const stale = await service.createTicket({ projectId: p.id, title: '节点不存在' })
    await store.update((state) => {
      const statuses: Array<[string, string]> = [
        [blocked.id, 'blocked'],
        [done.id, 'done'],
        [cancelled.id, 'cancelled'],
        [stale.id, 'b-only'],
      ]
      for (const [id, status] of statuses) {
        const target = state.tickets.find((x) => x.id === id)!
        target.workflowId = 't-gone' // 模板缺失：#61 起非系统态票只标待映射，系统态票完全不动
        target.workflowSteps = structuredClone(flowB.steps)
        target.workflowEdges = structuredClone(flowB.edges)
        target.status = status
      }
    })

    const r = await service.alignProjectWorkflows(p.id)
    expect(r).toEqual({ aligned: 0, needsMapping: [stale.id], templateMissing: [stale.id] })
    const { state } = await service.read()
    for (const id of [blocked.id, done.id, cancelled.id]) {
      const ticket = state.tickets.find((x) => x.id === id)!
      expect(ticket.needsMapping, id).not.toBe(true)
      expect(ticket.workflowId, id).toBe('t-gone')
      expect(ticket.workflowSteps.map((s) => s.id), id).toEqual(['b-only'])
    }
    expect(state.tickets.find((x) => x.id === stale.id)).toMatchObject({ workflowId: 't-gone', status: 'b-only', needsMapping: true })
  })

  it('repairStaleNeedsMapping：清掉系统态 / 当前节点仍在模板里的陈旧标记；真待映射的票不动；幂等且不写活动', async () => {
    const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-a' })
    const blocked = await service.createTicket({ projectId: p.id, title: '阻塞' })
    const done = await service.createTicket({ projectId: p.id, title: '完成' })
    const staleOnNode = await service.createTicket({ projectId: p.id, title: '节点还在的票' })
    const real = await service.createTicket({ projectId: p.id, title: '真待映射' })
    await store.update((state) => {
      const statuses: Array<[string, string]> = [
        [blocked.id, 'blocked'],
        [done.id, 'done'],
        [staleOnNode.id, 'spec'], // t-a 模板里仍有 spec：标记是历史遗留
        [real.id, 'ghost-node'],
      ]
      for (const [id, status] of statuses) {
        const target = state.tickets.find((x) => x.id === id)!
        target.status = status
        target.needsMapping = true
      }
    })
    const before = await service.snapshot()
    const beforeStamps = before.state.tickets.map((t) => [t.id, t.updatedAt])
    const beforeActivities = before.state.activities.length

    expect(await service.repairStaleNeedsMapping()).toEqual({ cleared: 3 })
    let state = (await service.read()).state
    expect(state.tickets.find((x) => x.id === blocked.id)!.needsMapping).toBe(false)
    expect(state.tickets.find((x) => x.id === done.id)!.needsMapping).toBe(false)
    expect(state.tickets.find((x) => x.id === staleOnNode.id)!.needsMapping).toBe(false)
    expect(state.tickets.find((x) => x.id === real.id)!.needsMapping).toBe(true)
    expect(state.tickets.map((t) => [t.id, t.updatedAt])).toEqual(beforeStamps)
    expect(state.activities).toHaveLength(beforeActivities)

    // 幂等：没有可清的就不落盘（revision 不变）。
    const revision = (await service.snapshot()).revision
    expect(await service.repairStaleNeedsMapping()).toEqual({ cleared: 0 })
    state = (await service.read()).state
    expect(state.tickets.find((x) => x.id === real.id)!.needsMapping).toBe(true)
    expect((await service.snapshot()).revision).toBe(revision)
  })
})
