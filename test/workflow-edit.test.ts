// M9 workflow 编辑：8 种操作、原子性、引用保护、待映射、remap、UI diff。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { applyWorkflowOperations, diffToOperations, WorkflowEditError, type WorkflowOperation } from '../src/domain/workflow-edit'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { WorkflowDef } from '../src/domain/types'
import { seedOwnerTicket } from './helpers/owners'

const flow: WorkflowDef = {
  templateId: 't-edit',
  name: '编辑流程',
  version: '1',
  steps: [
    { id: 'a', title: '需求', assigneeRole: 'pm', action: '写 PRD' },
    { id: 'b', title: '开发', assigneeRole: 'dev' },
    { id: 'c', title: '评审', gate: true },
    { id: 'd', title: '发布' },
  ],
  edges: [
    { from: 'a', to: 'b', rules: 'PRD 完成' },
    { from: 'b', to: 'c', rules: '自测通过' },
    { from: 'c', to: 'd', rules: '通过' },
    { from: 'c', to: 'b', label: '打回', rules: '有问题' },
  ],
}

describe('applyWorkflowOperations', () => {
  it('add_edge / update_edge 可声明 kind=reject（打回边）', () => {
    const { def } = applyWorkflowOperations(flow, [{ op: 'add_edge', from: 'd', to: 'a', label: '重做', kind: 'reject' }])
    expect(def.edges.find((e) => e.from === 'd' && e.to === 'a')).toMatchObject({ kind: 'reject' })
    const { def: updated } = applyWorkflowOperations(def, [{ op: 'update_edge', from: 'c', to: 'b', kind: 'reject' }])
    expect(updated.edges.find((e) => e.from === 'c' && e.to === 'b')).toMatchObject({ kind: 'reject' })
    // 不传 kind 的 add_edge 不写这个字段（老模板 / 正向边保持原样）
    const { def: plain } = applyWorkflowOperations(flow, [{ op: 'add_edge', from: 'd', to: 'a' }])
    expect('kind' in plain.edges.find((e) => e.from === 'd' && e.to === 'a')!).toBe(false)
  })

  it('add_step 指定 after 插入并重排序号；revision+1；入参不变', () => {
    const before = JSON.stringify(flow)
    const { def, applied } = applyWorkflowOperations(flow, [
      { op: 'add_step', name: '测试', after: 'b', assigneeRole: 'qa', gate: true },
      { op: 'add_edge', from: 'b', to: 'n1', rules: '开发完成' },
      { op: 'add_edge', from: 'n1', to: 'c', rules: '测试通过' },
    ])
    expect(applied).toBe(3)
    expect(def.steps.map((s) => s.id)).toEqual(['a', 'b', 'n1', 'c', 'd'])
    expect(def.steps[2]).toMatchObject({ name: '测试', title: '测试', assigneeRole: 'qa', gate: true, step: 3 })
    expect(def.steps.map((s) => s.step)).toEqual([1, 2, 3, 4, 5])
    expect(def.revision).toBe(2)
    // 新节点没有边 → 不可达 → 整批拒绝
    expect(() => applyWorkflowOperations(flow, [{ op: 'add_step', name: '孤儿', after: 'b' }])).toThrow(WorkflowEditError)
    expect(JSON.stringify(flow)).toBe(before)
  })

  it('rename_step / update_step / rename_workflow', () => {
    const { def } = applyWorkflowOperations(flow, [
      { op: 'rename_step', step_id: 'a', name: '需求评审' },
      { op: 'update_step', step_id: 'a', fields: { assigneeRole: 'product_manager', timeoutMinutes: 60 } },
      { op: 'rename_workflow', name: '研发流程 v2' },
    ])
    expect(def.steps[0]).toMatchObject({ name: '需求评审', title: '需求评审', assigneeRole: 'product_manager', timeoutMinutes: 60 })
    expect(def.name).toBe('研发流程 v2')
    expect(() => applyWorkflowOperations(flow, [{ op: 'update_step', step_id: 'a', fields: { id: 'hack' } as never }])).toThrow(/不允许更新字段/)
  })

  it('remove_step 连带删除关联边；最后一个节点不能删；不存在的节点 404', () => {
    const { def } = applyWorkflowOperations(flow, [{ op: 'remove_step', step_id: 'd' }])
    expect(def.steps.map((s) => s.id)).toEqual(['a', 'b', 'c'])
    expect(def.edges.map((e) => `${e.from}-${e.to}`)).toEqual(['a-b', 'b-c', 'c-b'])
    expect(() => applyWorkflowOperations(flow, [{ op: 'remove_step', step_id: 'nope' }])).toThrow(WorkflowEditError)
    const single = applyWorkflowOperations({ ...flow, steps: [{ id: 'x', title: 'X' }], edges: [] }, []).def
    expect(() => applyWorkflowOperations(single, [{ op: 'remove_step', step_id: 'x' }])).toThrow(/最后一个/)
  })

  it('add_edge / update_edge / remove_edge：重复、自连、悬空都拒绝', () => {
    expect(() => applyWorkflowOperations(flow, [{ op: 'add_edge', from: 'a', to: 'b' }])).toThrow(/已存在/)
    expect(() => applyWorkflowOperations(flow, [{ op: 'add_edge', from: 'a', to: 'a' }])).toThrow(/自己/)
    expect(() => applyWorkflowOperations(flow, [{ op: 'add_edge', from: 'a', to: 'zz' }])).toThrow(/端点不存在/)
    const { def } = applyWorkflowOperations(flow, [
      { op: 'update_edge', from: 'a', to: 'b', rules: 'PRD 评审通过' },
      { op: 'remove_edge', from: 'c', to: 'b' },
    ])
    expect(def.edges.find((e) => e.from === 'a')?.rules).toBe('PRD 评审通过')
    expect(def.edges.some((e) => e.from === 'c' && e.to === 'b')).toBe(false)
    expect(() => applyWorkflowOperations(flow, [{ op: 'update_edge', from: 'a', to: 'd', rules: 'x' }])).toThrow(/不存在/)
  })

  it('删除恢复节点唯一正常出口、只留下 blocked 边时整批拒绝', () => {
    const recoverFlow: WorkflowDef = {
      templateId: 't-recover',
      name: '恢复流程',
      version: '1',
      steps: [
        { id: 'a', title: '入口' },
        { id: 'recover', title: '恢复' },
        { id: 'verify', title: '重验' },
      ],
      edges: [
        { from: 'a', to: 'recover' },
        { from: 'recover', to: 'blocked' },
        { from: 'recover', to: 'verify' },
      ],
    }
    const before = JSON.stringify(recoverFlow)
    expect(() =>
      applyWorkflowOperations(recoverFlow, [{ op: 'remove_edge', from: 'recover', to: 'verify' }]),
    ).toThrow(/没有通往其他节点或 done 的恢复出口/)
    expect(JSON.stringify(recoverFlow)).toBe(before)
  })
})

describe('内置模板启动迁移幂等', () => {
  it('带独立安全审查节点的标准流程重复灌入时不反复增加 revision', async () => {
    const root = await mkdtemp(join(tmpdir(), 'alflow-workflow-seed-'))
    try {
      const template = JSON.parse(
        await readFile(fileURLToPath(new URL('../templates/software-dev.json', import.meta.url)), 'utf8'),
      ) as WorkflowDef
      const custom: WorkflowDef = {
        ...structuredClone(template),
        revision: 7,
        steps: [
          ...template.steps.map((step) => structuredClone(step)),
          {
            id: 'nmx4by5o8',
            name: '安全审查',
            title: '安全审查',
            assigneeRole: 'security_reviewer',
            gate: true,
            critical: true,
            independent: true,
            skippable: false,
            evidence: 'review',
          },
        ],
        edges: [
          ...template.edges.filter((edge) => !(edge.from === 'code-review' && edge.to === 'qa-testing')),
          { id: 'code-review-security', from: 'code-review', to: 'nmx4by5o8', kind: 'forward' },
          { id: 'security-qa', from: 'nmx4by5o8', to: 'qa-testing', kind: 'forward' },
          { id: 'security-code-review', from: 'nmx4by5o8', to: 'code-review', kind: 'reject' },
        ],
      }
      const store = createStore(root)
      await store.update((state) => {
        state.workflows.push(custom)
      })
      const service = new WorkbenchService(store)
      await service.seedBuiltinTemplates([template])
      const afterFirst = (await store.read()).state.workflows.find((workflow) => workflow.templateId === template.templateId)!.revision
      await service.seedBuiltinTemplates([template])
      const afterSecond = (await store.read()).state.workflows.find((workflow) => workflow.templateId === template.templateId)!.revision
      expect(afterSecond).toBe(afterFirst)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe('diffToOperations（UI 保存路径）', () => {
  it('critical / independent / evidence / x / y 的变更都能进 diff 并落盘', () => {
    const draft = structuredClone(flow)
    draft.steps[1]!.critical = true
    draft.steps[1]!.independent = true
    draft.steps[1]!.evidence = 'review'
    draft.steps[1]!.x = 320
    draft.steps[1]!.y = 180
    const ops = diffToOperations(flow, draft)
    const u = ops.find((o) => o.op === 'update_step' && o.step_id === 'b')
    expect(u).toMatchObject({
      op: 'update_step',
      fields: { critical: true, independent: true, evidence: 'review', x: 320, y: 180 },
    })
    const applied = applyWorkflowOperations(flow, ops).def
    expect(applied.steps[1]).toMatchObject({ critical: true, independent: true, evidence: 'review', x: 320, y: 180 })
  })

  it('add_step 能带上关键节点字段与坐标', () => {
    const { def } = applyWorkflowOperations(flow, [
      { op: 'add_step', id: 'e', name: '审查', assigneeRole: 'dev', critical: true, independent: true, evidence: 'review', x: 500, y: 200 },
      { op: 'add_edge', from: 'd', to: 'e' },
    ])
    expect(def.steps.find((s) => s.id === 'e')).toMatchObject({
      assigneeRole: 'dev', critical: true, independent: true, evidence: 'review', x: 500, y: 200,
    })
  })

  it('改名 / 新增 / 删除 / 字段变更 / 边增删改 都能识别', () => {
    const draft = structuredClone(flow)
    draft.name = '改过名'
    draft.steps[0]!.name = '需求评审'
    draft.steps[0]!.title = '需求评审'
    draft.steps[1]!.assigneeRole = 'backend'
    draft.steps.splice(3, 1) // 删 d
    draft.edges = draft.edges.filter((e) => e.to !== 'd')
    draft.steps.push({ id: 'e', name: '上线', title: '上线' })
    draft.edges.push({ from: 'c', to: 'e', rules: '通过' })
    draft.edges.find((e) => e.from === 'a')!.rules = '新规则'
    const ops = diffToOperations(flow, draft)
    expect(ops.map((o) => o.op).sort()).toEqual(['add_edge', 'add_step', 'remove_step', 'rename_step', 'rename_workflow', 'update_edge', 'update_step'])
    // d 被 remove_step 连带删边，diff 不应再生成 remove_edge(c,d)
    expect(ops.some((o) => o.op === 'remove_edge')).toBe(false)
    // 原子管线应用后与草稿等价
    const applied = applyWorkflowOperations(flow, ops).def
    expect(applied.name).toBe('改过名')
    expect(applied.steps.map((s) => s.id)).toEqual(['a', 'b', 'c', 'e'])
    expect(applied.edges.find((e) => e.from === 'a')?.rules).toBe('新规则')
    expect(applied.steps[1]?.assigneeRole).toBe('backend')
  })

  it('无变更返回空数组', () => {
    expect(diffToOperations(flow, structuredClone(flow))).toEqual([])
  })
})

let root: string
let service: WorkbenchService
let ticketId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-wfe-'))
  service = new WorkbenchService(createStore(root))
  await service.importWorkflow(flow)
  const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-edit' })
  ticketId = (await service.createTicket({ projectId: p.id, title: '票' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('service.editWorkflow', () => {
  it('导入自定义流程时拒绝 blocked 终态陷阱，store 不变', async () => {
    const before = JSON.stringify((await service.read()).state.workflows)
    await expect(
      service.importWorkflow({
        templateId: 't-blocked-trap',
        name: '有阻塞陷阱的流程',
        version: '1',
        steps: [
          { id: 'a', title: '入口' },
          { id: 'recover', title: '恢复' },
        ],
        edges: [
          { from: 'a', to: 'recover' },
          { from: 'recover', to: 'blocked' },
        ],
      }),
    ).rejects.toMatchObject({ code: 'invalid_workflow', status: 422 })
    expect(JSON.stringify((await service.read()).state.workflows)).toBe(before)
  })

  it('落盘 revision+1，看板列来源更新', async () => {
    const r = await service.editWorkflow('t-edit', [{ op: 'rename_step', step_id: 'a', name: '需求评审' }])
    expect(r.workflow.revision).toBe(2)
    const { state } = await service.read()
    expect(state.workflows[0]?.steps[0]?.title).toBe('需求评审')
    expect(state.workflows[0]?.revision).toBe(2)
  })

  it('引用保护：票停在 d，删 d 返回 409 step_in_use；force 后放行并标待映射', async () => {
    await service.moveTicket({ ticketId, to: 'b', actor: 'u' })
    await service.moveTicket({ ticketId, to: 'c', actor: 'u', verdict: 'pass' })
    await service.moveTicket({ ticketId, to: 'd', actor: 'u', verdict: 'pass' })
    await expect(service.editWorkflow('t-edit', [{ op: 'remove_step', step_id: 'd' }])).rejects.toMatchObject({ code: 'step_in_use', status: 409 })
    const { state } = await service.read()
    expect(state.workflows[0]?.steps.some((s) => s.id === 'd')).toBe(true)
    expect(state.tickets[0]?.needsMapping).not.toBe(true)

    const r = await service.editWorkflow('t-edit', [{ op: 'remove_step', step_id: 'd' }], { force: true })
    expect(r.needsMapping).toEqual([ticketId])
    const after = await service.read()
    expect(after.state.tickets[0]?.needsMapping).toBe(true)
    expect(after.state.activities.at(-1)?.text).toMatch(/待映射|等待映射/)
  })

  it('remap：采用新模板快照、清标记、version+1、记活动', async () => {
    await service.moveTicket({ ticketId, to: 'b', actor: 'u' })
    await service.moveTicket({ ticketId, to: 'c', actor: 'u', verdict: 'pass' })
    await service.moveTicket({ ticketId, to: 'd', actor: 'u', verdict: 'pass' })
    await service.editWorkflow('t-edit', [{ op: 'remove_step', step_id: 'd' }], { force: true })
    const before = (await service.read()).state.tickets[0]!
    expect(before.status).toBe('d')
    const mapped = await service.remapTicket(ticketId, 'c')
    expect(mapped.status).toBe('c')
    expect(mapped.needsMapping).toBe(false)
    expect(mapped.version).toBe(before.version + 1)
    expect(mapped.workflowSteps.some((s) => s.id === 'd')).toBe(false)
    expect(mapped.workflowEdges.some((e) => e.to === 'd')).toBe(false)
    expect((await service.read()).state.activities.at(-1)?.text).toMatch(/模板改版映射：d → c/)
    await expect(service.remapTicket(ticketId, 'zz')).rejects.toMatchObject({ code: 'unknown_target' })
  })

  it('非法操作整批拒绝，store 不变', async () => {
    const before = JSON.stringify((await service.read()).state.workflows[0])
    await expect(
      service.editWorkflow('t-edit', [
        { op: 'rename_step', step_id: 'a', name: '合法' },
        { op: 'remove_step', step_id: 'nope' },
      ]),
    ).rejects.toBeTruthy()
    expect(JSON.stringify((await service.read()).state.workflows[0])).toBe(before)
    await expect(service.editWorkflow('no-such', [])).rejects.toMatchObject({ code: 'workflow_not_found' })
  })
})

describe('工具层', () => {
  class FakeTools implements ToolRuntimeLike {
    registered = new Map<string, { name: string; execute(args: any, exec: any): Promise<any> }>()
    guardFn?: (e: GuardExecution) => string | undefined
    register(d: unknown) {
      const t = d as { name: string; execute: any }
      this.registered.set(t.name, t as never)
    }
    guard(g: (e: GuardExecution) => string | undefined) {
      this.guardFn = g
      return () => undefined
    }
  }

  it('get_workflow 列表与详情；edit_workflow 会话调用一律 host_confirmation_required（面板 workflow.edit 宿主命令走 service）', async () => {
    const tools = new FakeTools()
    // #142：流程模板编辑属于项目配置，只走面板确认后的宿主命令；main-1 仍需是项目某张票的 owner 才能经宿主命令编辑。
    await seedOwnerTicket(service, (await service.read()).state.projects[0]!.id, 'main-1')
    registerAlflowTools(tools, service, new Set(['main-1']))
    expect(tools.guardFn!({ name: 'alflow_get_workflow' })).toBeUndefined()
    expect(tools.guardFn!({ name: 'alflow_edit_workflow', agent: { sessionId: 'x' } })).toBeUndefined()
    const exec = { agent: { sessionId: 'main-1' }, signal: new AbortController().signal }
    const list = await tools.registered.get('alflow_get_workflow')!.execute({}, exec)
    expect(list.ok).toBe(true)
    expect(list.workflows[0]).toMatchObject({ templateId: 't-edit', revision: 1 })
    const one = await tools.registered.get('alflow_get_workflow')!.execute({ workflowId: 't-edit' }, exec)
    expect(one.workflow.steps).toHaveLength(4)
    const toolEdit = await tools.registered.get('alflow_edit_workflow')!.execute(
      { workflowId: 't-edit', operations: [{ op: 'rename_workflow', name: '工具改的' }] },
      exec,
    )
    expect(toolEdit).toMatchObject({ ok: false, error: { code: 'host_confirmation_required' } })
    // 宿主命令（面板 workflow.edit）直接调 service：编辑生效并记来源。
    const edited = await service.editWorkflow('t-edit', [{ op: 'rename_workflow', name: '工具改的' }], { actorSessionId: 'main-1' })
    expect(edited.workflow.name).toBe('工具改的')
    const empty = await tools.registered.get('alflow_edit_workflow')!.execute({ workflowId: 't-edit', operations: [] }, exec)
    expect(empty).toMatchObject({ ok: false, error: { code: 'host_confirmation_required' } })
  })
})
