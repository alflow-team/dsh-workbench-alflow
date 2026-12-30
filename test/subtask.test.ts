// M20 子任务：parentId / 同项目 / 防环 / 继承父任务会话与流程快照 / 删除保护 / 工具与列表过滤。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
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

const flow: WorkflowDef = {
  templateId: 't-sub',
  name: 'subtask flow',
  version: '1',
  steps: [
    { id: 'spec', title: '需求' },
    { id: 'dev', title: '开发' },
  ],
  edges: [{ from: 'spec', to: 'dev' }],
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
  root = await mkdtemp(join(tmpdir(), 'alflow-subtask-'))
  store = createStore(root)
  service = new WorkbenchService(store)
  await service.importWorkflow(flow)
  const project = await service.createProject({ name: 'P', defaultWorkflowId: 't-sub' })
  projectId = project.id
  tools = new FakeTools()
  registerAlflowTools(tools, service, new Set())
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

describe('service：子任务', () => {
  it('建子任务：parentId / 继承父任务会话 / 继承父任务流程快照', async () => {
    const parent = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: '宠物养成系统' })
    const child = await service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: parent.id, title: '答题模块' })
    expect(child.parentId).toBe(parent.id)
    expect(child.sessionId).toBe(parent.sessionId)
    expect(child.workflowId).toBe(parent.workflowId)
    expect(child.workflowSteps.map((s) => s.id)).toEqual(parent.workflowSteps.map((s) => s.id))
    // 子任务自己的编号、状态、轮次都是独立的。
    expect(child.number).toBe(parent.number + 1)
    expect(child.status).toBe('spec')
    expect(child.nodeSessions ?? {}).toEqual({})
  })

  it('父任务不存在 / 已归档 / 跨项目都拒绝', async () => {
    await expect(service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: 'no-such', title: 'x' })).rejects.toMatchObject({ code: 'parent_not_found' })
    const parent = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: '父' })
    await service.setTicketArchived(parent.id, true)
    await expect(service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: parent.id, title: 'x' })).rejects.toMatchObject({ code: 'parent_archived' })
    const other = await service.createProject({ name: 'Q', defaultWorkflowId: 't-sub' })
    const foreign = await service.createTicket({ creatorSessionId: 'main-1', projectId: other.id, title: '别的项目' })
    await expect(service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: foreign.id, title: 'x' })).rejects.toMatchObject({ code: 'parent_project_mismatch' })
  })

  it('父任务已经 done / cancelled 时不能再挂子任务（建子任务和改父都拒绝）', async () => {
    const parent = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: '父' })
    await service.moveTicket({ ticketId: parent.id, to: 'done', actor: 'user', skipRemaining: true, skipReason: '测试' })
    await expect(service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: parent.id, title: '子' })).rejects.toMatchObject({ code: 'parent_finished' })
    const orphan = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: '孤儿' })
    await expect(service.setTicketParent(orphan.id, parent.id)).rejects.toMatchObject({ code: 'parent_finished' })
  })

  it('父链有环时拒绝建子任务', async () => {
    const a = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'A' })
    const b = await service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: a.id, title: 'B' })
    await store.update((state) => {
      state.tickets.find((t) => t.id === a.id)!.parentId = b.id // 人造 A → B → A
    })
    await expect(service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: a.id, title: 'C' })).rejects.toMatchObject({ code: 'parent_cycle' })
  })

  it('删除：还有子任务时拒绝；子任务删掉后父任务能删', async () => {
    const parent = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: '父' })
    const child = await service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: parent.id, title: '子' })
    await expect(service.deleteTicket(parent.id)).rejects.toMatchObject({ code: 'ticket_has_children' })
    await service.deleteTicket(child.id)
    expect((await service.deleteTicket(parent.id)).deleted).toBe(true)
  })

  it('改父任务：换父 / 解除 / 会话不变 / 校验与防环', async () => {
    const a = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'A' })
    const b = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'B' })
    const c = await service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: a.id, title: 'C' })
    const sessionId = c.sessionId
    const moved = await service.setTicketParent(c.id, b.id)
    expect(moved.parentId).toBe(b.id)
    expect(moved.sessionId).toBe(sessionId)
    const detached = await service.setTicketParent(c.id, null)
    expect(detached.parentId).toBeUndefined()
    expect(detached.sessionId).toBe(sessionId)
    await expect(service.setTicketParent(a.id, a.id)).rejects.toMatchObject({ code: 'parent_cycle' })
    await expect(service.setTicketParent(c.id, 'no-such')).rejects.toMatchObject({ code: 'parent_not_found' })
    const other = await service.createProject({ name: 'Q', defaultWorkflowId: 't-sub' })
    const foreign = await service.createTicket({ creatorSessionId: 'main-1', projectId: other.id, title: 'F' })
    await expect(service.setTicketParent(c.id, foreign.id)).rejects.toMatchObject({ code: 'parent_project_mismatch' })
    // 环：B 的父是 A，再把 A 挂到 B 下面 → A → B → A。
    await service.setTicketParent(b.id, a.id)
    await expect(service.setTicketParent(a.id, b.id)).rejects.toMatchObject({ code: 'parent_cycle' })
  })

  it('完成门禁：子任务未完成时父任务不能 done / cancelled；子任务终态后可以', async () => {
    const parent = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: '父' })
    const child = await service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: parent.id, title: '子' })
    await expect(service.moveTicket({ ticketId: parent.id, to: 'done', actor: 'user', skipRemaining: true, skipReason: '测试' })).rejects.toMatchObject({ code: 'children_not_finished' })
    await expect(service.moveTicket({ ticketId: parent.id, to: 'cancelled', actor: 'user' })).rejects.toMatchObject({ code: 'children_not_finished' })
    await service.moveTicket({ ticketId: child.id, to: 'cancelled', actor: 'user' })
    await service.moveTicket({ ticketId: parent.id, to: 'done', actor: 'user', skipRemaining: true, skipReason: '测试' })
    const { state } = await service.read()
    expect(state.tickets.find((t) => t.id === parent.id)?.status).toBe('done')
  })

  it('parentId 重放 store 后还在（sanitize 白名单）', async () => {
    const parent = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: '父' })
    const child = await service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: parent.id, title: '子' })
    const { WorkbenchService: Again } = await import('../src/domain/service')
    const replay = new Again(createStore(root))
    const { state } = await replay.read()
    expect(state.tickets.find((t) => t.id === child.id)?.parentId).toBe(parent.id)
  })
})

describe('工具：子任务', () => {
  it('alflow_create_subtask 注册且只有 main 会话能调', async () => {
    expect(ALFLOW_TOOLS).toContain('alflow_create_subtask')
    expect(tools.guardFn!({ name: 'alflow_create_subtask', agent: { sessionId: 's-other' } })).toBeUndefined()
    expect(ALFLOW_TOOLS).toContain('alflow_set_ticket_parent')
    expect(tools.guardFn!({ name: 'alflow_set_ticket_parent', agent: { sessionId: 's-other' } })).toBeUndefined()
  })

  it('alflow_set_ticket_parent：换父 / 解除', async () => {
    const a = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'A' })
    const b = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: 'B' })
    const c = await service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: a.id, title: 'C' })
    const moved = await tool('alflow_set_ticket_parent').execute({ ticketId: c.id, parentId: b.id }, exec('main-1'))
    expect(moved.ok).toBe(true)
    expect(moved.ticket.parentId).toBe(b.id)
    const detached = await tool('alflow_set_ticket_parent').execute({ ticketId: c.id, parentId: '' }, exec('main-1'))
    expect(detached.ok).toBe(true)
    expect(detached.ticket.parentId).toBeUndefined()
  })

  it('建子任务返回 ticket + parent；列表可按 parentId / rootOnly 过滤', async () => {
    const parent = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: '宠物养成系统' })
    const r = await tool('alflow_create_subtask').execute({ parentTicketId: parent.id, title: '宝箱模块' }, exec('main-1'))
    expect(r.ok).toBe(true)
    expect(r.ticket.parentId).toBe(parent.id)
    expect(r.parent).toMatchObject({ id: parent.id, number: parent.number })

    const children = await tool('alflow_list_tickets').execute({ projectId, parentId: parent.id }, exec('main-1'))
    expect(children.tickets.map((t: any) => t.title)).toEqual(['宝箱模块'])
    const roots = await tool('alflow_list_tickets').execute({ projectId, rootOnly: true }, exec('main-1'))
    expect(roots.tickets.map((t: any) => t.title)).toEqual(['宠物养成系统'])
  })

  it('一个会话挂着父 + 子时，list_projects 的 currentTicket 给顶层任务', async () => {
    const parent = await service.createTicket({ creatorSessionId: 'main-1', projectId, title: '父' })
    await service.createTicket({ creatorSessionId: 'main-1', projectId, parentId: parent.id, title: '子' })
    await store.update((state) => {
      state.tickets.find((t) => t.id === parent.id)!.sessionId = 'main-1'
      state.tickets.find((t) => t.parentId === parent.id)!.sessionId = 'main-1'
    })
    const r = await tool('alflow_list_projects').execute({}, exec('main-1'))
    expect(r.currentTicket).toMatchObject({ id: parent.id, number: parent.number })
  })
})
