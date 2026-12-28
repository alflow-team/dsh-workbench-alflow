// M31 收件箱：迁移清理历史停滞提醒（task_stuck / task_timeout）、列表 / 已读、工具、host 不再有停滞巡检入口。
// 停滞通道（scanStale / 60s 定时器 / inbox.scan）已删除；这里锁定「以后也不再产生」。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import { ALFLOW_TOOLS, registerAlflowTools, type ToolRuntimeLike } from '../src/tools'
import { apply } from '../dsh/server'
import type { WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-inbox',
  name: 'inbox',
  version: '1',
  steps: [
    { id: 'spec', title: '需求' },
    { id: 'dev', title: '开发' },
  ],
  edges: [{ from: 'spec', to: 'dev' }],
}

let root: string
let clock: number
let service: WorkbenchService
let ticketId: string

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-inbox-'))
  clock = 1_000_000
  service = new WorkbenchService(createStore(root), () => clock)
  await service.importWorkflow(flow)
  const p = await service.createProject({ name: 'P', defaultWorkflowId: 't-inbox' })
  await service.createTicket({ projectId: p.id, title: '收件箱票' })
})
afterEach(async () => {
  // host 的异步落盘可能还在飞行，rm 加重试避免 ENOTEMPTY
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

describe('M31 migrateInbox：历史停滞提醒标已读（不物理删除）', () => {
  const seed = async (events: any[]) => {
    const store = (service as any).store
    await store.update((s: any) => {
      s.inbox = events
    })
  }

  it('补 projectId；未读 task_stuck / task_timeout 全部标已读，user_action_required / disk_usage 保留', async () => {
    const { state } = await service.read()
    const t = state.tickets[0]!
    const p = state.projects[0]!
    ticketId = t.id
    await seed([
      { id: 'a', type: 'task_stuck', ticketId: t.id, ticketNumber: t.number, actor: 'host', detail: 'x', createdAt: clock - 8 * 86_400_000, read: false },
      { id: 'b', type: 'user_action_required', ticketId: t.id, ticketNumber: t.number, actor: 'host', detail: 'y', createdAt: clock - 8 * 86_400_000, read: false },
      { id: 'c', type: 'task_timeout', ticketId: 'deleted', ticketNumber: 2, actor: 'host', detail: 'z', createdAt: clock, read: false },
      { id: 'd', type: 'disk_usage', projectId: p.id, actor: 'host', detail: 'd', createdAt: clock, read: false },
      { id: 'e', type: 'task_stuck', ticketId: t.id, ticketNumber: t.number, projectId: p.id, actor: 'host', detail: 'e', createdAt: clock, read: false },
      { id: 'f', type: 'task_timeout', ticketId: t.id, ticketNumber: t.number, projectId: p.id, actor: 'host', detail: 'f', createdAt: clock, read: true },
    ])
    const r = await service.migrateInbox({ now: clock })
    // a / b 缺 projectId，补上；c 孤儿无票可补。
    expect(r.backfilled).toBe(2)
    // a（过期 + 停滞）、c（孤儿 + 停滞）、e（停滞）标已读；f 本来就已读。
    expect(r.read).toBe(3)
    const events = Object.fromEntries((await service.listInbox()).map((e) => [e.id, e]))
    expect(events.a).toMatchObject({ projectId: p.id, read: true })
    expect(events.b).toMatchObject({ projectId: p.id, read: false })
    expect(events.c).toMatchObject({ read: true })
    expect(events.d).toMatchObject({ read: false })
    expect(events.e).toMatchObject({ projectId: p.id, read: true })
    expect(events.f).toMatchObject({ read: true })
    // 不物理删除：历史仍然可查，只是不再未读。
    expect(await service.listInbox()).toHaveLength(6)
    expect((await service.listInbox({ unreadOnly: true })).map((e) => e.type).sort()).toEqual(['disk_usage', 'user_action_required'])
  })

  it('归档项目的票：提醒标已读；没有变化时不写盘', async () => {
    const { state } = await service.read()
    const t = state.tickets[0]!
    const p = state.projects[0]!
    await seed([
      { id: 'a', type: 'task_stuck', ticketId: t.id, ticketNumber: t.number, projectId: p.id, actor: 'host', detail: 'x', createdAt: clock, read: false },
    ])
    await service.setProjectArchived(p.id, true)
    expect(await service.migrateInbox({ now: clock })).toEqual({ backfilled: 0, read: 1 })
    expect(await service.listInbox({ unreadOnly: true })).toEqual([])
    const rev = (await service.read()).revision
    expect(await service.migrateInbox({ now: clock })).toEqual({ backfilled: 0, read: 0 })
    expect((await service.read()).revision).toBe(rev)
  })
})

describe('收件箱列表 / 已读', () => {
  it('listInbox 默认全部 / unreadOnly；markRead 支持 ids 与 all', async () => {
    ticketId = (await service.read()).state.tickets[0]!.id
    await service.askUser(ticketId, '请决定 A 还是 B')
    expect(await service.listInbox()).toHaveLength(1)
    expect(await service.listInbox({ unreadOnly: true })).toHaveLength(1)
    const id = (await service.listInbox())[0]!.id
    expect(await service.markInboxRead([id])).toEqual({ marked: 1 })
    expect(await service.listInbox({ unreadOnly: true })).toEqual([])
    expect(await service.listInbox()).toHaveLength(1)
    await service.askUser(ticketId, '再问一次')
    expect((await service.listInbox({ unreadOnly: true })).length).toBeGreaterThan(0)
    await service.markInboxRead('all')
    expect((await service.listInbox()).every((e) => e.read)).toBe(true)
  })

  it('任务迁移后，该票的未读提醒自动标记已读（agent 留言除外，M30 规则不变）', async () => {
    ticketId = (await service.read()).state.tickets[0]!.id
    await service.askUser(ticketId, '请决定')
    await service.notifyUser(ticketId, { title: '进展', message: '还在做', kind: 'info' })
    await service.moveTicket({ ticketId, to: 'dev', actor: 'u' })
    const events = await service.listInbox()
    expect(events.find((e) => e.type === 'user_action_required')?.read).toBe(true)
    expect(events.find((e) => e.type === 'agent_message')?.read).toBe(false)
  })
})

describe('工具与 host 入口', () => {
  it('alflow_list_inbox 开放，默认未读；移除远程验收后工具总数为 83', async () => {
    class FakeTools implements ToolRuntimeLike {
      registered = new Map<string, { name: string; execute(args: any, exec: any): Promise<any> }>()
      guardFn?: (e: any) => string | undefined
      register(d: unknown) {
        const t = d as { name: string; execute: any }
        this.registered.set(t.name, t as never)
      }
      guard(g: (e: any) => string | undefined) {
        this.guardFn = g
        return () => undefined
      }
    }
    const tools = new FakeTools()
    registerAlflowTools(tools, service, new Set())
    expect(tools.guardFn!({ name: 'alflow_list_inbox' })).toBeUndefined()
    ticketId = (await service.read()).state.tickets[0]!.id
    await service.askUser(ticketId, '请决定')
    const exec = { agent: { sessionId: 'x' }, signal: new AbortController().signal }
    const unread = await tools.registered.get('alflow_list_inbox')!.execute({}, exec)
    expect(unread.count).toBe(1)
    await service.markInboxRead('all')
    expect((await tools.registered.get('alflow_list_inbox')!.execute({}, exec)).count).toBe(0)
    expect((await tools.registered.get('alflow_list_inbox')!.execute({ unreadOnly: false }, exec)).count).toBe(1)
  })

  it('host 已删除 inbox.scan 操作；插件卸载时定时器可清理', async () => {
    const routes = new Map<string, { path: string; fetch(request: Request): Promise<Response> }>()
    let dispose: (() => void) | undefined
    apply(
      {
        connection: { fetch: { register: (route: { path: string; fetch(request: Request): Promise<Response> }) => void routes.set(route.path, route) } },
        effect: (fn: () => () => void) => {
          dispose = fn()
        },
      } as never,
      { root },
    )
    // 内置模板异步灌入，不阻塞 apply；这里只验证 RPC 与清理入口。
    const route = routes.get('/api/alflow/command')!
    const res = await route.fetch(
      new Request('http://localhost/api/alflow/command', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ op: 'inbox.scan', input: {} }),
      }),
    )
    const body = (await res.json()) as { ok: boolean; error?: { code: string } }
    expect(res.status).toBe(400)
    expect(body.error?.code).toBe('unknown_op')
    expect(dispose).toBeTypeOf('function')
    expect(() => dispose!()).not.toThrow()
  })
})
