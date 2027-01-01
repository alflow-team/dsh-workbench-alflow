// 项目多流程（#18）：登记流程 → 建票选流程 → 子任务继承 → 落盘 / 同步 / 工具层 / 自动化绑定。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore, sanitizeStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { ALFLOW_TOOLS, registerAlflowTools, type GuardExecution, type ToolRuntimeLike } from '../src/tools'
import type { WorkflowDef } from '../src/domain/types'

type AnyTool = { name: string; execute(args: any, exec: any): Promise<any> }

class FakeTools implements ToolRuntimeLike {
  registered = new Map<string, AnyTool>()
  guardFn?: (execution: GuardExecution) => string | undefined
  register(definition: unknown) {
    const tool = definition as AnyTool
    this.registered.set(tool.name, tool)
  }
  guard(guard: (execution: GuardExecution) => string | undefined) {
    this.guardFn = guard
    return () => undefined
  }
}

const flowA: WorkflowDef = {
  templateId: 't-a',
  name: 'A 流程',
  version: '1',
  steps: [{ id: 'spec', title: '需求' }, { id: 'ship', title: '交付' }],
  edges: [{ from: 'spec', to: 'ship' }],
}

const flowB: WorkflowDef = {
  templateId: 't-b',
  name: 'B 流程',
  version: '1',
  steps: [{ id: 'b-only', title: 'B 专属节点' }],
  edges: [],
  completionModes: [{ id: 'released', name: '已上线', requiresVersion: true }],
}

let root: string
let store: ReturnType<typeof createStore>
let service: WorkbenchService
let tools: FakeTools
let projectId: string

const exec = (sessionId?: string) => ({ agent: sessionId ? { sessionId } : undefined, signal: new AbortController().signal })
const tool = (name: (typeof ALFLOW_TOOLS)[number]) => {
  const t = tools.registered.get(name)
  if (!t) throw new Error(`tool not registered: ${name}`)
  return t
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-multiflow-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(flowA)
  await service.importWorkflow(flowB)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-a', creatorSessionId: 'main-1' })).id
  // 工具层调用方归属（M-S2）：main-1 登记为项目 main 会话，工具层测试才过得了项目归属校验。
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set(['main-1']))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('项目多流程：登记与建票', () => {
  it('登记过的流程可以建票；未登记 / 不存在 / 不传分别给出明确结果', async () => {
    await expect(service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'x', workflowId: 't-b' })).rejects.toMatchObject({ code: 'workflow_not_registered' })
    await expect(service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'x', workflowId: 'no-such' })).rejects.toMatchObject({ code: 'workflow_not_found' })
    const implicit = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: '默认流程' })
    expect(implicit.workflowId).toBe('t-a')

    await service.setProjectWorkflows({ projectId, workflowIds: ['t-a', 't-b'] })
    const onB = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'B 流程票', workflowId: 't-b' })
    expect(onB.workflowId).toBe('t-b')
    expect(onB.status).toBe('b-only')
    expect(onB.workflowSteps.map((s) => s.id)).toEqual(['b-only'])
    // 票带自己的流程快照：项目默认流程之后换掉也不影响它。
    await service.setProjectWorkflows({ projectId, workflowIds: ['t-a', 't-b'], defaultWorkflowId: 't-b' })
    const { state } = await service.read()
    expect(state.tickets.find((t) => t.id === onB.id)!.workflowId).toBe('t-b')
    expect(state.tickets.find((t) => t.id === implicit.id)!.workflowId).toBe('t-a')
  })

  it('setProjectWorkflows：完整替换、默认流程隐含在列表里、换默认、写项目级活动', async () => {
    const project = await service.setProjectWorkflows({ projectId, workflowIds: ['t-b'] })
    // 默认流程 t-a 不在传入列表里也会被补进去（始终隐含允许）。
    expect(project.workflowIds).toEqual(['t-a', 't-b'])
    expect(project.defaultWorkflowId).toBe('t-a')

    const switched = await service.setProjectWorkflows({ projectId, workflowIds: ['t-b'], defaultWorkflowId: 't-b' })
    expect(switched.defaultWorkflowId).toBe('t-b')
    expect(switched.workflowIds).toEqual(['t-b'])

    const { state } = await service.read()
    expect(state.activities.some((a) => a.projectId === projectId && a.type === 'workflow' && a.text.includes('项目流程登记'))).toBe(true)
    await expect(service.setProjectWorkflows({ projectId: 'no-such', workflowIds: [] })).rejects.toMatchObject({ code: 'project_not_found' })
  })

  it('子任务继承父任务流程（父任务在非默认流程上）', async () => {
    await service.setProjectWorkflows({ projectId, workflowIds: ['t-a', 't-b'] })
    const parent = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: '父', workflowId: 't-b' })
    const child = await service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: parent.id, title: '子' })
    expect(child.workflowId).toBe('t-b')
    expect(child.workflowSteps.map((s) => s.id)).toEqual(['b-only'])
    expect(child.status).toBe('b-only')
  })

  it('#161 会话工具层直接建模板并登记项目流程（不再 host_confirmation_required），再用 alflow_create_ticket 选它', async () => {
    const def = {
      templateId: 't-release',
      name: '发版流程',
      version: '1',
      steps: [
        { id: 'plan', title: '排期', isStart: true, assigneeRole: 'ops' },
        { id: 'ship', title: '发版', assigneeRole: 'ops' },
      ],
      edges: [{ from: 'plan', to: 'ship' }, { from: 'ship', to: 'done' }],
      completionModes: [{ id: 'released', name: '已上线', requiresVersion: true }],
    }
    // 工具层新建模板到本工作区并登记到项目：直接执行，活动带 actorSessionId。
    const imported = await tool('alflow_import_workflow').execute({ workflow: def, projectId }, exec('main-1'))
    expect(imported).toMatchObject({ ok: true, templateId: 't-release' })
    const registered = await tool('alflow_set_project_workflows').execute(
      { projectId, workflowIds: ['t-a', 't-release'], defaultWorkflowId: 't-release' },
      exec('main-1'),
    )
    expect(registered).toMatchObject({ ok: true })
    const state = (await service.read()).state
    expect(state.projects.find((p) => p.id === projectId)!.workflowIds).toEqual(['t-a', 't-release'])
    expect(state.projects.find((p) => p.id === projectId)!.defaultWorkflowId).toBe('t-release')
    expect(state.activities.some((a) => a.projectId === projectId && a.type === 'workflow' && a.text.includes('项目流程登记') && a.actorSessionId === 'main-1')).toBe(true)

    const created = await tool('alflow_create_ticket').execute(
      { route: { uiDesign: false, devKind: 'backend' }, projectId, title: '走发版流程', workflowId: 't-release' },
      exec('main-1'),
    )
    expect(created).toMatchObject({ ok: true, ticket: { workflowId: 't-release', status: 'plan' } })

    const rejected = await tool('alflow_create_ticket').execute(
      { route: { uiDesign: false, devKind: 'backend' }, projectId, title: '没登记的流程', workflowId: 't-b' },
      exec('main-1'),
    )
    expect(rejected).toMatchObject({ ok: false, error: { code: 'workflow_not_registered' } })
  })

  it('importWorkflow（宿主命令）：模板不合法直接拒绝；setProjectWorkflows 可切换默认流程', async () => {
    await expect(service.importWorkflow({ name: '坏的', steps: [{ id: 'a' }, { id: 'a' }], edges: [] } as never))
      .rejects.toMatchObject({ code: 'invalid_workflow' })

    const good = await service.importWorkflow({
      templateId: 't-new', name: '新流程', version: '1', steps: [{ id: 'only', title: '唯一' }], edges: [],
    })
    expect(good).toMatchObject({ ok: true, templateId: 't-new' })
    const project = await service.read().then((r) => r.state.projects.find((p) => p.id === projectId)!)
    const updated = await service.setProjectWorkflows({
      projectId,
      workflowIds: [...new Set([...(project.workflowIds ?? ['t-a', 't-b']), 't-new'])],
      defaultWorkflowId: 't-new',
    })
    expect(updated.defaultWorkflowId).toBe('t-new')
  })
})

describe('项目多流程：落盘与同步', () => {
  it('新字段过 sanitizeStore 不丢（项目 workflowIds / automations，票 workflowCompletionModes）', async () => {
    await service.setProjectWorkflows({ projectId, workflowIds: ['t-a', 't-b'] })
    await service.setProjectAutomation({ projectId, scheduleId: 'sch-1', workflowId: 't-b', title: '每日班车' })
    const ticket = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'x', workflowId: 't-b' })
    const { state } = await service.read()
    const sanitized = sanitizeStore(JSON.parse(JSON.stringify(state)))
    const project = sanitized.projects.find((p) => p.id === projectId)!
    expect(project.workflowIds).toEqual(['t-a', 't-b'])
    expect(project.automations).toEqual([{ scheduleId: 'sch-1', workflowId: 't-b', title: '每日班车' }])
    expect(sanitized.tickets.find((t) => t.id === ticket.id)!.workflowId).toBe('t-b')
    // 票上的完成方式声明快照也过落盘白名单。
    expect(sanitized.tickets.find((t) => t.id === ticket.id)!.workflowCompletionModes).toEqual(flowB.completionModes)
  })

})

describe('自动化绑定', () => {
  it('绑定 / 解绑宿主定时任务；未登记的流程不能绑', async () => {
    await expect(service.setProjectAutomation({ projectId, scheduleId: 'sch-1', workflowId: 't-b' }))
      .rejects.toMatchObject({ code: 'workflow_not_registered' })
    await service.setProjectWorkflows({ projectId, workflowIds: ['t-a', 't-b'] })
    const bound = await service.setProjectAutomation({ projectId, scheduleId: 'sch-1', workflowId: 't-b', title: '班车' })
    expect(bound.automations).toEqual([{ scheduleId: 'sch-1', workflowId: 't-b', title: '班车' }])
    // 同一个 scheduleId 重新绑定是覆盖，不是追加。
    const rebound = await service.setProjectAutomation({ projectId, scheduleId: 'sch-1' })
    expect(rebound.automations).toEqual([{ scheduleId: 'sch-1' }])
    const removed = await service.setProjectAutomation({ projectId, scheduleId: 'sch-1', remove: true })
    expect(removed.automations).toBeUndefined()
    await expect(service.setProjectAutomation({ projectId, scheduleId: '  ' })).rejects.toMatchObject({ code: 'invalid_schedule_id' })
  })
})

describe('#56 登记 / 默认流程切换 / 导入覆盖不重写在途票快照', () => {
  it('#161 会话工具层登记变更与默认流程切换直接执行：返回 inflightOnOtherWorkflows 与 hint，不重写在途票快照', async () => {
    const ticket = await service.createTicket({ projectId, title: '在途票（t-a）', creatorSessionId: 'main-1' })
    const before = JSON.parse(JSON.stringify((await service.read()).state.tickets.find((t) => t.id === ticket.id)!))
    const activityCount = (await service.read()).state.activities.filter((a) => a.ticketId === ticket.id).length

    const result = await tool('alflow_set_project_workflows').execute(
      { projectId, workflowIds: ['t-a', 't-b'], defaultWorkflowId: 't-b' },
      exec('main-1'),
    )
    expect(result).toMatchObject({ ok: true })
    expect(result.inflightOnOtherWorkflows).toEqual([
      expect.objectContaining({ ticketId: ticket.id, workflowId: 't-a' }),
    ])
    expect(String(result.hint)).toContain('不会重写')
    expect((await service.read()).state.projects.find((p) => p.id === projectId)?.defaultWorkflowId).toBe('t-b')
    // 审计带 actorSessionId（会话直写留痕）。
    expect((await service.read()).state.activities.some((a) => (
      a.projectId === projectId && a.type === 'workflow' && a.text.includes('项目流程登记') && a.actorSessionId === 'main-1'
    ))).toBe(true)

    const after = (await service.read()).state.tickets.find((t) => t.id === ticket.id)!
    expect(after.workflowId).toBe(before.workflowId)
    expect(after.workflowVersion).toBe(before.workflowVersion)
    expect(after.workflowSteps).toEqual(before.workflowSteps)
    expect(after.workflowEdges).toEqual(before.workflowEdges)
    expect(after.workflowCompletionModes).toEqual(before.workflowCompletionModes)
    expect(after.workflowRevision).toBe(before.workflowRevision)
    expect(after.updatedAt).toBe(before.updatedAt)
    expect((await service.read()).state.activities.filter((a) => a.ticketId === ticket.id).length).toBe(activityCount)
  })

  it('A2 importWorkflow(overwrite=true) 只 bump 模板 revision 与项目级活动，票快照 / updatedAt 不变', async () => {
    const ticket = await service.createTicket({ projectId, title: '在途票' })
    const before = JSON.parse(JSON.stringify((await service.read()).state.tickets.find((t) => t.id === ticket.id)!))
    const ticketActivitiesBefore = (await service.read()).state.activities.filter((a) => a.ticketId === ticket.id).length
    const revisionBefore = (await service.read()).state.workflows.find((w) => w.templateId === 't-a')!.revision ?? 1

    const imported = await service.importWorkflow({ ...flowA, name: 'A 流程 v2' }, { overwrite: true })
    expect(imported.overwritten).toBe(true)
    expect(imported.revision).toBe(revisionBefore + 1)
    const state = (await service.read()).state
    expect(state.activities.some((a) => a.projectId === projectId && a.type === 'workflow' && a.text.includes('流程模板导入覆盖'))).toBe(true)

    const after = state.tickets.find((t) => t.id === ticket.id)!
    expect(after.workflowId).toBe(before.workflowId)
    expect(after.workflowVersion).toBe(before.workflowVersion)
    expect(after.workflowSteps).toEqual(before.workflowSteps)
    expect(after.workflowEdges).toEqual(before.workflowEdges)
    expect(after.workflowRevision).toBe(before.workflowRevision)
    expect(after.updatedAt).toBe(before.updatedAt)
    expect(state.activities.filter((a) => a.ticketId === ticket.id).length).toBe(ticketActivitiesBefore)
  })
})
