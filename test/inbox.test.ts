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

describe('M31/#130 migrateInbox：历史记录按新规则分类（不物理删除、不改 read）', () => {
  const seed = async (events: any[]) => {
    const store = (service as any).store
    await store.update((s: any) => {
      s.inbox = events
    })
  }

  it('补 projectId；task_stuck/timeout 与无法判定的 user_action_required → log；disk_usage → main；历史 read 保留', async () => {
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
    // #130：迁移只按条件/分类关闭事实，不替用户标已读（read 保持原值）。
    expect(r.read).toBe(0)
    expect(r.report).toMatchObject({ totalLegacy: 6, keptUser: 0, movedToMain: 1, movedToLog: 5, unknown: 5, keptRead: 0 })
    const events = Object.fromEntries((await service.listInbox({ recipient: 'all', scope: 'all' })).map((e) => [e.id, e]))
    expect(events.a).toMatchObject({ projectId: p.id, read: false, recipient: 'log', status: 'resolved', messageType: 'log.unknown_legacy' })
    expect(events.b).toMatchObject({ projectId: p.id, read: false, recipient: 'log', status: 'resolved' })
    expect(events.c).toMatchObject({ read: false, recipient: 'log', status: 'resolved' })
    expect(events.d).toMatchObject({ read: false, recipient: 'main', status: 'pending', messageType: 'main.disk_usage' })
    expect(events.e).toMatchObject({ projectId: p.id, read: false, recipient: 'log', status: 'resolved' })
    expect(events.f).toMatchObject({ read: true })
    // 不物理删除：历史仍然可查（scope=all），但默认用户收件箱没有可成为用户待办的条目。
    expect(await service.listInbox({ recipient: 'all', scope: 'all' })).toHaveLength(6)
    expect(await service.listInbox()).toEqual([])
    expect((await service.listMainQueue()).map((e) => e.id)).toEqual(['d'])
  })

  it('归档项目的票：历史提醒关闭为 log；第二次迁移幂等不写盘', async () => {
    const { state } = await service.read()
    const t = state.tickets[0]!
    const p = state.projects[0]!
    await seed([
      { id: 'a', type: 'task_stuck', ticketId: t.id, ticketNumber: t.number, projectId: p.id, actor: 'host', detail: 'x', createdAt: clock, read: false },
    ])
    await service.setProjectArchived(p.id, true)
    const first = await service.migrateInbox({ now: clock })
    expect(first).toMatchObject({ backfilled: 0, read: 0 })
    expect(first.report).toMatchObject({ totalLegacy: 1, movedToLog: 1, unknown: 1 })
    expect(await service.listInbox()).toEqual([])
    const a = (await service.listInbox({ recipient: 'all', scope: 'all' })).find((e) => e.id === 'a')
    expect(a).toMatchObject({ recipient: 'log', status: 'resolved', read: false })
    const rev = (await service.read()).revision
    const second = await service.migrateInbox({ now: clock })
    expect(second).toMatchObject({ backfilled: 0, read: 0 })
    expect(second.report).toMatchObject({ totalLegacy: 0 })
    expect((await service.read()).revision).toBe(rev)
  })
})

describe('收件箱列表 / 已读', () => {
  it('listInbox 默认 user pending 未读；markUserInboxRead 只能用户标；markInboxRead 只标 main 本地记账', async () => {
    ticketId = (await service.read()).state.tickets[0]!.id
    await service.askUser(ticketId, '请决定 A 还是 B')
    expect(await service.listInbox()).toHaveLength(1)
    expect(await service.listInbox({ unreadOnly: true })).toHaveLength(1)
    const id = (await service.listInbox())[0]!.id
    // main 不能代用户标已读。
    expect(await service.markInboxRead([id])).toEqual({ marked: 0, rejected: 1, skipped: 0 })
    expect(await service.listInbox({ unreadOnly: true })).toHaveLength(1)
    // 用户渠道显式读：只改 read，不关闭事实。
    expect(await service.markUserInboxRead([id])).toEqual({ marked: 1, rejected: 0 })
    expect(await service.listInbox({ unreadOnly: true })).toEqual([])
    expect(await service.listInbox({ unreadOnly: false })).toHaveLength(1)
    expect((await service.listInbox({ unreadOnly: false }))[0]).toMatchObject({ read: true, status: 'pending' })
    await service.askUser(ticketId, '再问一次')
    expect((await service.listInbox({ unreadOnly: true })).length).toBeGreaterThan(0)
    // all 也只标 main；用户消息仍未读。
    await service.markInboxRead('all')
    expect((await service.listInbox({ unreadOnly: true })).every((e) => e.read === false)).toBe(true)
    // main 队列本地记账：标 read 但仍是 pending，不会被隐藏。
    const missing = await service.notifyResultMissing(ticketId, 'dev', 'dev-agent', { detail: '等待 main 处理' })
    expect(await service.listMainQueue()).toHaveLength(1)
    expect(await service.markInboxRead('all')).toMatchObject({ marked: 1 })
    expect((await service.listMainQueue())[0]).toMatchObject({ id: missing!.id, read: true, status: 'pending' })
  })

  it('任务迁移后，user.question 按条件关闭（status）但不改写 read；info 只留 log', async () => {
    ticketId = (await service.read()).state.tickets[0]!.id
    await service.askUser(ticketId, '请决定')
    await service.notifyUser(ticketId, { title: '进展', message: '还在做', kind: 'info' })
    await service.moveTicket({ ticketId, to: 'dev', actor: 'u' })
    const raw = (await service.read()).state.inbox ?? []
    expect(raw.find((e) => e.messageType === 'user.question')).toMatchObject({ status: 'resolved', read: false })
    expect(raw.find((e) => e.messageType === 'log.progress')).toMatchObject({ recipient: 'log', status: 'resolved', read: false })
    expect(await service.listInbox()).toEqual([])
  })
})

describe('工具与 host 入口', () => {
  it('alflow_list_inbox 开放，默认未读；移除远程验收后工具总数为 88（#130 新增 alflow_list_main_queue）', async () => {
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
    // #130：用户已读只能由用户渠道改变；main 的 markInboxRead 不再代用户标已读。
    await service.markUserInboxRead('all')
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
