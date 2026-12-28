// M30 agent 留言（agent_message）：落库 / 非阻塞 / 参数校验 / 幂等与上限 / actor 解析 /
// 三处自动已读例外（迁移 / 回写 / 手动结束轮次）/ store 持久化与旧档兼容。
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStore } from '../src/store/json-store'
import { WorkbenchService } from '../src/domain/service'
import type { WorkflowDef } from '../src/domain/types'

const flow: WorkflowDef = {
  templateId: 't-msg',
  name: 'msg',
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
let projectId: string
let ticketId: string

const TITLE = '需求评审完成，请验收 PRD'
const MESSAGE = 'PRD 在 docs/09；请重点看 §8 验收标准。'

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'alflow-msg-'))
  clock = 1_000_000
  service = new WorkbenchService(createStore(root), () => clock)
  await service.importWorkflow(flow)
  const project = await service.createProject({ name: 'P', defaultWorkflowId: 't-msg' })
  projectId = project.id
  ticketId = (await service.createTicket({ projectId, title: '发留言' })).id
})
afterEach(async () => {
  // host 的异步落盘可能还在飞行，rm 加重试避免 ENOTEMPTY
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

const notify = (
  over: Partial<{ title: string; message: string; kind: string }> = {},
  sessionId?: string,
) => service.notifyUser(ticketId, { title: TITLE, message: MESSAGE, kind: 'review', ...over }, sessionId)

const ticketNow = async () => (await service.read()).state.tickets[0]!

describe('notifyUser 落库（AC61）', () => {
  it('写一条 agent_message + 一条 comment 活动；返回 deduped / unreadCount', async () => {
    const r = await notify()
    expect(r.deduped).toBe(false)
    expect(r.unreadCount).toBe(1)
    expect(r.inbox).toMatchObject({
      type: 'agent_message',
      ticketId,
      ticketNumber: 1,
      projectId,
      title: TITLE,
      detail: MESSAGE,
      kind: 'review',
      actor: 'agent',
      read: false,
    })
    expect(r.inbox.createdAt).toBe(clock)
    expect(r.inbox.nodeId).toBeUndefined()
    expect(r.activity).toMatchObject({ type: 'comment', actor: 'agent' })
    expect(r.activity?.text).toContain('📨')
    expect(r.activity?.text).toContain(TITLE)
    expect(await service.listInbox()).toHaveLength(1)
  })

  it('非阻塞：status / version / waitReason / updatedAt 都不变，不写 transition / result 活动', async () => {
    const before = await ticketNow()
    // 时钟往前走：如果 notifyUser 改了 updatedAt，这里会露出来。
    clock += 5_000
    await notify()
    const after = await ticketNow()
    for (const key of ['status', 'version', 'waitReason', 'assigneeRole', 'updatedAt'] as const) {
      expect(after[key]).toEqual(before[key])
    }
    expect(after.updatedAt).toBe(1_000_000)
    const activities = (await service.read()).state.activities
    expect(activities.filter((a) => a.type === 'transition' || a.type === 'result')).toEqual([])
    expect(activities.filter((a) => a.type === 'comment')).toHaveLength(1)
  })
})

describe('参数校验与错误码（AC63）', () => {
  const bad: Array<[string, { title?: string; message?: string; kind?: string }, string, number]> = [
    ['kind 不在枚举（blocked）', { kind: 'blocked' }, 'invalid_kind', 422],
    ['kind 为空', { kind: '' }, 'invalid_kind', 422],
    ['title 为空', { title: '   ' }, 'empty_title', 422],
    ['title 41 字', { title: '字'.repeat(41) }, 'title_too_long', 422],
    ['message 为空', { message: '  ' }, 'empty_message', 422],
    ['message 1001 字', { message: '字'.repeat(1001) }, 'message_too_long', 422],
  ]
  for (const [name, over, code, status] of bad) {
    it(name, async () => {
      await expect(notify(over)).rejects.toMatchObject({ code, status })
    })
  }

  it('边界值：title 40 字 / message 1000 字可以写入', async () => {
    const r = await notify({ title: '字'.repeat(40), message: '字'.repeat(1000) })
    expect(r.inbox.title).toHaveLength(40)
    expect(r.inbox.detail).toHaveLength(1000)
  })

  it('任务不存在 → 404；已归档任务 / 项目 → 422', async () => {
    await expect(service.notifyUser('nope', { title: TITLE, message: MESSAGE, kind: 'review' })).rejects.toMatchObject({
      code: 'ticket_not_found',
      status: 404,
    })
    await service.setTicketArchived(ticketId, true)
    await expect(notify()).rejects.toMatchObject({ code: 'ticket_archived', status: 422 })
    await service.setTicketArchived(ticketId, false)
    await service.setProjectArchived(projectId, true)
    await expect(notify()).rejects.toMatchObject({ code: 'project_archived', status: 422 })
  })

  it('校验顺序：kind 先于 title / message / 任务存在', async () => {
    await expect(service.notifyUser('nope', { title: '', message: '', kind: 'blocked' })).rejects.toMatchObject({ code: 'invalid_kind' })
    await expect(service.notifyUser('nope', { title: '', message: '', kind: 'review' })).rejects.toMatchObject({ code: 'empty_title' })
  })
})

describe('幂等、上限与 actor（AC64）', () => {
  it('同票同 kind 同标题同正文：第二次 deduped=true、同 id、不写活动', async () => {
    const first = await notify()
    const again = await notify()
    expect(again.deduped).toBe(true)
    expect(again.inbox.id).toBe(first.inbox.id)
    expect(again.activity).toBeUndefined()
    expect(again.unreadCount).toBe(1)
    expect(await service.listInbox()).toHaveLength(1)
    expect((await service.read()).state.activities.filter((a) => a.type === 'comment')).toHaveLength(1)
  })

  it('只改 kind 或正文就算新留言；已读后同内容也是新留言', async () => {
    const first = await notify()
    const otherKind = await notify({ kind: 'feedback' })
    expect(otherKind.deduped).toBe(false)
    expect(otherKind.inbox.id).not.toBe(first.inbox.id)
    await service.markInboxRead('all')
    const afterRead = await notify()
    expect(afterRead.deduped).toBe(false)
    expect(afterRead.inbox.id).not.toBe(first.inbox.id)
    expect(await service.listInbox()).toHaveLength(3)
  })

  it('每票 5 条未读上限：第 6 条 429；重复内容优先幂等；读掉一条后可以再发', async () => {
    for (const [title, message] of [
      ['一', 'm1'],
      ['二', 'm2'],
      ['三', 'm3'],
      ['四', 'm4'],
      ['五', 'm5'],
    ] as const) {
      await notify({ title, message })
    }
    // 文案说明去重键含 kind（只改 kind 算新留言），别让用户以为同标题同正文一定不会重写
    await expect(notify({ title: '六', message: 'm6' })).rejects.toMatchObject({
      code: 'inbox_quota_exceeded',
      status: 429,
      message: expect.stringContaining('同 kind + 同标题 + 同正文'),
    })
    const dup = await notify({ title: '一', message: 'm1' })
    expect(dup.deduped).toBe(true)
    const ids = (await service.listInbox()).map((e) => e.id)
    await service.markInboxRead([ids[0]!])
    const accepted = await notify({ title: '六', message: 'm6' })
    expect(accepted.deduped).toBe(false)
    expect(accepted.unreadCount).toBe(5)
  })

  it('M31-B1：host 自动续跑留言不占 agent 的 5 条额度，也不参与 agent 留言幂等', async () => {
    await notify({ title: '一', message: 'm1' })
    await notify({ title: '二', message: 'm2' })
    await service.notifyAutoResume({ ticketId, nodeId: 'spec', round: 1, count: 1, reason: 'gone', detail: 'host 自动续跑留言' })
    const host = (await service.listInbox()).find((e) => e.type === 'agent_message' && e.actor === 'host')!
    expect(host).toBeDefined()
    // 用与 host 留言完全相同的 kind / 标题 / 正文发 agent 留言：不能复用 host 那条（幂等只作用于 agent 留言）
    const third = await service.notifyUser(ticketId, { title: host.title!, message: host.detail, kind: host.kind! })
    expect(third.deduped).toBe(false)
    expect(third.inbox.id).not.toBe(host.id)
    expect(third.inbox.actor).toBe('agent')
    // 2 条 agent + 1 条 host：agent 第 3 条仍可写，且 unreadCount 只数 agent 留言
    expect(third.unreadCount).toBe(3)
    const fourth = await notify({ title: '四', message: 'm4' })
    expect(fourth.unreadCount).toBe(4)
    const fifth = await notify({ title: '五', message: 'm5' })
    expect(fifth.unreadCount).toBe(5)
    // 第 6 条 agent 留言才 429；host 留言不把额度提前占满
    await expect(notify({ title: '六', message: 'm6' })).rejects.toMatchObject({ code: 'inbox_quota_exceeded', status: 429 })
  })

  it('actor 解析：匿名 → agent；编排会话 / 项目 main → main；节点会话 → 子代理名 + nodeId；历史轮次能解析出归属但已归档会话不能再留言', async () => {
    const anon = await notify({ title: '匿名', message: 'a' })
    expect(anon.inbox).toMatchObject({ actor: 'agent' })
    expect(anon.inbox.nodeId).toBeUndefined()
    await service.markInboxRead('all')

    await service.bindSession(ticketId, 'main-s', { hostAuthorized: true })
    const main = await notify({ title: '主线', message: 'b' }, 'main-s')
    expect(main.inbox.actor).toBe('main')
    await service.markInboxRead('all')

    await service.setMainSession(projectId, 'proj-main', { hostAuthorized: true })
    expect((await notify({ title: '项目主线', message: 'c' }, 'proj-main')).inbox.actor).toBe('main')
    await service.markInboxRead('all')

    await service.recordNodeSession(ticketId, 'dev', { agentName: 'dev-agent', sessionId: 'child-1', round: 1 })
    expect((await notify({ title: '本节点', message: 'd' }, 'child-1')).inbox).toMatchObject({ actor: 'dev-agent', nodeId: 'dev' })
    await service.markInboxRead('all')

    // 同一节点再派发一轮：上一轮的会话 id 进 nodeHistory。归属仍能解析（节点 + 代理名），
    // 但已归档轮次的会话不能再留言 / 回写（PRD §3.4 / §3.5，审查 F2：之前被当成未绑定会话放行）。
    await service.recordNodeSession(ticketId, 'dev', { agentName: 'dev-agent', sessionId: 'child-2', round: 2 })
    expect(await service.sessionRoundBinding('child-1')).toMatchObject({ ticketId, nodeId: 'dev', agentName: 'dev-agent', round: 1, superseded: true })
    await expect(notify({ title: '上一轮', message: 'e' }, 'child-1')).rejects.toMatchObject({ code: 'round_superseded', status: 409 })
    expect((await notify({ title: '本轮', message: 'e' }, 'child-2')).inbox).toMatchObject({ actor: 'dev-agent', nodeId: 'dev' })
    await service.markInboxRead('all')

    expect((await notify({ title: '陌生会话', message: 'f' }, 'other-session')).inbox.actor).toBe('agent')
  })
})

describe('自动已读跳过 agent 留言（AC65）', () => {
  it('迁移任务：agent 留言仍未读，同票 user_action_required 变已读（M31：不再有 task_stuck）', async () => {
    await service.askUser(ticketId, '请决定 A 还是 B')
    await notify()
    await service.moveTicket({ ticketId, to: 'dev', actor: 'u' })
    const events = (await service.listInbox()).filter((e) => e.ticketId === ticketId)
    expect(events.find((e) => e.type === 'agent_message')?.read).toBe(false)
    expect(events.find((e) => e.type === 'user_action_required')?.read).toBe(true)
    expect(events.some((e) => e.type === 'task_stuck')).toBe(false)
  })

  it('回写结果：agent 留言仍未读（否则「请验收」会被回写吞掉）', async () => {
    await service.recordNodeSession(ticketId, 'dev', { agentName: 'dev-agent', sessionId: 'child-1', round: 1 })
    await notify({ title: '开发完成，请验收', message: '看下登录页。' }, 'child-1')
    await service.recordResult({ ticketId, nodeId: 'dev', status: 'completed', summary: '做完了' })
    expect((await service.listInbox({ unreadOnly: true })).map((e) => e.type)).toEqual(['agent_message'])
  })

  it('手动结束轮次：agent 留言仍未读', async () => {
    await service.recordNodeSession(ticketId, 'dev', { agentName: 'dev-agent', sessionId: 'child-1', round: 1 })
    await notify()
    await service.finishNodeRound(ticketId, 'dev', '手动结束')
    expect((await service.listInbox({ unreadOnly: true })).map((e) => e.type)).toEqual(['agent_message'])
  })

  it('7 天过期迁移与「全部已读」仍能清掉留言', async () => {
    await notify()
    expect(await service.migrateInbox({ now: clock + 8 * 86_400_000 })).toMatchObject({ read: 1 })
    expect(await service.listInbox({ unreadOnly: true })).toEqual([])
    await notify()
    expect(await service.markInboxRead('all')).toEqual({ marked: 1 })
    expect(await service.listInbox({ unreadOnly: true })).toEqual([])
  })
})

describe('store 持久化与旧档兼容（AC69 的本地部分）', () => {
  it('title / kind / nodeId / actor 经 store 读写不丢（重启后仍在）', async () => {
    await service.recordNodeSession(ticketId, 'dev', { agentName: 'dev-agent', sessionId: 'child-1', round: 1 })
    await notify({ title: '开发完成，请验收', message: '看下登录页。' }, 'child-1')
    const reopened = new WorkbenchService(createStore(root))
    const [event] = await reopened.listInbox()
    expect(event).toMatchObject({
      type: 'agent_message',
      title: '开发完成，请验收',
      kind: 'review',
      nodeId: 'dev',
      actor: 'dev-agent',
      read: false,
    })
  })

  it('旧事件没有 title / kind / nodeId 时保持 undefined；agent_message 缺 kind 回退 info', async () => {
    const store = (service as unknown as { store: { update(fn: (s: any) => void): Promise<unknown> } }).store
    await store.update((s: any) => {
      s.inbox = [
        { id: 'legacy-msg', type: 'agent_message', ticketId, ticketNumber: 1, actor: 'main', detail: '旧留言', createdAt: clock, read: false },
        { id: 'legacy-stuck', type: 'task_stuck', ticketId, ticketNumber: 1, actor: 'host', detail: '停滞', createdAt: clock, read: false },
      ]
    })
    const events = new Map((await service.listInbox()).map((e) => [e.id, e]))
    expect(events.get('legacy-msg')?.title).toBeUndefined()
    expect(events.get('legacy-msg')?.nodeId).toBeUndefined()
    expect(events.get('legacy-msg')?.kind).toBe('info')
    expect(events.get('legacy-stuck')?.kind).toBeUndefined()
  })

  it('title / kind / nodeId 只保留在 agent_message 上；其它类型即使档里有也剔除', async () => {
    const store = (service as unknown as { store: { update(fn: (s: any) => void): Promise<unknown> } }).store
    await store.update((s: any) => {
      s.inbox = [
        { id: 'msg', type: 'agent_message', ticketId, ticketNumber: 1, actor: 'main', detail: '留言', title: '标题', kind: 'feedback', nodeId: 'dev', createdAt: clock, read: false },
        { id: 'stuck', type: 'task_stuck', ticketId, ticketNumber: 1, actor: 'host', detail: '停滞', title: '不该有', kind: 'review', nodeId: 'x', createdAt: clock, read: false },
        { id: 'disk', type: 'disk_usage', projectId, actor: 'host', detail: '磁盘', title: '不该有', kind: 'info', nodeId: 'y', createdAt: clock, read: false },
      ]
    })
    const events = new Map((await service.listInbox()).map((e) => [e.id, e]))
    expect(events.get('msg')).toMatchObject({ title: '标题', kind: 'feedback', nodeId: 'dev' })
    for (const id of ['stuck', 'disk']) {
      expect(events.get(id)?.title).toBeUndefined()
      expect(events.get(id)?.kind).toBeUndefined()
      expect(events.get(id)?.nodeId).toBeUndefined()
    }
  })

  it('1000 字正文（emoji 占两个 UTF-16 单元）重启后不被截断', async () => {
    const message = '✅'.repeat(1000)
    const r = await notify({ title: '长正文', message })
    expect([...r.inbox.detail]).toHaveLength(1000)
    const reopened = new WorkbenchService(createStore(root))
    const [event] = await reopened.listInbox()
    expect([...(event?.detail ?? '')]).toHaveLength(1000)
  })
})
