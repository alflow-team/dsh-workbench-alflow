// #161 后端：模板作用域 / 迁移 / 建票引导 / 删除 / validator / 运行中编辑。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { inspectWorkflow, autoFixWorkflow } from '../src/domain/workflow-validator'
import type { WorkflowDef } from '../src/domain/types'

const goodFlow: WorkflowDef = {
  templateId: '',
  name: '开发流程',
  version: '1',
  steps: [
    { id: 'spec', title: '需求', isStart: true, assigneeRole: 'product_manager' },
    { id: 'dev', title: '开发', assigneeRole: 'developer' },
    { id: 'accept', title: '验收', approvalBy: 'user', approvalKind: 'acceptance' },
  ],
  edges: [
    { from: 'spec', to: 'dev' },
    { from: 'dev', to: 'accept' },
    { from: 'accept', to: 'done' },
  ],
  completionModes: [{ id: 'done', name: '已完成' }],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-workspace-161-'))
  store = createStore(root)
  service = new WorkbenchService(store)
})
afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('#161 scope / 零模板 / 迁移', () => {
  it('全新 store 不 seed 模板；导入归属调用方作用域，跨作用域编辑被拒', async () => {
    expect((await service.read()).state.workflows).toHaveLength(0)
    const pA = await service.createProject({ name: 'A', workspaceId: 'ws-a' })
    const pB = await service.createProject({ name: 'B', workspaceId: 'ws-b' })
    const imported = await service.importWorkflow(goodFlow, { workspaceId: 'ws-a', strict: true })
    expect(imported.workspaceId).toBe('ws-a')
    const { state } = await service.read()
    expect(state.workflows[0]).toMatchObject({ templateId: imported.templateId, workspaceId: 'ws-a' })
    await expect(service.editWorkflow(imported.templateId, [{ op: 'rename_workflow', name: '改' }], {
      workspaceId: 'ws-b', strict: true,
    })).rejects.toMatchObject({ code: 'workflow_other_workspace' })
    expect((await service.read()).state.workflows[0]!.name).toBe('开发流程')
    await expect(service.importWorkflow({ ...goodFlow, templateId: imported.templateId }, { workspaceId: 'ws-b', overwrite: true }))
      .rejects.toMatchObject({ code: 'workflow_other_workspace' })
    expect(pA.defaultWorkflowId).toBeUndefined()
    expect(pB.defaultWorkflowId).toBeUndefined()
  })

  it('存量全局模板按项目独立兜底作用域复制、改写引用并幂等', async () => {
    // 模拟旧库：全局模板 + 两个无 workspaceId 项目 + 票引用
    const projects = [
      { id: 'p1', name: 'P1', defaultWorkflowId: 'legacy-flow', createdAt: 1, archived: false },
      { id: 'p2', name: 'P2', defaultWorkflowId: 'legacy-flow', createdAt: 1, archived: false },
    ]
    const template = { ...goodFlow, templateId: 'legacy-flow', workspaceId: undefined } as WorkflowDef
    const tickets = [
      { id: 't1', projectId: 'p1', number: 1, title: 'A', status: 'spec', workflowId: 'legacy-flow', workflowSteps: [], workflowEdges: [], version: 1, createdAt: 1, updatedAt: 1 },
      { id: 't2', projectId: 'p2', number: 1, title: 'B', status: 'spec', workflowId: 'legacy-flow', workflowSteps: [], workflowEdges: [], version: 1, createdAt: 1, updatedAt: 1 },
    ]
    await store.update((state) => {
      state.workflows = [template]
      state.projects = projects as never
      state.tickets = tickets as never
    })
    const report = await service.migrateWorkflowWorkspaces()
    expect(report.copies).toHaveLength(2)
    const { state } = await service.read()
    expect(state.workflows).toHaveLength(2)
    expect(new Set(state.workflows.map((w) => w.workspaceId))).toEqual(new Set(['project:p1', 'project:p2']))
    expect(state.workflows.every((w) => !w.builtin)).toBe(true)
    expect(state.projects.find((p) => p.id === 'p1')!.defaultWorkflowId).toBe(state.workflows.find((w) => w.workspaceId === 'project:p1')!.templateId)
    expect(state.projects.find((p) => p.id === 'p2')!.defaultWorkflowId).toBe(state.workflows.find((w) => w.workspaceId === 'project:p2')!.templateId)
    expect(state.tickets.find((t) => t.id === 't1')!.workflowId).toBe(state.projects.find((p) => p.id === 'p1')!.defaultWorkflowId)
    // 幂等
    const second = await service.migrateWorkflowWorkspaces()
    expect(second.changed).toBe(false)
    expect((await service.read()).state.workflows).toHaveLength(2)
  })
})

describe('#161 建票引导 / 删除 / 编辑', () => {
  it('零流程返回 needs_workflow_design（非错误、不建票）；导入登记后以相同入参可建票', async () => {
    const project = await service.createProject({ name: '新项目', workspaceId: 'ws-new' })
    const guidance = await service.createTicketGuidance({ projectId: project.id, title: '做 X', route: { uiDesign: false, devKind: 'backend' } })
    expect(guidance).toMatchObject({ ok: true, created: false, status: 'needs_workflow_design', projectId: project.id, workspaceId: 'ws-new' })
    expect(guidance!.draft).toMatchObject({ title: '做 X' })
    expect(guidance!.nextAction.skill).toBe('alflow-workflow-builder')
    expect((await service.read()).state.tickets).toHaveLength(0)
    const imported = await service.importWorkflow(goodFlow, { workspaceId: 'ws-new', strict: true })
    await service.setProjectWorkflows({ projectId: project.id, workflowIds: [imported.templateId], defaultWorkflowId: imported.templateId })
    expect(await service.createTicketGuidance({ projectId: project.id, title: '做 X' })).toBeUndefined()
    const ticket = await service.createTicket({ projectId: project.id, title: '做 X', requireRoute: true, route: { uiDesign: false, devKind: 'backend' } })
    expect(ticket.workflowId).toBe(imported.templateId)
    expect(ticket.status).toBe('spec')
  })

  it('删除模板：被引用拒绝；无引用删除并释放；跨工作区拒绝', async () => {
    const p = await service.createProject({ name: 'P', workspaceId: 'ws-a' })
    const imported = await service.importWorkflow(goodFlow, { workspaceId: 'ws-a', strict: true })
    await service.setProjectWorkflows({ projectId: p.id, workflowIds: [imported.templateId], defaultWorkflowId: imported.templateId })
    await expect(service.deleteWorkflow(imported.templateId, { workspaceId: 'ws-a' })).rejects.toMatchObject({ code: 'workflow_in_use' })
    const free = await service.importWorkflow({ ...goodFlow, name: '备用' }, { workspaceId: 'ws-a', strict: true })
    await expect(service.deleteWorkflow(free.templateId, { workspaceId: 'ws-b' })).rejects.toMatchObject({ code: 'workflow_other_workspace' })
    const deleted = await service.deleteWorkflow(free.templateId, { workspaceId: 'ws-a', actor: 'main' })
    expect(deleted.deleted).toBe(true)
    expect((await service.read()).state.workflows.some((w) => w.templateId === free.templateId)).toBe(false)
  })

  it('编辑乐观锁 + 删除普通节点自动映射 + 受保护节点拒绝', async () => {
    const imported = await service.importWorkflow(goodFlow, { workspaceId: 'ws-a', strict: true })
    const p = await service.createProject({ name: 'P', workspaceId: 'ws-a', defaultWorkflowId: imported.templateId })
    await service.setProjectWorkflows({ projectId: p.id, workflowIds: [imported.templateId], defaultWorkflowId: imported.templateId })
    const ticket = await service.createTicket({ projectId: p.id, title: 'X' })
    await expect(service.editWorkflow(imported.templateId, [{ op: 'rename_workflow', name: 'v2' }], {
      expectedRevision: 99, workspaceId: 'ws-a', strict: true,
    })).rejects.toMatchObject({ code: 'workflow_revision_conflict' })
    // 删除普通节点 dev（票不在 dev 上，但仍应刷新/无需 force）
    const r = await service.editWorkflow(imported.templateId, [
      { op: 'remove_step', step_id: 'dev' },
      { op: 'add_edge', from: 'spec', to: 'accept' },
    ], {
      workspaceId: 'ws-a', strict: true,
    })
    expect(r.workflow.steps.some((s) => s.id === 'dev')).toBe(false)
    // 把票放到验收节点后删除受保护节点 → 拒绝且零写入
    await store.update((state) => {
      const current = state.tickets.find((t) => t.id === ticket.id)!
      current.status = 'accept'
    })
    await expect(service.editWorkflow(imported.templateId, [{ op: 'remove_step', step_id: 'accept' }], {
      workspaceId: 'ws-a', strict: true,
    })).rejects.toMatchObject({ code: 'protected_node_in_use' })
    expect((await service.read()).state.workflows[0]!.steps.some((s) => s.id === 'accept')).toBe(true)
  })
})

describe('#161 validator', () => {
  it('正常样例通过；孤立 / 悬空 / 缺角色 / 缺完成方式 / 假 gate / 冗余 / 过度用户确认被拒并可定位', () => {
    const good = inspectWorkflow(goodFlow, { mode: 'create' })
    expect(good.ok).toBe(true)
    const bad: WorkflowDef = {
      templateId: '', name: '坏流程', version: '1',
      steps: [
        { id: 'start', title: '开始', isStart: true },
        { id: 'gate', title: '假门禁', gate: true, assigneeRole: 'developer' },
        { id: 'orphan', title: '孤岛', assigneeRole: 'developer' },
        { id: 'accept', title: '验收', approvalBy: 'user' },
      ],
      edges: [
        { from: 'start', to: 'gate' },
        { from: 'gate', to: 'done' },
        { from: 'gate', to: 'missing' },
        { from: 'orphan', to: 'orphan' },
      ],
    }
    const report = inspectWorkflow(bad, { mode: 'create' })
    expect(report.ok).toBe(false)
    const codes = report.errors.map((e) => e.code)
    for (const code of ['role_missing', 'edge_dangling', 'edge_self_loop', 'node_unreachable', 'gate_without_reject', 'completion_missing', 'user_gate_invalid', 'dead_end']) {
      expect(codes).toContain(code)
    }
    expect(report.errors.every((e) => !!e.message && !!e.suggestion)).toBe(true)
    expect(report.errors.some((e) => e.stepId === 'gate' || e.edge)).toBe(true)
    const fixed = autoFixWorkflow(bad)
    expect(fixed.fixes.length).toBeGreaterThan(0)
  })

  it('编辑差异宽限：旧违规不阻断无关编辑，新增违规被阻断', async () => {
    // 直接落一个历史违规模板（无 completionModes / 无角色）
    await store.update((state) => {
      state.workflows.push({
        templateId: 'legacy', name: '老模板', version: '1', workspaceId: 'ws-a',
        steps: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }],
        edges: [{ from: 'a', to: 'b' }],
      } as WorkflowDef)
    })
    const ok = await service.editWorkflow('legacy', [{ op: 'rename_workflow', name: '老模板改名' }], { workspaceId: 'ws-a', strict: true })
    expect(ok.workflow.name).toBe('老模板改名')
    await expect(service.editWorkflow('legacy', [
      { op: 'update_step', step_id: 'b', fields: { approvalBy: 'user' } },
    ], { workspaceId: 'ws-a', strict: true })).rejects.toMatchObject({ code: 'user_gate_invalid' })
  })
})
