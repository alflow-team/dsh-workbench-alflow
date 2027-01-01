// M11-D 自动分配：建票取入口节点角色、显式优先、迁移同步目标节点、取消清空、无角色保持、撤销/映射同步、RPC 透传。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { apply } from '../dsh/server'
import type { WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-assign',
  name: 'assign',
  version: '1',
  steps: [
    { id: 'spec', title: '需求', assigneeRole: 'product_manager' },
    { id: 'impl', title: '实现', assigneeRole: 'developer' },
    { id: 'release', title: '发布' },
  ],
  edges: [
    { from: 'spec', to: 'impl' },
    { from: 'impl', to: 'release' },
  ],
}

let root: string
let clock: number
let service: WorkbenchService
let store: ReturnType<typeof createStore>
let projectId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-assign-'))
  clock = 1_000_000
  store = createStore(root)
  service = new WorkbenchService(store, () => clock)
  await service.importWorkflow(flow)
  projectId = (await service.createProject({ name: 'P', defaultWorkflowId: 't-assign' })).id
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

const assigned = async () => (await service.read()).state.activities.filter((a) => a.type === 'assigned')

describe('自动分配', () => {
  it('建票未指定角色 → 取入口节点角色，并写 assigned 活动', async () => {
    const t = await service.createTicket({ projectId, title: '自动' })
    expect(t.status).toBe('spec')
    expect(t.assigneeRole).toBe('product_manager')
    expect(await assigned()).toEqual([expect.objectContaining({ type: 'assigned', to: 'product_manager', text: '自动分配角色：product_manager' })])
  })

  it('显式传入角色优先于入口节点', async () => {
    const t = await service.createTicket({ projectId, title: '手动', assigneeRole: 'qa' })
    expect(t.assigneeRole).toBe('qa')
    expect((await assigned())[0]?.text).toBe('负责角色：qa')
  })

  it('迁移到有角色的节点 → 同步；到无角色节点 → 保持；取消 → 清空', async () => {
    const t = await service.createTicket({ projectId, title: 'x' })
    const toImpl = await service.moveTicket({ ticketId: t.id, to: 'impl', actor: 'u' })
    expect(toImpl.ticket.assigneeRole).toBe('developer')
    expect((await assigned()).at(-1)?.text).toBe('角色：product_manager → developer')

    const toRelease = await service.moveTicket({ ticketId: t.id, to: 'release', actor: 'u' })
    expect(toRelease.ticket.assigneeRole).toBe('developer')
    expect(await assigned()).toHaveLength(2) // 无变化不写

    const cancelled = await service.moveTicket({ ticketId: t.id, to: 'cancelled', actor: 'u' })
    expect(cancelled.ticket.assigneeRole).toBeUndefined()
    expect((await assigned()).at(-1)?.text).toBe('角色：developer → 无')
  })

  it('blocked 保持角色；撤销迁移时角色跟着回到原节点', async () => {
    const t = await service.createTicket({ projectId, title: 'x' })
    const blocked = await service.moveTicket({ ticketId: t.id, to: 'blocked', blockedReport: { where: '测试阻塞', tried: [{ attempt: '已有尝试', outcome: '未能解决' }], why: '测试原因', whatYouMustDo: '请处理' }, actor: 'u' })
    expect(blocked.ticket.assigneeRole).toBe('product_manager')
    await service.moveTicket({ ticketId: t.id, to: 'spec', actor: 'u' })
    await service.moveTicket({ ticketId: t.id, to: 'impl', actor: 'u' })
    const undone = await service.undoTransition(t.id)
    expect(undone.ticket.status).toBe('spec')
    expect(undone.ticket.assigneeRole).toBe('product_manager')
  })

  it('待映射票映射到新节点后角色同步', async () => {
    const t = await service.createTicket({ projectId, title: 'x' })
    await service.editWorkflow('t-assign', [
      { op: 'add_step', id: 'review', name: '评审', after: 'spec', assigneeRole: 'code_reviewer' },
      { op: 'add_edge', from: 'spec', to: 'review' },
    ] as never)
    // #56 H4：clearNeedsMapping(to) 只对 needsMapping 的票生效；SEC-3：还要求当前节点确实不在现行模板里。
    await store.update((state) => {
      const current = state.tickets.find((item) => item.id === t.id)!
      current.needsMapping = true
      current.status = 'ghost-node'
    })
    const mapped = await service.remapTicket(t.id, 'review')
    expect(mapped.assigneeRole).toBe('code_reviewer')
  })

  it('#161 RPC ticket.create 不传角色时返回入口节点角色（面板导入带作用域 + validator）', async () => {
    const routes = new Map<string, { path: string; fetch(request: Request): Promise<Response> }>()
    apply(
      {
        connection: { fetch: { register: (route: { path: string; fetch(request: Request): Promise<Response> }) => void routes.set(route.path, route) } },
      } as never,
      { root },
    )
    const route = routes.get('/api/alflow/command')!
    const call = (payload: unknown) =>
      route
        .fetch(new Request('http://localhost/api/alflow/command', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }))
        .then((r) => r.json() as Promise<{ ok: boolean; result: { id: string; assigneeRole?: string } }>)
    // #161：面板导入必须带作用域（项目）并强制跑 validator；先建项目再导入一套合法的 RPC 流程。
    const p = await call({ op: 'project.create', input: { name: 'RPC' } })
    const rpcFlow = {
      templateId: 't-assign-rpc',
      name: 'RPC 分配流程',
      version: '1',
      steps: [
        { id: 'spec', title: '需求', isStart: true, assigneeRole: 'product_manager' },
        { id: 'impl', title: '实现', assigneeRole: 'developer' },
      ],
      edges: [{ from: 'spec', to: 'impl' }, { from: 'impl', to: 'done' }],
      completionModes: [{ id: 'done', name: '已完成' }],
    }
    const imported = await call({ op: 'workflow.import', input: { ...rpcFlow, projectId: p.result.id } })
    expect(imported.ok).toBe(true)
    // 不传 overwrite：撞 id 直接 workflow_exists。
    const again = await call({ op: 'workflow.import', input: { ...rpcFlow, projectId: p.result.id } })
    expect(again).toMatchObject({ ok: false, error: { code: 'workflow_exists' } })
    const registered = await call({
      op: 'project.workflows',
      input: { projectId: p.result.id, workflowIds: ['t-assign-rpc'], defaultWorkflowId: 't-assign-rpc' },
    })
    expect(registered.ok).toBe(true)
    const t = await call({ op: 'ticket.create', input: { projectId: p.result.id, title: 'rpc' } })
    expect(t.ok).toBe(true)
    expect(t.result.assigneeRole).toBe('product_manager')
    await new Promise((r) => setTimeout(r, 80))
  })
})
